import json
import os
import queue
import signal
import socket
import subprocess
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from pathlib import Path
from django.conf import settings
from django.db import close_old_connections, transaction
from django.utils import timezone
from django.utils.dateparse import parse_datetime
from desk.models import Run, Task, Attempt, Event, Source, Schedule, WorkerHeartbeat, Diagnostic, Quote
from .planning import DENIAL, TRANSIENT, create_run, next_occurrence
from .normalization import ingest_verified, clean_outliers
from .policy import inspect_robots
from .evidence import runtime_evidence


def record_event(task, stage, message='', severity='info'):
    Event.objects.create(run=task.run, task=task, stage=stage, message=message[:2500], severity=severity)


def begin_attempt(task):
    task.attempt_count += 1
    task.status = 'running'
    task.started_at = timezone.now()
    task.next_retry_at = None
    task.cause_code = ''
    task.cause_detail = ''
    task.save()
    Attempt.objects.create(task=task, number=task.attempt_count)


def finish_task(task, item, run):
    if task.status in {'ok', 'empty', 'failed', 'blocked', 'skipped', 'interrupted', 'retry_wait', 'cancelled'}:
        return
    if not task.attempt_count:
        begin_attempt(task)
    cause = item.get('cause') or {}
    status = item.get('status', 'failed')
    task.cause_code = str(cause.get('code') or '')[:80]
    task.cause_detail = str(cause.get('detail') or '')[:2500]
    task.finished_at = timezone.now()
    task.stage = str(item.get('stage') or status)[:80]
    task.evidence_path = str(item.get('runRoot') or '')
    task.evidence_verified = item.get('evidenceVerified') is True
    task.verification = item.get('verification') or {'ok': task.evidence_verified,
        'method': 'Independent verifier invoked by the original collector job manager',
        'errors': item.get('evidenceErrors', [])}
    if task.evidence_path:
        try:
            runtime = runtime_evidence(task.source, task.evidence_path, item)
            task.verification['runtime'] = runtime
            conflict = runtime['recorded_mode'] and runtime['recorded_mode'] != run.browser_mode
            conflict = conflict or (run.browser_mode != 'headless' and runtime['observed_headless_argument'])
            conflict = conflict or (run.browser_mode == 'headless' and runtime['process_evidence_source'] and not runtime['observed_headless_argument'])
            if conflict:
                task.evidence_verified = False
                task.cause_code = 'BROWSER_MODE_MISMATCH'
                task.cause_detail = 'The saved browser mode differs from the requested collection mode.'
        except ValueError as error:
            task.evidence_verified = False
            task.cause_code = 'EVIDENCE_PATH_INVALID'; task.cause_detail = str(error)
    task.status = status if status in {'ok', 'empty', 'blocked', 'skipped', 'interrupted', 'cancelled'} else 'failed'
    if status in {'ok', 'empty'} and not task.evidence_verified:
        task.status = 'failed'
        if not task.cause_code:
            task.cause_code = 'EVIDENCE_UNVERIFIED'
            task.cause_detail = 'The collector did not independently verify this result.'
    if task.status == 'ok':
        try:
            at = item.get('collectedAt')
            if not at and task.evidence_path:
                base = Path(task.evidence_path).resolve()
                allowed = [settings.STATE_DIR, settings.REPO_ROOT / task.source.adapter]
                if not any(base.is_relative_to(p.resolve()) for p in allowed):
                    raise ValueError('Collector evidence path is outside its allowed directory.')
                filename = base / f'01-{task.route.origin}-{task.route.destination}-{task.travel_date}' / 'result.json'
                result = json.loads(filename.read_text())
                if any(result.get('query', {}).get(k) != v for k, v in {'origin': task.route.origin, 'destination': task.route.destination, 'travelDate': str(task.travel_date)}.items()):
                    raise ValueError('Saved result query differs from the task.')
                at = result.get('collectedAt') or result.get('finishedAt')
            if not item.get('fares'):
                raise ValueError('A successful search must contain verified fares.')
            task.save()
            ingest_verified(task, item['fares'], at)
        except (ValueError, OSError, KeyError, json.JSONDecodeError) as error:
            task.status = 'failed'; task.evidence_verified = False
            task.cause_code = 'NORMALIZATION_FAILED'; task.cause_detail = str(error)
    if task.cause_code in DENIAL or status == 'blocked':
        task.status = 'blocked'
        Source.objects.filter(pk=task.source_id).update(paused_reason=task.cause_code or 'ACCESS_DENIED', paused_at=timezone.now())
    task.verification['central_check'] = {'ok': task.evidence_verified,
        'cause': task.cause_code if not task.evidence_verified else ''}
    attempt_status = task.status
    current_source = Source.objects.get(pk=task.source_id)
    if (task.status in {'failed', 'interrupted'} and task.cause_code in TRANSIENT and run.auto_retry
            and task.attempt_count < run.max_attempts and task.travel_date > timezone.localdate()
            and not current_source.paused_reason and current_source.live_enabled
            and current_source.policy_status == 'reviewed' and not run.stop_requested):
        task.status = 'retry_wait'
        task.next_retry_at = timezone.now() + timedelta(seconds=run.retry_delay * (2 ** (task.attempt_count - 1)))
    task.save()
    Attempt.objects.filter(task=task, number=task.attempt_count).update(status=attempt_status,
        finished_at=task.finished_at, cause_code=task.cause_code, cause_detail=task.cause_detail,
        evidence_path=task.evidence_path, verification=task.verification)
    record_event(task, task.status, task.cause_detail or f'{task.quotes.count()} verified fare observations',
        'error' if attempt_status in {'failed', 'blocked'} else 'info')


def process_source(run_id, source_slug, task_ids):
    close_old_connections()
    run = Run.objects.get(pk=run_id)
    source = Source.objects.get(pk=source_slug)
    tasks = list(Task.objects.select_related('route', 'source', 'run').filter(pk__in=task_ids))
    if run.stop_requested:
        Task.objects.filter(pk__in=task_ids).update(status='cancelled', cause_code='USER_CANCELLED', finished_at=timezone.now())
        return
    if source.paused_reason or not source.live_enabled or source.policy_status != 'reviewed':
        for task in tasks:
            task.status = 'blocked'; task.cause_code = source.paused_reason or 'SOURCE_POLICY_REQUIRED'
            task.cause_detail = 'Source access must be reviewed before collection.'; task.finished_at = timezone.now(); task.save()
        return
    policy = inspect_robots(source)
    Source.objects.filter(pk=source_slug).update(robots_report=policy, robots_checked_at=timezone.now())
    if not policy.get('allowed'):
        denied = policy.get('status') in {200, 401, 403, 429}
        if denied:
            Source.objects.filter(pk=source_slug).update(paused_reason='SOURCE_POLICY_DENIED', paused_at=timezone.now())
        for task in tasks:
            finish_task(task, {'status': 'blocked' if denied else 'failed', 'stage': 'source_policy_check',
                'cause': {'code': 'SOURCE_POLICY_DENIED' if denied else 'SOURCE_POLICY_UNAVAILABLE',
                'detail': policy.get('reason', 'Source robots inspection did not complete.')}}, run)
        return
    source.min_interval = max(source.min_interval, policy.get('crawl_delay') or 20)
    if any(t.travel_date <= timezone.localdate() for t in tasks):
        for task in tasks:
            if task.travel_date <= timezone.localdate():
                task.status = 'failed'; task.cause_code = 'TRAVEL_DATE_PASSED'; task.finished_at = timezone.now(); task.save()
        tasks = [t for t in tasks if t.travel_date > timezone.localdate()]
    if not tasks:
        return
    if source.last_finished_at:
        gate = source.last_finished_at + timedelta(seconds=max(20, source.min_interval))
        while timezone.now() < gate:
            if Run.objects.filter(pk=run_id, stop_requested=True).exists():
                Task.objects.filter(pk__in=[t.pk for t in tasks]).update(status='cancelled', cause_code='USER_CANCELLED', finished_at=timezone.now())
                return
            Task.objects.filter(pk__in=[t.pk for t in tasks], status__in=['queued', 'retry_wait']).update(stage='source_cooldown')
            time.sleep(min(1, max(0.01, (gate - timezone.now()).total_seconds())))
    mapping = {(t.route.origin, t.route.destination, str(t.travel_date)): t for t in tasks}
    config = {'source': source_slug, 'mode': run.browser_mode, 'concurrency': min(run.concurrency, 1 if source_slug in {'express', 'spicejet'} else 3),
        'intervalMs': max(20, source.min_interval) * 1000,
        'output': str(settings.STATE_DIR / 'collector-runs' / source_slug),
        'tasks': [{'origin': t.route.origin, 'destination': t.route.destination, 'travelDate': str(t.travel_date), 'offset': t.window} for t in tasks]}
    process = None
    error_detail = ''
    try:
        if Run.objects.filter(pk=run_id, stop_requested=True).exists():
            Task.objects.filter(pk__in=task_ids).update(status='cancelled', cause_code='USER_CANCELLED', finished_at=timezone.now())
            return
        process = subprocess.Popen([settings.NODE_BINARY, str(settings.BASE_DIR / 'bridge/collector.mjs')],
            cwd=settings.REPO_ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, bufsize=1, start_new_session=True)
        process.stdin.write(json.dumps(config) + '\n'); process.stdin.flush(); process.stdin.close()
        Source.objects.filter(pk=source_slug).update(last_started_at=timezone.now())
        messages = queue.Queue()
        def read_output():
            for line in process.stdout:
                messages.put(line[:2_000_000])
            messages.put(None)
        reader = threading.Thread(target=read_output, daemon=True); reader.start()
        deadline = time.monotonic() + max(900, len(tasks) * 720)
        stop_at = None
        while True:
            stopped = Run.objects.filter(pk=run_id, stop_requested=True).exists()
            source_disabled = not Source.objects.filter(pk=source_slug, live_enabled=True).exists()
            if (stopped or source_disabled or time.monotonic() > deadline) and stop_at is None:
                process.send_signal(signal.SIGTERM); stop_at = time.monotonic()
            if stop_at is not None and time.monotonic() - stop_at > 12 and process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL)
            try:
                line = messages.get(timeout=1)
            except queue.Empty:
                if process.poll() is not None and not reader.is_alive():
                    break
                continue
            if line is None:
                break
            try:
                message = json.loads(line)
            except ValueError:
                error_detail = (error_detail + line)[-2500:]
                continue
            if message.get('type') == 'stage':
                q = message.get('query', {})
                task = mapping.get((q.get('origin'), q.get('destination'), q.get('travelDate')))
                if task:
                    stage = str(message.get('stage', 'collecting'))[:80]
                    if task.stage != stage:
                        task.stage = stage; task.save(update_fields=['stage']); record_event(task, stage)
            if message.get('type') != 'snapshot':
                continue
            for item in message.get('tasks', []):
                task = mapping.get((item.get('origin'), item.get('destination'), item.get('travelDate')))
                if not task:
                    continue
                if message.get('id') and item.get('id'):
                    task.external_id = f'{message["id"]}/{item["id"]}'[:160]
                    task.save(update_fields=['external_id'])
                status = item.get('status')
                if status == 'running':
                    if task.status != 'running':
                        begin_attempt(task)
                    stage = str(item.get('stage') or 'browser_admission')[:80]
                    if stage != task.stage:
                        task.stage = stage; record_event(task, stage)
                    task.worker = f'{source_slug} / agent {item.get("worker") or 1}'
                    task.save(update_fields=['worker', 'stage'])
                elif status not in {'queued', None}:
                    finish_task(task, item, run)
        process.wait(timeout=15)
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        error_detail = str(error)
    finally:
        if process and process.poll() is None:
            process.send_signal(signal.SIGTERM)
            try:
                process.wait(timeout=12)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL); process.wait()
        run.refresh_from_db()
        for task in tasks:
            task.refresh_from_db()
            if task.status in {'queued', 'running'}:
                finish_task(task, {'status': 'interrupted' if run.stop_requested else 'failed',
                    'cause': {'code': 'USER_CANCELLED' if run.stop_requested else 'WORKER_ERROR',
                    'detail': error_detail or 'Collector exited before a verified terminal result.'}}, run)
        Source.objects.filter(pk=source_slug).update(last_finished_at=timezone.now())
        close_old_connections()


def run_collection(run, worker_id):
    claimed = Run.objects.filter(pk=run.pk, status__in=['queued', 'retry_wait']).update(
        status='running', worker_id=worker_id, started_at=run.started_at or timezone.now())
    if not claimed:
        return False
    run.refresh_from_db()
    tasks = run.tasks.filter(status__in=['queued', 'retry_wait']).filter(
        next_retry_at__isnull=True) | run.tasks.filter(status='retry_wait', next_retry_at__lte=timezone.now())
    groups = {}
    for task in tasks:
        groups.setdefault(task.source_id, []).append(task.pk)
    with ThreadPoolExecutor(max_workers=settings.PANEL_SOURCE_WORKERS) as pool:
        futures = [pool.submit(process_source, run.pk, source, ids) for source, ids in groups.items()]
        for future in futures:
            future.result()
    clean_outliers(Quote.objects.filter(task__run=run))
    run.refresh_from_db()
    statuses = set(run.tasks.values_list('status', flat=True))
    if run.stop_requested:
        run.tasks.filter(status__in=['queued', 'retry_wait']).update(status='cancelled', cause_code='USER_CANCELLED', finished_at=timezone.now())
        run.status = 'cancelled'
    elif statuses & {'queued', 'running', 'retry_wait'}:
        run.status = 'retry_wait'
    elif statuses <= {'ok', 'empty'}:
        run.status = 'complete'
    elif 'blocked' in statuses:
        run.status = 'blocked'
    else:
        run.status = 'partial'
    if run.status != 'retry_wait':
        run.finished_at = timezone.now()
    run.save()
    return True


def schedule_due(now=None):
    now = now or timezone.now()
    for schedule in Schedule.objects.filter(enabled=True, next_run_at__lte=now):
        try:
            with transaction.atomic():
                claimed = Schedule.objects.filter(pk=schedule.pk, next_run_at=schedule.next_run_at).update(
                    next_run_at=next_occurrence(schedule, now), last_run_at=now)
                if not claimed:
                    continue
                if Run.objects.filter(schedule=schedule, status__in=['queued', 'running', 'retry_wait', 'stopping']).exists():
                    Schedule.objects.filter(pk=schedule.pk).update(last_error='Previous scheduled run is still active; overlapping occurrence skipped.')
                    continue
                data = {k: getattr(schedule, k) for k in ['sources', 'routes', 'windows', 'browser_mode', 'concurrency', 'auto_retry', 'max_attempts', 'retry_delay']}
                create_run({**data, 'name': schedule.name}, schedule.created_by, schedule, now)
                Schedule.objects.filter(pk=schedule.pk).update(last_error='')
        except ValueError as error:
            Schedule.objects.filter(pk=schedule.pk).update(last_error=str(error), next_run_at=next_occurrence(schedule, now))


def recover_workers():
    host = socket.gethostname()
    for worker in WorkerHeartbeat.objects.filter(host=host).exclude(status='stopped'):
        try:
            os.kill(worker.pid, 0)
            continue  # A real surviving process owns its work, regardless of heartbeat age.
        except PermissionError:
            continue
        except ProcessLookupError:
            pass
        for run in Run.objects.filter(worker_id=worker.id, status__in=['running', 'stopping']):
            for task in run.tasks.filter(status='running').select_related('route', 'source', 'run'):
                finish_task(task, {'status': 'interrupted', 'cause': {'code': 'SERVER_INTERRUPTED', 'detail': 'The owning worker process no longer exists.'}}, run)
            run.status = 'retry_wait' if run.tasks.filter(status__in=['retry_wait', 'queued']).exists() else 'partial'
            run.save(update_fields=['status'])
        worker.status = 'stopped'; worker.save(update_fields=['status'])


def run_diagnostic(check):
    source = check.source
    if source.kind != 'airline' or not source.adapter:
        check.status = 'failed'; check.summary = 'No executable adapter test suite.'; check.save(); return
    check.status = 'running'; check.started_at = timezone.now(); check.save()
    logs = settings.STATE_DIR / 'test-logs'; logs.mkdir(exist_ok=True)
    filename = logs / f'check-{check.id}.txt'
    env = dict(os.environ); env.pop('DISPLAY', None); env.pop('WAYLAND_DISPLAY', None)
    with filename.open('w') as output:
        try:
            files = sorted((settings.REPO_ROOT / source.adapter / 'test').glob('*.test.mjs'))
            result = subprocess.run([settings.NODE_BINARY, '--test', '--test-concurrency=1', *map(str, files)],
                cwd=settings.REPO_ROOT / source.adapter, env=env, stdout=output, stderr=subprocess.STDOUT, timeout=600)
            check.exit_code = result.returncode
            check.status = 'passed' if result.returncode == 0 else 'failed'
        except (OSError, subprocess.TimeoutExpired) as error:
            output.write(str(error)); check.status = 'failed'
    check.finished_at = timezone.now(); check.log_file = str(filename)
    check.summary = filename.read_text()[-12000:]; check.save()
