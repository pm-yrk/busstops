"""Build compact route timetables from BODS. Times are scheduled, never predictions."""
import csv
import datetime as dt
import gzip
import hashlib
import io
import json
import os
import shutil
import sys
import tempfile
import urllib.request
import zipfile
from collections import defaultdict
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path("timetable")
TODAY = dt.datetime.now(ZoneInfo('Europe/London')).date()
DATES = [TODAY + dt.timedelta(days=n) for n in range(-1, 5)]
REGIONS = "yorkshire north_east north_west east_midlands west_midlands east_anglia south_east south_west london".split()


def rows(z, name):
    with z.open(name+'.txt') as raw:
        yield from csv.DictReader(io.TextIOWrapper(raw, encoding='utf-8-sig', newline=''))


def build(z, region, boards):
    masks = defaultdict(int)
    if 'calendar.txt' in z.namelist():
        for row in rows(z, 'calendar'):
            for n,d in enumerate(DATES):
                if row['start_date'] <= d.strftime('%Y%m%d') <= row['end_date'] and row[d.strftime('%A').lower()] == '1':
                    masks[row['service_id']] |= 1<<n
    if 'calendar_dates.txt' in z.namelist():
        dates = [d.strftime('%Y%m%d') for d in DATES]
        for row in rows(z,'calendar_dates'):
            if row['date'] in dates:
                bit=1<<dates.index(row['date'])
                if row['exception_type']=='1':
                    masks[row['service_id']] |= bit
                else:
                    masks[row['service_id']] &= ~bit
    routes={r['route_id']:r['route_short_name'].strip().upper() for r in rows(z,'routes')}
    trips={r['trip_id']:(routes[r['route_id']],masks[r['service_id']],r.get('trip_headsign','')) for r in rows(z,'trips') if masks[r['service_id']]}
    stops={r['stop_id']:[r['stop_name'],round(float(r['stop_lat']),5),round(float(r['stop_lon']),5)] for r in rows(z,'stops') if r['stop_lat'] and r['stop_lon']}
    # Partition to disk to bound memory even if the feed interleaves trips.
    with tempfile.TemporaryDirectory() as work:
        files=[open(Path(work)/str(i),'w+',encoding='utf8') for i in range(64)]
        with z.open('stop_times.txt') as raw:
            reader=csv.reader(io.TextIOWrapper(raw,encoding='utf-8-sig',newline=''))
            fields=next(reader)
            ti,si,seq,ai,di=[fields.index(x) for x in ('trip_id','stop_id','stop_sequence','arrival_time','departure_time')]
            for r in reader:
                if not r or r[ti] not in trips or r[si] not in stops: continue
                t=r[ai] or r[di]
                if not t: continue
                h,m,s=map(int,t.split(':'))
                dh,dm,ds=map(int,(r[di] or t).split(":"))
                files[sum(trips[r[ti]][0].encode())%64].write(json.dumps([r[ti],int(r[seq]),r[si],3600*h+60*m+s,3600*dh+60*dm+ds],separators=(',',':'))+'\n')
        index={}
        counts=[0]*len(DATES)
        directory=ROOT/region
        directory.mkdir(exist_ok=True,parents=True)
        for f in files:
            f.seek(0)
            times=defaultdict(list)
            for line in f:
                tid,seq,stop,at,leave=json.loads(line)
                times[tid].append((seq,stop,at,leave))
            f.close()
            grouped=defaultdict(list)
            for tid,items in times.items():
                name,mask,head=trips[tid]
                if not name or len(items)<2: continue
                items.sort()
                grouped[name].append((mask,head,items))
                for i in range(len(counts)):
                    if mask & (1<<i): counts[i]+=1
            pack={}
            def flush():
                if not pack: return
                packed=gzip.compress(json.dumps(pack,separators=(',',':'),ensure_ascii=False).encode(),compresslevel=3,mtime=0)
                if len(packed)>24000000: raise ValueError('Route exceeds free file size')
                filename=region+'/'+hashlib.sha256(packed).hexdigest()[:24]+'.gz'
                (ROOT/filename).write_bytes(packed)
                for route in pack: index[route]=filename
                pack.clear()
            for name,records in sorted(grouped.items()):
                ids=sorted({stop for _,_,items in records for _,stop,_,_ in items})
                for stop in ids:
                    entry=boards.setdefault(stop,[*stops[stop],set()])
                    entry[-1].add((region,name))
                pos={stop:i for i,stop in enumerate(ids)}
                journeys=[[mask,head,[[pos[stop],at,leave] for _,stop,at,leave in items]] for mask,head,items in records]
                body={'stops':[[stop,*stops[stop]] for stop in ids],'trips':journeys}
                pack[name]=body
                if len(pack)>=3 or len(journeys)>2500: flush()
            flush()
        if not index or not any(counts[1:4]): raise ValueError('No upcoming trips')
        print(region,len(index),counts,flush=True)
        return index,counts


def main():
    ROOT.mkdir(exist_ok=True)
    result={'format':2,'dates':[d.isoformat() for d in DATES],'source':'Bus Open Data Service, OGL v3.0','regions':{},'counts':{}}
    boards={}
    for region in sys.argv[1:] or REGIONS:
        if region not in REGIONS: raise ValueError('Unknown region')
        url='https://data.bus-data.dft.gov.uk/timetable/download/gtfs-file/'+region+'/?api_key='+os.environ['BODS_API_KEY']
        try:
            with tempfile.TemporaryFile() as f:
                with urllib.request.urlopen(url,timeout=240) as response:
                    shutil.copyfileobj(response,f)
                with zipfile.ZipFile(f) as z:
                    result['regions'][region],result['counts'][region]=build(z,region,boards)
        except Exception as e:
            print('::warning::'+region+' unavailable: '+type(e).__name__+' '+str(getattr(e,'code','')),flush=True)
            if region=='yorkshire': raise SystemExit('No Yorkshire feed; preserving previous deployment') from None
    if not all(sum(a[i] for a in result['counts'].values())>0 for i in (1,2,3)):
        raise SystemExit('Three-day horizon incomplete')
    if len(result['regions'])<len(sys.argv[1:] or REGIONS):
        print('::warning::Partial regional coverage')
    buckets=defaultdict(dict)
    for code,(name,lat,lon,lines) in boards.items():
        buckets[sum(map(ord,code))%256][code]=[name,lat,lon,sorted(lines)]
    (ROOT/'boards').mkdir(exist_ok=True)
    for number,bucket in buckets.items():
        packed=gzip.compress(json.dumps(bucket,separators=(',',':')).encode(),compresslevel=3,mtime=0)
        if len(packed)>24000000: raise ValueError('Stop index too large')
        (ROOT/'boards'/f'{number}.gz').write_bytes(packed)
    result['stops']=len(boards)
    if len(list(ROOT.rglob('*.gz')))>19800: raise SystemExit('Free file limit guard')
    (ROOT/'routes.json').write_text(json.dumps(result,separators=(',',':')))
    (ROOT/'_headers').write_text('/*\n  Access-Control-Allow-Origin: *\n  Cache-Control: no-cache\n')


if __name__=='__main__': main()
