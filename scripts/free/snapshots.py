"""Seed the weather grid and export only public, derived products."""
import json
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
    if not index: raise SystemExit('No public data')
    (root/'index.json').write_text(json.dumps(index))
    (root/'_headers').write_text('/*\n  Access-Control-Allow-Origin: *\n  Cache-Control: no-cache\n')
    for p in Path('.').glob('*-report.json'):
        print(p.name,json.loads(p.read_text()).get('outcome'))
    print('Exported',len(index),'public datasets')
    # Only the latest collection is needed to form the next settled analytics window.
    db.execute("DELETE FROM objects WHERE key NOT IN (SELECT json_extract(body,'$.objectKey') FROM objects WHERE key='manifests/intelligence/observations/current.json') AND key!='manifests/intelligence/observations/current.json'")
    db.commit()
    db.execute('VACUUM')
