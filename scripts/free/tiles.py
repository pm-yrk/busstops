"""Carry the complete public NaPTAN tile set forward into the next preview."""
import concurrent.futures
import json
import re
import subprocess
from pathlib import Path

out=Path('apps/web/dist/map-stops')
(out/'tiles').mkdir(exist_ok=True,parents=True)

def download(name):
    path=out/name
    subprocess.run(['curl','-fsS','--retry','2','--max-time','40','-o',str(path),'https://preview.busstops.pages.dev/map-stops/'+name],check=True)
    return json.loads(path.read_text())

index=download('index.json')['tiles']
if not 400<=len(index)<=1200: raise ValueError('Unexpected tile count')

def check(pair):
    tile,digest=pair
    if not re.fullmatch(r'-?\d+_-?\d+',tile) or not re.fullmatch('[0-9a-f]{16}',digest): raise ValueError('Invalid tile')
    stops=download('tiles/'+tile+'-'+digest+'.json')
    if not isinstance(stops,list) or not all('atcoCode' in s and 'coordinate' in s for s in stops): raise ValueError('Invalid stop')
    return len(stops)

with concurrent.futures.ThreadPoolExecutor(6) as pool:
    count=sum(pool.map(check,index.items()))
    print('Public stops',count)
    if count<100000: raise SystemExit('Incomplete stop coverage')

# Search runs on the passenger's device. Coordinates stay on the device for nearby lookups.
import gzip
with gzip.open(out/'directory.gz','wt',encoding='utf-8',compresslevel=4) as directory:
    directory.write("[")
    first=True
    for tile in sorted((out/'tiles').glob('*.json')):
        for stop in json.loads(tile.read_text()):
            c=stop['coordinate']
            if not first: directory.write(",")
            first=False
            directory.write(json.dumps([stop['atcoCode'],stop['name'],stop.get('indicator',''),round(c['lat'],5),round(c['lon'],5)],separators=(',',':'),ensure_ascii=False))
    directory.write(']')
if (out/'directory.gz').stat().st_size>24000000: raise SystemExit('Search directory too large')
