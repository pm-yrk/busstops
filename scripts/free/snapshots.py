"""Seed the weather grid and export only public, derived products."""
import json
from datetime import datetime, timezone
import os
import re
import sqlite3
import sys

from pathlib import Path

db=sqlite3.connect(os.environ['BUSSTOPS_RUNNER_DB'])
if sys.argv[1]=='seed':
    # Quarter-degree lon_lat keys from the deployed NaPTAN map-stops index.
    tiles=json.loads(Path(__file__).with_name('grid.json').read_text())
    if not 1<=len(tiles)<=1200: raise SystemExit('Unexpected stop grid')
    db.execute('PRAGMA max_page_count=32768')
    db.execute('CREATE TABLE IF NOT EXISTS objects (key TEXT PRIMARY KEY,body TEXT NOT NULL,uploaded TEXT NOT NULL)')
    db.execute("DELETE FROM objects WHERE key LIKE 'manifests/network/stops-tile/%'")
    for name in tiles:
        lon,lat=map(int,name.split('_'))
        db.execute("INSERT INTO objects VALUES (?, '{}',datetime('now'))",(f'manifests/network/stops-tile/{lat}_{lon}/current.json',))
    db.commit()
    print('Weather grid tiles',len(tiles))
elif sys.argv[1]=='export':
    root=Path('public-data')
    root.mkdir(exist_ok=True)
    index={}
    for k,m in db.execute("SELECT key,body FROM objects WHERE key LIKE 'manifests/%/current.json'"):
        dataset=k[len('manifests/'):-len('/current.json')]
        if not re.fullmatch(r'disruptions/notices|weather/cells/-?\d+_-?\d+|intelligence/network-summary|brief/snapshots',dataset):
            continue
        manifest=json.loads(m)
        obj=manifest['objectKey']
        if not obj.startswith('data/'+dataset+'/'): raise ValueError('Invalid object')
        body=db.execute('SELECT body FROM objects WHERE key=?',(obj,)).fetchone()[0]
        records=[json.loads(s) for s in body.splitlines() if s]
        if len(records)!=manifest['recordCount']: raise ValueError('Incomplete snapshot')
        path=root/(dataset+'.json')
        path.parent.mkdir(exist_ok=True,parents=True)
        stamp=manifest['publishedAt']
        path.write_text(json.dumps({'publishedAt':stamp,'records':records},separators=(',',':')))
        if path.stat().st_size>24000000: raise ValueError('Oversized snapshot')
        index[dataset]=[stamp,len(records)]
    # Aggregate the actual sample. R2 road geometry is unavailable, so no
    # road-speed, delay or incident estimates can be inferred from it.
    observations=[]
    for (body,) in db.execute("SELECT body FROM objects WHERE key LIKE 'data/intelligence/observations/%.jsonl'"):
        observations.extend(json.loads(line) for line in body.splitlines() if line)
    if observations:
        stamp=datetime.now(timezone.utc).isoformat()
        summary={'publishedAt':stamp,'source':'Bus Open Data Service, OGL v3.0',
                 'scope':'Sampled partitions only','observations':len(observations),
                 'vehicles':len({r['vehicleRef'] for r in observations}),
                 'lines':len({(r.get('operatorRef'),r['lineRef']) for r in observations if r.get('lineRef')}),
                 'operators':len({r['operatorRef'] for r in observations if r.get('operatorRef')}),
                 'first':min(r['observedAt'] for r in observations),
                 'last':max(r['observedAt'] for r in observations)}
        (root/'coverage.json').write_text(json.dumps(summary))
        index['coverage']=[stamp,len(observations)]
        print('Coverage:',summary)
    else: print('::warning::No new vehicle observations in this sample')
    if not index: raise SystemExit('No public data')
    for prefix in ['weather/','disruptions/']:
        if not any(k.startswith(prefix) for k in index):
            print('::warning::Missing upstream coverage for '+prefix)
    # No raw observation, subscriber table or database goes to Pages or cache.
    db.close()
    Path(os.environ['BUSSTOPS_RUNNER_DB']).unlink()

    (root/'index.json').write_text(json.dumps(index))
    (root/'_headers').write_text('/*\n  Access-Control-Allow-Origin: *\n  Cache-Control: no-cache\n')
    for p in Path('.').glob('*-report.json'):
        print(p.name,json.loads(p.read_text()).get('outcome'))
    print('Exported',len(index),'public datasets')
