"""Read-only runtime and evidence audit for one existing, sustained central run.

Never submits, retries, pauses, resumes, or changes a collector. A queued run is
observed under the same ID when the existing scheduler eventually starts it.
"""
import argparse
import hashlib
import importlib.util
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace

PANEL = Path(__file__).resolve().parents[1]
REPO = PANEL.parent
NODE = Path('/home/nishant/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node')
ACTIVE = {'queued', 'running', 'retry_wait', 'stopping'}
SUCCESS = {'ok', 'empty'}
spec = importlib.util.spec_from_file_location('visible_audit', PANEL / 'scripts/audit-visible-run.py')
visible = importlib.util.module_from_spec(spec)
spec.loader.exec_module(visible)
from desk.services.evidence import runtime_evidence


def stamp():
    return datetime.now(timezone.utc).isoformat()


def parsed(value):
    if not value:
        return None
    date = datetime.fromisoformat(value.replace('Z', '+00:00'))
    return date.replace(tzinfo=timezone.utc) if date.tzinfo is None else date


def atomic_json(path, value):
    temporary = path.with_suffix(path.suffix + '.tmp')
    with temporary.open('w') as handle:
        os.chmod(temporary, 0o600)
        json.dump(value, handle, indent=2)
        handle.write('\n')
    temporary.replace(path)


def read_db(filename):
    db = sqlite3.connect(f'file:{filename}?mode=ro', uri=True, timeout=5)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA query_only=ON')
    return db


def memory():
    wanted = {'MemTotal', 'MemAvailable', 'SwapTotal', 'SwapFree'}
    return {key: int(rest.split()[0]) * 1024
        for key, rest in (line.split(':', 1) for line in Path('/proc/meminfo').read_text().splitlines())
        if key in wanted}


def process_identity(pid):
    try:
        fields = Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()
        return fields[0], int(fields[1]), int(fields[19])
    except (OSError, ValueError, IndexError):
        return None


def tree_pss(pid, seen=None):
    seen = seen if seen is not None else set()
    if pid in seen:
        return 0
    seen.add(pid)
    total = 0
    try:
        match = re.search(r'^Pss:\s+(\d+) kB', Path(f'/proc/{pid}/smaps_rollup').read_text(), re.M)
        total = int(match[1]) * 1024 if match else 0
    except OSError:
        pass
    try:
        for child in Path(f'/proc/{pid}/task/{pid}/children').read_text().split():
            total += tree_pss(int(child), seen)
    except OSError:
        pass
    return total


def launcher_desktop(pid):
    try:
        env = dict(item.split('=', 1) for item in Path(f'/proc/{pid}/environ').read_bytes()
            .decode(errors='replace').split('\0') if '=' in item)
        return any(env.get(key) for key in ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY'])
    except OSError:
        return None


def under_worker(pid, worker_pid):
    for _ in range(12):
        if pid == worker_pid:
            return True
        identity = process_identity(pid)
        if not identity:
            return False
        pid = identity[1]
    return False


def tasks_for(db, run_id):
    return [dict(row) for row in db.execute('''SELECT t.*,r.origin,r.destination,s.adapter
        FROM desk_task t JOIN desk_route r ON t.route_id=r.id
        JOIN desk_source s ON t.source_id=s.slug WHERE t.run_id=? ORDER BY t.id''', (run_id,))]


def counts(tasks):
    groups = defaultdict(Counter)
    for task in tasks:
        groups[task['source_id']][task['status']] += 1
    return {key: dict(value) for key, value in groups.items()}


def planned_queries(db, run, tasks, plan):
    exact = plan.get('exact_queries')
    if exact is None:
        return len(plan['sources']) * len(plan['routes']) * len(plan['windows'])
    if not run['retry_of_id'] or not isinstance(exact, list):
        raise ValueError('Exact recheck metadata requires its original parent run')
    signature = lambda row: tuple(row[key] for key in ['source_id','origin','destination','travel_date','window'])
    requested = []
    for query in exact:
        parent = db.execute('''SELECT t.source_id,t.travel_date,t.window,t.run_id,r.origin,r.destination
            FROM desk_task t JOIN desk_route r ON r.id=t.route_id WHERE t.id=?''',
            (query['original_task_id'],)).fetchone()
        expected = (query['source'],query['origin'],query['destination'],query['travelDate'],query['window'])
        if not parent or parent['run_id'] != run['retry_of_id'] or signature(parent) != expected:
            raise ValueError('Recheck query does not match its recorded original task')
        requested.append(expected)
    if len(requested) != len(set(requested)) or set(requested) != {signature(task) for task in tasks}:
        raise ValueError('Exact recheck metadata and actual tasks differ')
    return len(requested)


def quote_fingerprints(source, query, saved):
    at = parsed(saved.get('collectedAt') or saved.get('finishedAt'))
    result = set()
    for fare in saved.get('fares') or []:
        price = fare.get('price') or {}
        total = Decimal(str(price.get('displayedTotal', price.get('total', fare.get('amount')))))
        identity = {'source': source, 'route': f"{query['origin']}–{query['destination']}",
            'travel_date': query['travelDate'], 'collected_at': at.isoformat(),
            'flight': str(fare.get('flight') or ' + '.join(fare.get('flights', []))),
            'cabin': str(fare.get('cabin') or 'economy').lower(),
            'departure': fare.get('departureTime'), 'total': str(total.quantize(Decimal('0.01')))}
        result.add(hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest())
    return result


def final_audit(db, run, tasks, processes, deadline, emit):
    checks, groups, builds = [], defaultdict(list), defaultdict(set)
    proof = {(p['source'], p['query']) for p in processes.values()
        if p['native_headless_verified'] and p.get('closed_at')}
    for task in tasks:
        source = task['source_id']
        query = {'origin': task['origin'], 'destination': task['destination'], 'travelDate': task['travel_date']}
        query_text = ':'.join(query.values())
        check = {'task_id': task['id'], 'source': source, 'query': query_text,
            'status': task['status'], 'attempt_count': task['attempt_count'], 'errors': [],
            'cause': task['cause_code'], 'source_verified': bool(task['evidence_verified']),
            'native_closed_process_proof': (source, query_text) in proof}
        quotes = [dict(row) for row in db.execute('SELECT * FROM desk_quote WHERE task_id=?', (task['id'],))]
        check['stored_quotes'] = len(quotes)
        if task['status'] not in SUCCESS:
            check['errors'].append('Task is not a successful or independently verified empty result')
        if not task['evidence_verified']:
            check['errors'].append('Central task does not have independent evidence verification')
        if not check['native_closed_process_proof']:
            check['errors'].append('Missing observed native-headless process and closure for this exact query')
        try:
            base = Path(task['evidence_path']).resolve()
            if not task['evidence_path']:
                raise ValueError('No saved evidence directory')
            search = base if (base / 'result.json').is_file() else base / f"01-{task['origin']}-{task['destination']}-{task['travel_date']}"
            saved = json.loads((search / 'result.json').read_text())
            if saved.get('query') != query or saved.get('status') != task['status']:
                check['errors'].append('Saved result does not match the exact central task')
            mode = runtime_evidence(SimpleNamespace(slug=source, adapter=task['adapter']), base, saved)
            check['runtime'] = mode
            if mode['recorded_mode'] != 'headless' or not mode['source_fingerprint']:
                check['errors'].append('Missing saved native-headless mode or collector fingerprint')
            if mode['source_fingerprint']:
                builds[source].add(mode['source_fingerprint'])
            at = parsed(saved.get('collectedAt') or saved.get('finishedAt'))
            if not at or not parsed(run['created_at']) - timedelta(seconds=1) <= at <= parsed(run['finished_at']) + timedelta(seconds=1):
                check['errors'].append('Saved collection time is outside this run')
            check['saved_fares'] = len(saved.get('fares') or [])
            if task['status'] == 'empty' and (quotes or saved.get('fares') != []):
                check['errors'].append('Empty result contains fare observations')
            if task['status'] == 'ok':
                expected = quote_fingerprints(source, query, saved)
                if not expected or expected != {q['fingerprint'] for q in quotes}:
                    check['errors'].append('Stored quote fingerprints differ from the saved, freshly collected fares')
                if any(q['source_id'] != source or q['route_id'] != task['route_id'] or
                    q['travel_date'] != task['travel_date'] or q['window'] != task['window'] or
                    q['currency'] != 'INR' or Decimal(str(q['total'])) <= 0 for q in quotes):
                    check['errors'].append('Stored fare attribution, window, currency or amount is incorrect')
            groups[source].append((str(base if source == 'indigo' else search), str(search), check))
        except (OSError, ValueError, KeyError, TypeError) as error:
            check['errors'].append(str(error))
        checks.append(check)
    for source, items in groups.items():
        remaining = deadline - time.time()
        if remaining <= 0:
            for _, _, check in items:
                check['errors'].append('Hard audit deadline reached before independent re-verification')
            continue
        emit('reverification_start', source=source, queries=len(items))
        try:
            result = subprocess.run([str(NODE), str(PANEL / 'bridge/collector.mjs')], cwd=REPO,
                input=json.dumps({'source': source, 'action': 'verify', 'directories': list(dict.fromkeys(item[0] for item in items))}) + '\n',
                text=True, capture_output=True, timeout=min(120, remaining), check=True)
            reports = {}
            for line in result.stdout.splitlines():
                if line.startswith('{'):
                    record = json.loads(line)
                    reports[str(Path(record['directory']).resolve())] = record['report']
            for _, search, check in items:
                report = reports.get(str(Path(search).resolve()))
                check['original_verifier'] = report
                if not report or report.get('ok', report.get('validEvidence')) is not True:
                    check['errors'].append('Original independent collector verifier did not pass')
        except (subprocess.SubprocessError, OSError, ValueError, KeyError) as error:
            for _, _, check in items:
                check['errors'].append(f'Independent verification failed: {error}')
    for check in checks:
        check['passed'] = not check['errors']
    return {'query_count': len(checks), 'passed_queries': sum(c['passed'] for c in checks),
        'failed_queries': sum(not c['passed'] for c in checks),
        'stored_fares': sum(c['stored_quotes'] for c in checks),
        'verified_empty_queries': sum(c['passed'] and c['status'] == 'empty' for c in checks),
        'source_fingerprints': {key: sorted(value) for key, value in builds.items()},
        'queries': checks}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--run', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--deadline', required=True, help='ISO timestamp with timezone')
    parser.add_argument('--database', type=Path, default=PANEL / 'var/panel.sqlite3')
    args = parser.parse_args()
    run_id = args.run.replace('-', '')
    deadline = parsed(args.deadline).timestamp()
    args.output.mkdir(parents=True, exist_ok=True, mode=0o700)
    db = read_db(args.database.resolve())
    run = dict(db.execute('SELECT * FROM desk_run WHERE id=?', (run_id,)).fetchone())
    tasks = tasks_for(db, run_id)
    if run['browser_mode'] != 'headless' or not tasks:
        raise ValueError('Choose an existing native-headless run containing exact queries')
    expected = {(t['source_id'], f"{t['origin']}:{t['destination']}:{t['travel_date']}") for t in tasks}
    expected_task_ids = {t['id'] for t in tasks}
    plan = json.loads(run['plan'])
    planned_count = planned_queries(db, run, tasks, plan)
    if len(tasks) != planned_count or len(expected) != planned_count:
        raise ValueError('Saved exact-query tasks do not cover the complete run plan')
    started = stamp()
    events = (args.output / 'events.jsonl').open('a', buffering=1)
    os.chmod(args.output / 'events.jsonl', 0o600)

    def emit(kind, **details):
        record = {'at': stamp(), 'event': kind, **details}
        events.write(json.dumps(record) + '\n')
        if kind not in {'process_seen', 'process_closed'}:
            print(json.dumps(record), flush=True)

    observations, failures, warnings = {}, set(), set()
    metrics = {'max_project_browsers': 0, 'max_search_browsers': 0, 'max_target_browsers': 0,
        'min_mem_available_bytes': None, 'peak_system_used_bytes': 0,
        'peak_project_chrome_pss_bytes': 0, 'overlap_samples': 0}
    last_db = last_checkpoint = last_pss = 0
    worker_pid = None
    boot = int(re.search(r'^btime (\d+)', Path('/proc/stat').read_text(), re.M)[1])
    ticks = os.sysconf('SC_CLK_TCK')
    terminal_since = None
    emit('observer_started', run_id=args.run, status=run['status'], queries=len(tasks),
        deadline=args.deadline, read_only=True)
    while time.time() < deadline:
        current = time.monotonic()
        if current - last_db >= 2:
            run = dict(db.execute('SELECT * FROM desk_run WHERE id=?', (run_id,)).fetchone())
            tasks = tasks_for(db, run_id)
            heartbeat = db.execute('SELECT pid FROM desk_workerheartbeat WHERE id=?', (run['worker_id'],)).fetchone()
            worker_pid = heartbeat[0] if heartbeat else None
            for task in tasks:
                if not task['cause_code'] or task['status'] in SUCCESS | {'queued', 'running'}:
                    continue
                key = (task['id'], task['attempt_count'], task['cause_code'])
                if key not in failures:
                    failures.add(key)
                    emit('task_failure', task_id=task['id'], source=task['source_id'], status=task['status'],
                        query=f"{task['origin']}:{task['destination']}:{task['travel_date']}",
                        cause=task['cause_code'], detail=task['cause_detail'][:1600], attempt=task['attempt_count'])
            last_db = current
        native = []
        if run['started_at']:
            all_browsers = visible.browser_processes()
            search_browsers = [p for p in all_browsers if '/.session/' in (p['profile_directory'] or '')]
            metrics['max_project_browsers'] = max(metrics['max_project_browsers'], len(all_browsers))
            metrics['max_search_browsers'] = max(metrics['max_search_browsers'], len(search_browsers))
            if len(all_browsers) > 2 and 'browser_cap' not in warnings:
                warnings.add('browser_cap')
                emit('runtime_failure', detail='More than two actual collector browsers are active',
                    browser_count=len(all_browsers), pids=[p['pid'] for p in all_browsers])
            for process in search_browsers:
                bridge = process_identity(process['bridge_pid'])
                if not bridge or not worker_pid or not under_worker(process['bridge_pid'], worker_pid):
                    continue
                if boot + bridge[2] / ticks < parsed(run['started_at']).timestamp() - 2:
                    continue
                if (process['source'], process['query']) not in expected:
                    continue
                native.append(process)
                identity = process_identity(process['pid'])
                if not identity:
                    continue
                key = f"{process['pid']}:{identity[2]}"
                if key not in observations:
                    process['launcher_has_desktop'] = launcher_desktop(process['bridge_pid'])
                    process['native_headless_verified'] = bool(process['headless_argument']) and process['launcher_has_desktop'] is False
                    process['first_seen_at'] = stamp()
                    process['start_ticks'] = identity[2]
                    observations[key] = process
                    emit('process_seen', **process)
                    if not process['native_headless_verified']:
                        emit('runtime_failure', source=process['source'], query=process['query'],
                            detail='Actual browser lacks native-headless or no-desktop launcher proof')
            metrics['max_target_browsers'] = max(metrics['max_target_browsers'], len(native))
            sample = memory()
            available = sample['MemAvailable']
            metrics['min_mem_available_bytes'] = available if metrics['min_mem_available_bytes'] is None else min(metrics['min_mem_available_bytes'], available)
            metrics['peak_system_used_bytes'] = max(metrics['peak_system_used_bytes'], sample['MemTotal'] - available)
            if available < 1024 ** 3 and 'memory_reserve' not in warnings:
                warnings.add('memory_reserve')
                emit('memory_pressure', mem_available_bytes=available,
                    detail='Available RAM fell below the configured one-GiB reserve')
            if current - last_pss >= 5:
                pss = sum(tree_pss(p['pid']) for p in all_browsers)
                metrics['peak_project_chrome_pss_bytes'] = max(metrics['peak_project_chrome_pss_bytes'], pss)
                if len(native) >= 2:
                    metrics['overlap_samples'] += 1
                    if metrics['overlap_samples'] <= 3:
                        emit('parallel_sample', browsers=[{k:p[k] for k in ['pid', 'source', 'query', 'headless_argument']} for p in native],
                            chrome_pss_bytes=pss, mem_available_bytes=available)
                last_pss = current
        for process in observations.values():
            identity = process_identity(process['pid'])
            if not process.get('closed_at') and (not identity or identity[0] == 'Z' or identity[2] != process['start_ticks']):
                process['closed_at'] = stamp()
                emit('process_closed', pid=process['pid'], source=process['source'], query=process['query'])
        if current - last_checkpoint >= 30:
            checkpoint = {'run_id': args.run, 'observer_pid': os.getpid(), 'at': stamp(),
                'started_at': started, 'run_status': run['status'], 'run_started_at': run['started_at'],
                'task_counts': counts(tasks), 'observed_queries': len({(p['source'],p['query']) for p in observations.values()}),
                'observed_processes': len(observations), 'live_target_pids': [p['pid'] for p in native],
                'reported_failure_count': len(failures), 'metrics': metrics}
            atomic_json(args.output / 'checkpoint.json', checkpoint)
            emit('checkpoint', **checkpoint)
            last_checkpoint = current
        if run['status'] not in ACTIVE:
            terminal_since = terminal_since or time.monotonic()
            if all(p.get('closed_at') for p in observations.values()) or time.monotonic() - terminal_since >= 30:
                break
        time.sleep(0.35)
    terminal = run['status'] not in ACTIVE
    report = {'run_id': args.run, 'observer_pid': os.getpid(), 'started_at': started,
        'finished_at': stamp(), 'run_status': run['status'], 'terminal': terminal,
        'deadline_reached': time.time() >= deadline, 'task_counts': counts(tasks), 'metrics': metrics,
        'all_observed_browsers_closed': all(p.get('closed_at') for p in observations.values()),
        'native_processes': list(observations.values()), 'planned_queries': planned_count,
        'original_tasks_retained': {t['id'] for t in tasks} == expected_task_ids,
        'plan': {key: plan[key] for key in ['sources', 'routes', 'windows']}}
    if terminal:
        report['evidence_audit'] = final_audit(db, run, tasks, observations, deadline, emit)
    report['parallel_required'] = len({task['source_id'] for task in tasks}) > 1
    report['complete'] = (run['status'] == 'complete' and report.get('evidence_audit', {}).get('failed_queries') == 0
        and report['all_observed_browsers_closed'] and metrics['max_project_browsers'] <= 2
        and (not report['parallel_required'] or metrics['overlap_samples'] > 0) and report['original_tasks_retained']
        and report.get('evidence_audit', {}).get('query_count') == planned_count)
    atomic_json(args.output / 'final.json', report)
    emit('observer_finished', run_id=args.run, status=run['status'], complete=report['complete'],
        terminal=terminal, audit=({key:value for key,value in report.get('evidence_audit', {}).items() if key != 'queries'}), metrics=metrics)
    return 0 if report['complete'] else 1


if __name__ == '__main__':
    sys.exit(main())
