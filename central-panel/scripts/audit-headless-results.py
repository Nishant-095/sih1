"""Check native-process proof, freshly reverified artifacts and stored live fares."""
import argparse
import hashlib
import json
import os
import subprocess
import sys
from collections import defaultdict
from datetime import timedelta
from pathlib import Path

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE))
os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'controlroom.settings')
import django
django.setup()
from django.conf import settings
from desk.models import Run
from desk.services.evidence import runtime_evidence
from django.utils.dateparse import parse_datetime

parser = argparse.ArgumentParser()
parser.add_argument('run_id')
parser.add_argument('--runtime-report', type=Path, required=True)
parser.add_argument('--output', type=Path, required=True)
args = parser.parse_args()
run = Run.objects.get(pk=args.run_id)
if run.status != 'complete' or run.browser_mode != 'headless':
    raise SystemExit(f'Cannot certify run: status={run.status}, mode={run.browser_mode}')
runtime_bytes = args.runtime_report.read_bytes()
runtime = json.loads(runtime_bytes)
if runtime['run_id'] != str(run.pk) or runtime['status'] != 'complete':
    raise SystemExit('Native-process report does not match this completed run')
processes = runtime['processes']
if not processes or not all(p.get('native_headless_verified') and p.get('closed_at') for p in processes):
    raise SystemExit('An observed browser was not native headless or did not close')
observed = {(p['source'], p['query']) for p in processes}
directories = defaultdict(list)
fingerprints = defaultdict(set)
tasks = []
for task in run.tasks.select_related('source', 'route').order_by('id'):
    query = f'{task.route.origin}:{task.route.destination}:{task.travel_date}'
    if task.status not in {'ok','empty'} or not task.evidence_verified or (task.source_id, query) not in observed:
        raise SystemExit(f'Task {task.pk} lacks successful fare and native-process proof')
    base = Path(task.evidence_path)
    search = base if (base / 'result.json').is_file() else base / f'01-{task.route.origin}-{task.route.destination}-{task.travel_date}'
    saved = json.loads((search / 'result.json').read_text())
    expected = {'origin': task.route.origin, 'destination': task.route.destination, 'travelDate': str(task.travel_date)}
    if saved.get('query') != expected or saved.get('status') != task.status:
        raise SystemExit(f'Task {task.pk} saved result does not match its exact query')
    mode = runtime_evidence(task.source, base, saved)
    if mode.get('recorded_mode') != 'headless' or len(mode.get('source_fingerprint') or '') != 64:
        raise SystemExit(f'Task {task.pk} lacks saved mode/build evidence')
    fingerprints[task.source_id].add(mode['source_fingerprint'])
    collected_at = parse_datetime(saved.get('collectedAt') or saved.get('finishedAt') or '')
    if not collected_at or not run.created_at - timedelta(seconds=1) <= collected_at <= run.finished_at + timedelta(seconds=1):
        raise SystemExit(f'Task {task.pk} saved collection timestamp is not fresh')
    quotes = list(task.quotes.all())
    if task.status == 'empty' and (quotes or saved.get('fares') != []):
        raise SystemExit(f'Task {task.pk} empty result contains fares')
    if task.status == 'ok' and not quotes or any(q.source_id != task.source_id or q.route_id != task.route_id or
            q.travel_date != task.travel_date or q.window != task.window or q.currency != 'INR' or q.total <= 0 or
            q.collected_at < run.created_at - timedelta(seconds=1) or
            q.collected_at > run.finished_at + timedelta(seconds=1) for q in quotes):
        raise SystemExit(f'Task {task.pk} lacks correctly attributed, fresh fare observations')
    collector_attempts = saved.get('attempt') or len(saved.get('attempts') or []) or 1
    tasks.append({'task_id': task.pk, 'source': task.source_id, 'query': query,
        'status': task.status,
        'verified_fares': len(quotes), 'central_attempts': task.attempt_count,
        'collector_attempts': collector_attempts})
    directories[task.source_id].append(str(base if task.source_id == 'indigo' else search))
if set(directories) != set(run.plan['sources']) or any(len(values) != 1 for values in fingerprints.values()):
    raise SystemExit('Source coverage is incomplete or collector builds changed during the cohort')

reverified = {}
for source, paths in directories.items():
    result = subprocess.run([settings.NODE_BINARY, str(BASE / 'bridge' / 'collector.mjs')],
        cwd=settings.REPO_ROOT, input=json.dumps({'source': source, 'action': 'verify', 'directories': paths}) + '\n',
        text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120, check=True)
    records = [json.loads(line) for line in result.stdout.splitlines() if line.startswith('{')]
    if len(records) != len(paths) or any(r['report'].get('ok', r['report'].get('validEvidence')) is not True for r in records):
        raise SystemExit(f'{source}: current saved artifacts failed independent verification')
    reverified[source] = len(records)

report = {'run_id': str(run.pk), 'complete': True, 'query_count': len(tasks),
    'failed_queries': 0, 'verified_fares': sum(t['verified_fares'] for t in tasks),
    'verified_empty_queries': sum(t['status'] == 'empty' for t in tasks),
    'native_process_report_sha256': hashlib.sha256(runtime_bytes).hexdigest(),
    'all_observed_browsers_closed': True, 'reverified_searches': reverified,
    'source_fingerprints': {key: next(iter(value)) for key, value in fingerprints.items()},
    'tasks': tasks}
args.output.parent.mkdir(parents=True, exist_ok=True)
args.output.write_text(json.dumps(report, indent=2) + '\n')
args.output.chmod(0o600)
print(json.dumps({key: report[key] for key in ['run_id', 'query_count', 'failed_queries', 'verified_fares', 'reverified_searches']}))
