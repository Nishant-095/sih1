import json
import logging
import os
import queue
import signal
import socket
import subprocess
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED
from datetime import datetime, timedelta, timezone as datetime_timezone
from pathlib import Path
from django.conf import settings
from django.db import close_old_connections, transaction
from django.db.models import Q
from django.utils import timezone
from django.utils.dateparse import parse_datetime
from desk.models import Run, Task, Attempt, Event, Source, Schedule, WorkerHeartbeat, Diagnostic, Quote
from .planning import DENIAL, TRANSIENT, create_run, next_occurrence, travel_date_valid
from .normalization import ingest_verified, clean_outliers
from .evidence import runtime_evidence, indigo_network_failure, search_directory
from .evidence_archive import (
    compress_snapshots_dir, compress_task_evidence_paths, prune_session_caches, read_artifact_json,
)

logger = logging.getLogger(__name__)
from .browser import collector_environment
from .routing import routed_environment, rotate_failed_route, ProxyConfigurationError
from .resources import collection_capacity
from .dispatch import PAIRED_AIRLINE_ROTATION, CarrierPairs
from .recovery import (automatic, probe_allowed, handle_outcome, prepare_access_recoveries,
    defer_pending, only_access_cooldowns, unsubmitted_route_block, unsubmitted_route_reason, cooldown_seconds)


def record_event(task, stage, message='', severity='info'):
    Event.objects.create(run=task.run, task=task, stage=stage, message=message[:2500], severity=severity)


def begin_attempt(task):
    task.attempt_count += 1
    task.status = 'running'
    task.started_at = timezone.now()
    task.next_retry_at = None
    task.finished_at = None
    task.evidence_path = ''
    task.evidence_verified = False
    task.verification = {}
    task.cause_code = ''
    task.cause_detail = ''
    task.save()
    Attempt.objects.create(task=task, number=task.attempt_count)


def finish_task(task, item, run):
    if task.status in {'ok', 'empty', 'failed', 'blocked', 'skipped', 'interrupted', 'retry_wait', 'cancelled'}:
        return
    cause = item.get('cause') or {}
    status = item.get('status', 'failed')
    unsubmitted_reason = unsubmitted_route_reason(task.source_id, item)
    unsubmitted_block = unsubmitted_route_block(task.source_id, item)
    explicit_cancelled_tail = (status == 'skipped' and not item.get('stage')
        and not item.get('runRoot') and cause.get('code') in {'BATCH_STOPPED', 'USER_STOP'}
        and cause.get('detail') in {'Not submitted after USER_CANCELLED', 'Not submitted after USER_STOP'})
    untouched_cancellation = ((status == 'cancelled' or explicit_cancelled_tail) and not task.attempt_count
        and task.stage in {'queued', 'agent_assigned', 'route_wait', 'source_cooldown'})
    if not task.attempt_count and not unsubmitted_reason and not untouched_cancellation:
        begin_attempt(task)
    task.cause_code = str(cause.get('code') or '')[:80]
    task.cause_detail = str(cause.get('detail') or '')[:2500]
    task.finished_at = timezone.now()
    task.stage = str(item.get('stage') or status)[:80]
    task.evidence_path = str(item.get('runRoot') or '')
    task.evidence_verified = item.get('evidenceVerified') is True
    task.verification = item.get('verification') or {'ok': task.evidence_verified,
        'method': 'Independent verifier invoked by the original collector job manager',
        'errors': item.get('evidenceErrors', [])}
    if item.get('networkRoute'):
        task.verification['network_route'] = item['networkRoute']
    if unsubmitted_reason:
        task.verification['submission'] = {'started': False, 'blocked_by': unsubmitted_reason}
    elif untouched_cancellation:
        task.verification['submission'] = {'started': False, 'cancelled_before_start': True}
    if task.evidence_path:
        try:
            runtime = runtime_evidence(task.source, task.evidence_path, item)
            task.verification['runtime'] = runtime
            conflict = runtime['recorded_mode'] and runtime['recorded_mode'] != run.browser_mode
            conflict = conflict or (run.browser_mode != 'headless' and runtime['observed_headless_argument'])
            conflict = conflict or (run.browser_mode == 'headless' and runtime['process_evidence_source'] and not runtime['observed_headless_argument'])
            conflict = conflict or (run.browser_mode == 'background' and status in {'ok','empty'}
                and not runtime['virtual_display_recorded'])
            if conflict:
                task.evidence_verified = False
                task.cause_code = 'BROWSER_MODE_MISMATCH'
                task.cause_detail = 'The saved browser mode differs from the requested collection mode.'
        except ValueError as error:
            task.evidence_verified = False
            task.cause_code = 'EVIDENCE_PATH_INVALID'; task.cause_detail = str(error)
    elif run.browser_mode == 'background' and status in {'ok','empty'}:
        task.evidence_verified = False
        task.cause_code = 'BROWSER_MODE_MISMATCH'
        task.cause_detail = 'The virtual display result has no saved display evidence.'
    if task.cause_code == 'EMPTY_RESULTS':
        correction = indigo_network_failure(task, item)
        if correction:
            task.cause_code = correction['code']
            task.cause_detail = correction['detail']
            task.verification['failure_classification'] = correction
    task.status = status if status in {'ok', 'empty', 'blocked', 'skipped', 'interrupted', 'cancelled'} else 'failed'
    if status in {'ok', 'empty'} and not task.evidence_verified:
        task.status = 'failed'
        if not task.cause_code:
            task.cause_code = 'EVIDENCE_UNVERIFIED'
            task.cause_detail = 'The collector did not independently verify this result.'
    if task.status == 'ok':
        try:
            at = item.get('collectedAt')
            fares = item.get('fares')
            if task.evidence_path:
                search = search_directory(task)
                result = read_artifact_json(search, Path(task.evidence_path).resolve(), 'result.json')
                if not isinstance(result, dict):
                    raise ValueError('Saved result JSON is missing or invalid.')
                if any(result.get('query', {}).get(k) != v for k, v in {'origin': task.route.origin, 'destination': task.route.destination, 'travelDate': str(task.travel_date)}.items()):
                    raise ValueError('Saved result query differs from the task.')
                at = result.get('collectedAt') or result.get('finishedAt')
                if result.get('status') != 'ok':
                    raise ValueError('The saved result is not a successful fare collection.')
                fares = result.get('fares')
                task.evidence_path = str(search)
            if not fares:
                raise ValueError('A successful search must contain verified fares.')
            task.save()
            ingest_verified(task, fares, at)
        except (ValueError, OSError, KeyError, json.JSONDecodeError) as error:
            task.status = 'failed'; task.evidence_verified = False
            task.cause_code = 'NORMALIZATION_FAILED'; task.cause_detail = str(error)
    with transaction.atomic():
        if task.cause_code in DENIAL or status == 'blocked':
            task.status = 'blocked'
            Source.objects.filter(pk=task.source_id).update(paused_reason=task.cause_code or 'ACCESS_DENIED', paused_at=timezone.now())
        task.verification['central_check'] = {'ok': task.evidence_verified,
            'cause': task.cause_code if not task.evidence_verified else ''}
        attempt_status = task.status
        rotate_failed_route(task, item)
        access_scheduled = handle_outcome(task, item, attempt_status)
        current_source = Source.objects.get(pk=task.source_id)
        if (unsubmitted_block and current_source.auto_recover and current_source.enabled
                and current_source.live_enabled and travel_date_valid(task)
                and not Run.objects.filter(pk=run.pk, stop_requested=True).exists()):
            # A skip may arrive before the denied date's terminal snapshot.
            # Hold it durably until the source's single access probe succeeds.
            task.status = 'retry_wait'
            task.stage = 'source_cooldown'
            task.next_retry_at = (current_source.recovery_next_at or
                timezone.now() + timedelta(seconds=cooldown_seconds(1)))
            task.finished_at = None
        if (unsubmitted_reason in TRANSIENT and run.auto_retry and current_source.enabled
                and current_source.live_enabled and not current_source.paused_reason
                and travel_date_valid(task)
                and not Run.objects.filter(pk=run.pk,stop_requested=True).exists()):
            task.status = 'retry_wait'
            task.stage = 'route_wait'
            task.next_retry_at = timezone.now() + timedelta(seconds=run.retry_delay)
            task.finished_at = None
        if (not access_scheduled and task.status in {'failed', 'interrupted'} and task.cause_code in TRANSIENT and run.auto_retry
                and task.attempt_count < run.max_attempts and travel_date_valid(task)
                and not current_source.paused_reason and current_source.live_enabled
                and not run.stop_requested):
            task.status = 'retry_wait'
            task.next_retry_at = timezone.now() + timedelta(seconds=run.retry_delay)
        task.save()
        Attempt.objects.filter(task=task, number=task.attempt_count).update(status=attempt_status,
            finished_at=task.finished_at, cause_code=task.cause_code, cause_detail=task.cause_detail,
            evidence_path=task.evidence_path, verification=task.verification)
        record_event(task, task.status, task.cause_detail or f'{task.quotes.count()} verified fare observations',
            'error' if attempt_status in {'failed', 'blocked'} else 'info')


def process_source(run_id, source_slug, task_ids, agent_id=None):
    close_old_connections()
    run = Run.objects.get(pk=run_id)
    source = Source.objects.get(pk=source_slug)
    positions = {pk: index for index, pk in enumerate(task_ids)}
    tasks = sorted(Task.objects.select_related('route', 'source', 'run').filter(pk__in=task_ids),
        key=lambda task: positions[task.pk])
    if run.stop_requested:
        Task.objects.filter(pk__in=task_ids).update(status='cancelled', cause_code='USER_CANCELLED', finished_at=timezone.now())
        return
    recovery_check = len(tasks) == 1 and probe_allowed(source, tasks[0])
    if (source.paused_reason and not recovery_check) or not source.live_enabled:
        for task in tasks:
            task.status = 'blocked'; task.cause_code = source.paused_reason or 'COLLECTOR_DISABLED'
            task.cause_detail = 'The collector is paused or disabled.'; task.finished_at = timezone.now(); task.save()
        return
    expired = [t for t in tasks if not travel_date_valid(t)]
    if expired:
        finished_at = timezone.now()
        for task in expired:
            task.status = 'failed'; task.cause_code = 'TRAVEL_DATE_PASSED'; task.finished_at = finished_at; task.save()
        tasks = [t for t in tasks if travel_date_valid(t)]
    if not tasks:
        return
    gate = source_ready_at(source)
    while gate and timezone.now() < gate:
        if Run.objects.filter(pk=run_id, stop_requested=True).exists():
            Task.objects.filter(pk__in=[t.pk for t in tasks]).update(status='cancelled', cause_code='USER_CANCELLED', finished_at=timezone.now())
            return
        Task.objects.filter(pk__in=[t.pk for t in tasks], status__in=['queued', 'retry_wait']).update(stage='source_cooldown')
        time.sleep(min(1, max(0.01, (gate - timezone.now()).total_seconds())))
    mapping = {(t.route.origin, t.route.destination, str(t.travel_date)): t for t in tasks}
    config = {'source': source_slug, 'mode': run.browser_mode, 'concurrency': 1 if agent_id is not None else min(run.concurrency, 1 if source_slug in {'express', 'spicejet'} else 3),
        'searchRetries': 0,
        'routeBatches': True,
        'dateSearchIntervalMs': max(10, source.min_interval) * 1000 if source_slug == 'express' else 10000,
        'intervalMs': max(10, source.min_interval) * 1000,
        'output': str(settings.STATE_DIR / 'collector-runs' / source_slug),
        'tasks': [{'origin': t.route.origin, 'destination': t.route.destination, 'travelDate': str(t.travel_date), 'offset': t.window} for t in tasks]}
    process = None
    error_detail = ''
    network_route = None
    try:
        if Run.objects.filter(pk=run_id, stop_requested=True).exists():
            Task.objects.filter(pk__in=task_ids).update(status='cancelled', cause_code='USER_CANCELLED', finished_at=timezone.now())
            return
        env, network_route = routed_environment(source, collector_environment(mode=run.browser_mode))
        process = subprocess.Popen([settings.NODE_BINARY, str(settings.BASE_DIR / 'bridge/collector.mjs')],
            cwd=settings.REPO_ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, bufsize=1, start_new_session=True, env=env)
        process.stdin.write(json.dumps(config) + '\n'); process.stdin.flush(); process.stdin.close()
        Source.objects.filter(pk=source_slug).update(last_started_at=timezone.now())
        messages = queue.Queue()
        finalized_task_ids = set()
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
                if task and task.pk not in finalized_task_ids:
                    task.refresh_from_db()
                    if Run.objects.filter(pk=run_id, stop_requested=True).exists():
                        continue
                    if task.status not in {'queued', 'retry_wait', 'running'}:
                        continue
                    stage = str(message.get('stage', 'collecting'))[:80]
                    if task.stage != stage:
                        task.stage = stage; task.save(update_fields=['stage']); record_event(task, stage)
            if message.get('type') != 'snapshot':
                continue
            for item in message.get('tasks', []):
                task = mapping.get((item.get('origin'), item.get('destination'), item.get('travelDate')))
                if not task:
                    continue
                if task.pk in finalized_task_ids:
                    continue
                task.refresh_from_db()
                status = item.get('status')
                if status == 'running':
                    if Run.objects.filter(pk=run_id, stop_requested=True).exists():
                        continue
                    if task.status not in {'queued', 'retry_wait', 'running'}:
                        continue
                    if message.get('id') and item.get('id'):
                        task.external_id = f'{message["id"]}/{item["id"]}'[:160]
                        task.save(update_fields=['external_id'])
                    reserved_date = (len(tasks) > 1
                        and not item.get('stage') and not item.get('attempt'))
                    if task.status != 'running' and not reserved_date:
                        begin_attempt(task)
                    stage = str(item.get('stage') or ('route_wait' if reserved_date else 'browser_admission'))[:80]
                    if stage != task.stage:
                        task.stage = stage; record_event(task, stage)
                    task.worker = (f'agent {agent_id} · {source_slug}' if agent_id is not None
                        else f'{source_slug} / agent {item.get("worker") or 1}')
                    task.save(update_fields=['worker', 'stage'])
                elif status not in {'queued', None}:
                    if message.get('id') and item.get('id'):
                        task.external_id = f'{message["id"]}/{item["id"]}'[:160]
                        task.save(update_fields=['external_id'])
                    if network_route:
                        item['networkRoute'] = {**network_route, **(item.get('networkRoute') or {})}
                    finish_task(task, item, run)
                    finalized_task_ids.add(task.pk)
                    _compress_finished_leaf(task)
        process.wait(timeout=15)
    except ProxyConfigurationError as error:
        error_detail = str(error)
        for task in tasks:
            if task.status == 'retry_wait':
                begin_attempt(task)
            finish_task(task, {'status':'failed', 'cause':{'code':'PROXY_CONFIGURATION_ERROR','detail':error_detail}}, run)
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
                finish_task(task, {'status': 'cancelled' if run.stop_requested else 'failed',
                    'cause': {'code': 'USER_CANCELLED' if run.stop_requested else 'WORKER_ERROR',
                    'detail': error_detail or 'Collector exited before a verified terminal result.'}}, run)
        _finalize_run_storage(tasks, source)
        Source.objects.filter(pk=source_slug).update(last_finished_at=timezone.now())
        close_old_connections()


def _compress_finished_leaf(task):
    """Compress a verified leaf search directory while a parent batch may still be active."""
    if not task.evidence_path:
        return
    target = Path(task.evidence_path)
    if not target.is_dir():
        return
    if any((target / name).is_file() for name in ('manifest.json', 'manifest.json.zst')):
        return
    try:
        compress_snapshots_dir(target, level=9, compress_meta=True)
    except Exception as error:
        logger.warning('Failed to compress search evidence %s: %s', target, error)


def _finalize_run_storage(tasks, source):
    """Compress remaining batch evidence/metadata and prune regenerable Chrome caches."""
    evidence_paths = [t.evidence_path for t in tasks if t.evidence_path and Path(t.evidence_path).is_dir()]
    if not evidence_paths:
        return
    try:
        compress_task_evidence_paths(evidence_paths, include_parent_meta=True, level=9)
    except Exception as error:
        logger.warning('Failed to compress run evidence for %s: %s', source.slug, error)
    if source.adapter:
        try:
            prune_session_caches(settings.REPO_ROOT, [source.adapter])
        except Exception as error:
            logger.warning('Failed to prune session caches for %s: %s', source.slug, error)


def source_ready_at(source):
    interval = max(10, source.min_interval)
    reference = source.last_started_at or source.last_finished_at
    gates = [reference + timedelta(seconds=interval)] if reference else []
    if source.pk == 'indigo':
        # Preserve durable launch spacing and burst rests when dispatch
        # creates one-query jobs. Wait before assigning a scarce browser agent.
        try:
            state = json.loads((settings.STATE_DIR / 'collector-runs' / 'indigo' / '.search-pacing.json').read_text())
            values = [state[key] for key in ['lastLaunchAt','lastFinishedAt','burstCount']]
            if state.get('version') == 1 and all(type(value) is int and 0 <= value <= 2**53-1 for value in values):
                launch, finished, burst = values
                for milliseconds in [launch]:
                    if milliseconds:
                        gates.append(datetime.fromtimestamp(milliseconds/1000,datetime_timezone.utc)+timedelta(seconds=interval))
                if burst >= 6 and max(launch,finished):
                    gates.append(datetime.fromtimestamp(max(launch,finished)/1000,datetime_timezone.utc)+timedelta(seconds=90))
        except (OSError,ValueError,KeyError,TypeError,OverflowError):
            # A malformed state is reported by the original collector loader;
            # it must not crash other carriers' queues in the central dispatcher.
            pass
    return max(gates) if gates else None


def run_collection(run, worker_id):
    # Validate configuration before taking durable ownership of a run.
    capacity = collection_capacity(settings.PANEL_SOURCE_WORKERS)
    claimed = Run.objects.filter(pk=run.pk, status__in=['queued', 'retry_wait']).update(
        status='running', worker_id=worker_id, started_at=run.started_at or timezone.now())
    if not claimed:
        return False
    run.refresh_from_db()
    prepare_access_recoveries(run)
    tasks = run.tasks.filter(status__in=['queued', 'retry_wait']).filter(
        next_retry_at__isnull=True) | run.tasks.filter(status='retry_wait', next_retry_at__lte=timezone.now())
    groups = {}
    cohorts = {}
    for task in tasks.select_related('route').order_by('pk'):
        groups.setdefault(task.source_id, []).append(task.pk)
        cohorts.setdefault((f'{task.route.origin}-{task.route.destination}', task.travel_date, task.window), {})[task.source_id] = task.pk
    for source in run.tasks.values_list('source_id',flat=True).distinct():
        groups.setdefault(source,[])
    workers = min(2, capacity['source_workers'], capacity.get('max_agents', capacity['source_workers']))
    source_order = list(dict.fromkeys([*PAIRED_AIRLINE_ROTATION, *run.plan.get('sources', []), *groups]))
    route_order = {code:index for index, code in enumerate(run.plan.get('routes', []))}
    window_order = {window:index for index, window in enumerate(run.plan.get('windows', []))}
    cohorts = dict(sorted(cohorts.items(), key=lambda item: (
        route_order.get(item[0][0], len(route_order)),
        window_order.get(item[0][2], len(window_order)), item[0][1], item[0][0])))
    turns = CarrierPairs([{source:cohort[source] for source in source_order if source in cohort}
        for cohort in cohorts.values()], wave_size=workers, source_order=source_order)
    previous_policy = run.plan.get('dispatch_policy')
    if previous_policy and previous_policy != 'paired_airline_rotation_v5':
        run.plan = {**run.plan, 'dispatch_transitions': [*run.plan.get('dispatch_transitions', []), {
            'at': timezone.now().isoformat(), 'previous_policy': previous_policy,
            'policy': 'paired_airline_rotation_v5',
            'applies_to_pending_task_ids': [task_id for cohort in cohorts.values() for task_id in cohort.values()],
        }]}
    run.plan = {key:value for key,value in run.plan.items() if key not in ['wave_size','dispatch_seed']}
    run.plan.update(dispatch_policy='paired_airline_rotation_v5', indigo_collection='route_date_edits_v1', airline_collection='route_date_edits_v1',
        agent_limit=workers, wave_size=workers,
        airline_rotation_order=[source for source in source_order if source in groups])
    run.save(update_fields=['plan'])
    free_agents = list(range(1, workers + 1))
    dispatch_id = uuid.uuid4().hex[:8]
    dispatched = set()
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {}
        while turns or futures:
            # Reclaim completed workers; the pair barrier holds the next turn
            # until every assigned search in the current pair has finished.
            for future in list(futures):
                if not future.done():
                    continue
                source, task_ids, agent = futures.pop(future)
                turns.complete(source)
                free_agents.append(agent)
                try:
                    future.result()
                except Exception as error:
                    close_old_connections()
                    run.refresh_from_db()
                    for task in Task.objects.select_related('route', 'source', 'run').filter(pk__in=task_ids):
                        if task.status in {'queued','running'}:
                            finish_task(task, {'status':'failed', 'cause':{'code':'WORKER_ERROR',
                                'detail':f'Airline worker stopped unexpectedly: {error}'}}, run)
            run.refresh_from_db()
            # A manual/automatic resume can restore tasks after this run's
            # initial queue was built. Discover those unassigned tasks live.
            assigned_ids=[task_id for source,task_ids,agent in futures.values() for task_id in task_ids]
            for task_id,source in run.tasks.filter(status='queued',stage='queued').exclude(
                    pk__in=assigned_ids).values_list('pk','source_id'):
                turns.enqueue(source,task_id)
                groups.setdefault(source,[])
            now = timezone.now()
            sources = {s.pk:s for s in Source.objects.filter(pk__in=groups)}
            if not run.stop_requested and any(automatic(state) and (
                    not state.recovery_next_at or not state.recovery_probe_task_id)
                    for state in sources.values()):
                # Recovery can be enabled from the dashboard while other
                # airlines are still collecting. Adopt that change now rather
                # than waiting for the entire run to return to the worker loop.
                prepare_access_recoveries(run)
                sources = {s.pk:s for s in Source.objects.filter(pk__in=groups)}
            ready = set()
            for source, state in sources.items():
                if not run.stop_requested and automatic(state):
                    if not state.recovery_next_at or not state.recovery_probe_task_id:
                        continue
                    defer_pending(state, run.pk)
                    probe = Task.objects.select_related('run').get(pk=state.recovery_probe_task_id)
                    if probe.run_id == run.pk:
                        turns.ensure_front(source, probe.pk)
                        if probe_allowed(state, probe, now):
                            available_at = source_ready_at(state)
                            if available_at is None or available_at <= now:
                                ready.add(source)
                    continue
                if run.stop_requested or state.paused_reason or not state.live_enabled:
                    pending = turns.remove(source)
                    if pending:
                        cancelled = run.stop_requested
                        status = ('cancelled' if cancelled else 'skipped' if source in dispatched else 'blocked')
                        code = ('USER_CANCELLED' if cancelled else 'BATCH_STOPPED' if source in dispatched
                            else state.paused_reason or 'COLLECTOR_DISABLED')
                        Task.objects.filter(pk__in=pending, status__in=['queued','retry_wait']).update(
                            status=status, cause_code=code,
                            cause_detail=('Collection cancelled.' if cancelled else
                                f'Collector paused or disabled: {state.paused_reason or "COLLECTOR_DISABLED"}'),
                            finished_at=now)
                    continue
                available_at = source_ready_at(state)
                if available_at is None or available_at <= now:
                    ready.add(source)
            if not futures:
                free_agents.sort()
            while free_agents and turns:
                chosen = turns.take(ready)
                if chosen is None:
                    break
                source, task_id = chosen
                agent = free_agents.pop(0)
                dispatched.add(source)
                task = Task.objects.select_related('run', 'route').get(pk=task_id)
                task_ids = [task_id]
                if not sources[source].paused_reason:
                    # Keep a route's dates in one owned browser/results page.
                    # Only take due tasks already in this dispatch queue; a
                    # recovery probe and future retry retain their own gates.
                    followups = Task.objects.filter(pk__in=list(turns.pending.get(source, [])),
                        run=run, source_id=source, route_id=task.route_id,
                        status__in=['queued', 'retry_wait']).filter(
                            Q(next_retry_at__isnull=True) | Q(status='retry_wait', next_retry_at__lte=now))
                    task_ids.extend(turns.take_followups(source, followups.values_list('pk', flat=True)))
                    task_ids = list(Task.objects.filter(pk__in=task_ids).order_by('travel_date', 'pk').values_list('pk', flat=True))
                for assigned in Task.objects.select_related('route').filter(pk__in=task_ids):
                    assigned.stage='agent_assigned';assigned.worker=f'agent {agent} · {source}'
                    assigned.save(update_fields=['stage','worker'])
                    suffix = (f'{len(task_ids)} dates in one route browser; ' if len(task_ids) > 1 else '')
                    record_event(assigned,'agent_assigned',f'Pair {dispatch_id}/{turns.pair_number} · Agent {agent} assigned to {source}; '
                        f'{assigned.route.origin}–{assigned.route.destination} {assigned.travel_date}, '
                        f'{suffix}paired airline turn; the next pair waits for both agents to finish.')
                future = pool.submit(process_source, run.pk, source, task_ids, agent)
                futures[future] = (source, task_ids, agent)
            if futures:
                wait(tuple(futures), timeout=0.25, return_when=FIRST_COMPLETED)
            elif turns:
                # A long access cooldown must not occupy the orchestration
                # owner: persist the run and let other queued runs proceed.
                pending_sources = [s for s in sources if turns.pending.get(s)]
                if pending_sources and all(automatic(sources[s]) for s in pending_sources):
                    break
                # Cooldowns hold no worker and never reserve a browser slot.
                time.sleep(0.25)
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
                next_run_at = next_occurrence(schedule, now)
                if schedule.frequency == 'interval':
                    # One catch-up after downtime; keep future ticks anchored
                    # to the saved schedule rather than the late worker start.
                    period = next_run_at - now
                    steps = (now - schedule.next_run_at) // period + 1
                    next_run_at = schedule.next_run_at + period * steps
                claimed = Schedule.objects.filter(pk=schedule.pk, next_run_at=schedule.next_run_at).update(
                    next_run_at=next_run_at, last_run_at=now)
                if not claimed:
                    continue
                active_runs=Run.objects.filter(schedule=schedule, status__in=['queued', 'running', 'retry_wait', 'stopping'])
                if any(not only_access_cooldowns(active) for active in active_runs):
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
