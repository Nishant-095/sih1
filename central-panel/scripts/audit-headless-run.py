"""Verify real native-headless collector processes, excluding UA probe browsers."""
import importlib.util
import json
import os
import sys
import time
from pathlib import Path
from datetime import datetime, timezone
spec=importlib.util.spec_from_file_location('browser_audit',Path(__file__).with_name('audit-visible-run.py'))
audit=importlib.util.module_from_spec(spec);spec.loader.exec_module(audit)
from desk.models import Run
run=Run.objects.get(pk=sys.argv[1]);assert run.browser_mode=='headless'
output=Path(sys.argv[2]);output.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
expected=set(run.tasks.values_list('source_id',flat=True));seen={};deadline=time.monotonic()+1800
while True:
 for browser in audit.browser_processes():
  if browser['source'] not in expected or not browser.get('query'):continue
  profile=browser.get('profile_directory') or ''
  if '/.session/' not in profile:continue
  key=str(browser['pid']);previous=seen.get(key,{})
  browser['first_seen']=previous.get('first_seen') or datetime.now(timezone.utc).isoformat()
  try:
   env=dict(item.split('=',1) for item in (Path('/proc')/str(browser['bridge_pid'])/'environ').read_bytes().decode().split('\0') if '=' in item)
   browser['launcher_has_desktop']=any(env.get(k) for k in ['DISPLAY','WAYLAND_DISPLAY','XAUTHORITY'])
  except OSError:browser['launcher_has_desktop']=None
  browser['native_headless_verified']=bool(browser['headless_argument']) and browser['launcher_has_desktop'] is False
  if key not in seen:print(json.dumps({'source':browser['source'],'pid':browser['pid'],'query':browser['query'],'flag':browser['headless_argument'],'verified':browser['native_headless_verified']}),flush=True)
  seen[key]=browser
  if not browser['headless_argument']:
   run.stop_requested=True;run.save(update_fields=['stop_requested'])
 for browser in seen.values():
  if browser.get('closed_at'):continue
  try:state=(Path('/proc')/str(browser['pid'])/'stat').read_text().rsplit(')',1)[1].split()[0]
  except OSError:state='exited'
  if state in ['Z','exited']:browser['closed_at']=datetime.now(timezone.utc).isoformat()
 run.refresh_from_db();verified={p['source'] for p in seen.values() if p['native_headless_verified']}
 report={'run_id':str(run.pk),'status':run.status,'expected':sorted(expected),'verified_sources':sorted(verified),'missing_sources':sorted(expected-verified),'processes':list(seen.values()),'tasks':list(run.tasks.values('source_id','status','cause_code','cause_detail'))}
 output.write_text(json.dumps(report,indent=2)+'\n');output.chmod(0o600)
 if run.status not in ['queued','running','retry_wait','stopping']:
  print(json.dumps({'status':run.status,'verified_sources':sorted(verified),'missing_sources':sorted(expected-verified),'results':report['tasks']}),flush=True)
  raise SystemExit(0 if expected==verified and all(p.get('closed_at') and p['native_headless_verified'] for p in seen.values()) else 1)
 if time.monotonic()>deadline:raise SystemExit('Observer deadline reached; retain and inspect the same live run.')
 time.sleep(.25)
