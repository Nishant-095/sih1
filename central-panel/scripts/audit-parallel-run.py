"""Observe collector-owned Chrome processes and available RAM without changing work."""
import argparse
import json
import os
import shlex
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCES = ['airindia-express', 'airindia', 'akasa', 'indigo', 'spicejet']


def snapshot():
    processes = {}
    for p in Path('/proc').iterdir():
        if not p.name.isdigit():continue
        try:
            args = (p/'cmdline').read_bytes().decode(errors='replace').rstrip('\0').split('\0')
            if len(args)==1 and ' ' in args[0]:args=shlex.split(args[0])
            parent=int((p/'stat').read_text().rsplit(') ',1)[1].split()[1])
            processes[int(p.name)]={'parent':parent,'args':args}
        except (OSError,ValueError,IndexError):pass
    browsers=[]
    for pid,process in processes.items():
        args=process['args']
        if not args or Path(args[0]).name not in {'chrome','chromium','google-chrome','brave','brave-browser'}:continue
        if any(x.startswith('--type=') for x in args):continue
        profile=next((x.split('=',1)[1] for x in args if x.startswith('--user-data-dir=')),None)
        if not profile or str(ROOT) not in profile:continue
        ancestor=pid;source=None;query=None
        for _ in range(12):
            owner=processes.get(ancestor)
            if not owner:break
            for candidate in SOURCES:
                if any(f'/{candidate}-collector/' in a for a in owner['args']):source=candidate
            if '--search' in owner['args']:
                index=owner['args'].index('--search')
                if index+1<len(owner['args']):query=owner['args'][index+1]
            ancestor=owner['parent']
        if not source:continue
        try:
            env=dict(x.split('=',1) for x in (Path('/proc')/str(pid)/'environ').read_bytes().decode().split('\0') if '=' in x)
            actual=Path(os.readlink(Path('/proc')/str(pid)/'exe')).name
        except OSError:continue
        if actual not in {'chrome','chromium','brave'}:continue
        family={pid};changed=True
        while changed:
            children={p for p,data in processes.items() if data['parent'] in family}
            changed=not children.issubset(family);family|=children
        pss=0
        for member in family:
            try:
                pss+=next(int(line.split()[1])*1024 for line in (Path('/proc')/str(member)/'smaps_rollup').read_text().splitlines() if line.startswith('Pss:'))
            except (OSError,StopIteration):pass
        browsers.append({'pid':pid,'source':source,'query':query,'profile':profile,
            'headless_argument':next((x for x in args if x.startswith('--headless')),None),
            'has_desktop':bool(env.get('DISPLAY') or env.get('WAYLAND_DISPLAY')),'process_tree_pss_bytes':pss})
    memory={line.split(':')[0]:int(line.split()[1])*1024 for line in Path('/proc/meminfo').read_text().splitlines() if ':' in line}
    return {'at':datetime.now(timezone.utc).isoformat(),'available_bytes':memory['MemAvailable'],
        'swap_free_bytes':memory['SwapFree'],'browsers':browsers}


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--seconds',type=int,default=180)
    parser.add_argument('--output',type=Path,required=True);options=parser.parse_args()
    samples=[];maximum=0;deadline=time.monotonic()+options.seconds
    options.output.parent.mkdir(parents=True,exist_ok=True)
    while time.monotonic()<deadline:
        sample=snapshot();count=len(sample['browsers']);maximum=max(maximum,count)
        if count or not samples or len(samples)%20==0:samples.append(sample)
        report={'maximum_simultaneous_browsers':maximum,'samples':samples,
            'all_observed_native_headless':all(b['headless_argument'] and not b['has_desktop'] for s in samples for b in s['browsers'])}
        options.output.write_text(json.dumps(report,indent=2)+'\n');options.output.chmod(0o600)
        time.sleep(.5)
    print(json.dumps({'maximum_simultaneous_browsers':maximum,'samples':len(samples),'output':str(options.output)}))
