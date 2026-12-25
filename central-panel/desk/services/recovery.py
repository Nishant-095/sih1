"""Durable, single-search access checks; a timer never declares access restored."""
import math
from datetime import timedelta
from django.conf import settings
from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from desk.models import Source, Task, Run, Attempt, Event
from .planning import TRANSIENT, travel_date_valid, travel_date_active_q

# Access checks use the selected source route after the configured cooldown.
ACCESS_BLOCKS = {'ACCESS_DENIED', 'RATE_LIMITED', 'CAPTCHA', 'SESSION_EXPIRED',
    'SESSION_INVALID', 'VERIFICATION_SERVICE_UNAVAILABLE', 'PROXY_CONNECTION_FAILED',
    'PROXY_EGRESS_UNVERIFIED', 'PROXY_EXIT_CHANGED'}
ACTIVE_RUNS = ['queued', 'running', 'retry_wait']
ROUTE_BLOCK_SKIPS = {f'Not submitted after {code}': code for code in ACCESS_BLOCKS}


def unsubmitted_route_reason(source_id, item):
    """Recognize a source's explicit untouched route-batch tail."""
    cause = item.get('cause') or {}
    if (source_id in {'indigo', 'airindia', 'express', 'akasa', 'spicejet'}
            and item.get('status') == 'skipped' and cause.get('code') == 'BATCH_STOPPED'
            and not item.get('stage') and not item.get('runRoot')):
        reasons = {f'Not submitted after {code}': code for code in ACCESS_BLOCKS | TRANSIENT}
        return reasons.get(cause.get('detail'))
    return None


def unsubmitted_route_block(source_id, item):
    reason = unsubmitted_route_reason(source_id, item)
    return reason if reason in ACCESS_BLOCKS else None


def resumable_skips(tasks):
    # Older route batches reserved an attempt for every date at browser launch.
    # Their exact collector message proves these dates were never submitted;
    # preserve that attempt history while allowing the unfinished work to resume.
    return tasks.filter(status='skipped', cause_code='BATCH_STOPPED').filter(
        Q(attempt_count=0) | Q(source_id='indigo', evidence_path='',
            cause_detail__in=ROUTE_BLOCK_SKIPS))


def only_access_cooldowns(run):
    """Waiting for access must not suppress tomorrow's healthy-airline batch."""
    if run.status != 'retry_wait':
        return False
    pending=run.tasks.filter(status__in=['queued','running','retry_wait'])
    return pending.exists() and not pending.exclude(status='retry_wait',
        stage='source_cooldown',source__auto_recover=True,
        source__paused_reason__in=ACCESS_BLOCKS).exists()


def automatic(source):
    return (source.kind == 'airline' and source.adapter and source.auto_recover and source.enabled
        and source.live_enabled and source.paused_reason in ACCESS_BLOCKS
        and source.paused_at is not None)


def cooldown_seconds(failures, hint=None):
    seconds = (settings.PANEL_BLOCK_COOLDOWN_SECONDS if failures <= 1
        else settings.PANEL_BLOCK_RETRY_COOLDOWN_SECONDS)
    if type(hint) in (int, float) and math.isfinite(hint) and 0 <= hint <= 2**31-1:
        seconds = max(seconds, math.ceil(hint))
    return seconds


def probe_allowed(source, task, now=None):
    now = now or timezone.now()
    return (automatic(source) and source.recovery_probe_task_id == task.pk
        and source.recovery_next_at is not None and source.recovery_next_at <= now
        and travel_date_valid(task, now)
        and not task.run.stop_requested and task.run.status in ACTIVE_RUNS)


def defer_pending(source, run_id):
    """Keep unsubmitted searches durable while a source cools down."""
    pending = Task.objects.filter(run_id=run_id, source=source,
        status__in=['queued', 'retry_wait'], source__auto_recover=True,
        source__enabled=True, source__live_enabled=True,
        source__paused_reason__in=ACCESS_BLOCKS, source__paused_at__isnull=False,
        source__recovery_probe_task_id=source.recovery_probe_task_id,
        source__recovery_next_at=source.recovery_next_at).exclude(pk=source.recovery_probe_task_id)
    # The dispatcher may have read this source just before its probe succeeded.
    # Check the live source in each UPDATE so that stale state cannot put the
    # newly released queue back into a cooldown that no longer exists.
    pending.filter(status='queued').update(status='retry_wait', stage='source_cooldown',
        next_retry_at=source.recovery_next_at, finished_at=None)
    pending.filter(next_retry_at__lt=source.recovery_next_at).update(
        next_retry_at=source.recovery_next_at, stage='source_cooldown')


def release_pending(source):
    Task.objects.filter(source=source, status='retry_wait', stage='source_cooldown',
        run__stop_requested=False, run__status__in=ACTIVE_RUNS).update(
            status='queued', stage='queued', next_retry_at=None, finished_at=None,
            cause_code='', cause_detail='')


@transaction.atomic
def resume_source_work(source, run=None):
    """A resume restores work, not just the collector's status badge."""
    if not Source.objects.filter(pk=source.pk,paused_reason='',live_enabled=True,enabled=True).exists():
        return 0
    release_pending(source)
    if run is None:
        active=list(Run.objects.filter(tasks__source=source,stop_requested=False,
            status__in=ACTIVE_RUNS).distinct())
        if active:
            return sum(resume_source_work(source,current) for current in active)
        run=Run.objects.filter(tasks__source=source).distinct().order_by('-created_at').first()
    if not run or run.stop_requested or run.status not in ACTIVE_RUNS+['blocked','partial']:
        return 0
    eligible=Task.objects.filter(run=run,source=source).filter(travel_date_active_q())
    denied_ids=list(eligible.filter(status='blocked',cause_code__in=ACCESS_BLOCKS).values_list('pk',flat=True))
    skipped_ids=list(resumable_skips(eligible).values_list('pk',flat=True))
    ids=denied_ids+skipped_ids
    if not ids:return 0
    count=Task.objects.filter(pk__in=ids).update(status='queued',stage='queued',
        next_retry_at=None,finished_at=None,cause_code='',cause_detail='')
    Run.objects.filter(pk=run.pk,status__in=['blocked','partial'],stop_requested=False).update(
        status='retry_wait',finished_at=None)
    Event.objects.create(run=run,stage='access_work_resumed',
        message=f'{source.name} resumed; {count} unfinished searches returned to the rotation.')
    return count


def handle_outcome(task, item, attempt_status):
    """Called before the immutable attempt is finalized; returns retry scheduling."""
    now = timezone.now()
    with transaction.atomic():
        source = Source.objects.get(pk=task.source_id)
        live_run = Run.objects.get(pk=task.run_id)
        if not automatic(source) or live_run.stop_requested:
            return False
        is_probe = source.recovery_probe_task_id == task.pk
        success = task.status in {'ok', 'empty'} and task.evidence_verified
        if is_probe and success:
            Source.objects.filter(pk=source.pk).update(paused_reason='', paused_at=None,
                recovery_next_at=None, recovery_probe_task=None, recovery_failures=0)
            release_pending(source)
            Event.objects.create(run_id=task.run_id, task=task, stage='access_restored',
                message=f'Automatic access check passed. {source.name} searches resume in the airline rotation.')
            return False
        if attempt_status != 'blocked' and not is_probe:
            return False
        if not travel_date_valid(task, now):
            return False
        failures = source.recovery_failures + 1
        due = now + timedelta(seconds=cooldown_seconds(failures, (item.get('cause') or {}).get('retryAfterSeconds')))
        Source.objects.filter(pk=source.pk).update(recovery_failures=failures,
            recovery_next_at=due, recovery_probe_task=task)
        source.recovery_probe_task_id=task.pk;source.recovery_next_at=due
        task.status='retry_wait';task.stage='source_cooldown';task.next_retry_at=due
        defer_pending(source, task.run_id)
        Event.objects.create(run_id=task.run_id, task=task, stage='access_cooldown',
            message=f'{source.name} is cooling down. One automatic access check is scheduled for {due.isoformat()}. Other airlines continue.')
        return True


def prepare_access_recoveries(run=None):
    """Adopt pre-upgrade blocks and retain recovery state across process restarts."""
    now=timezone.now(); active_q = travel_date_active_q(now)
    # Reconcile resumes issued by older app versions that only cleared a badge.
    for ready in Source.objects.filter(kind='airline',auto_recover=True,
            live_enabled=True,enabled=True,paused_reason=''):
        resume_source_work(ready,run)
        if ready.recovery_next_at or ready.recovery_probe_task_id:
            Source.objects.filter(pk=ready.pk,paused_reason='').update(
                recovery_next_at=None,recovery_probe_task=None,recovery_failures=0)
    for source in Source.objects.filter(kind='airline', auto_recover=True,
            live_enabled=True, enabled=True, paused_reason__in=ACCESS_BLOCKS,
            paused_at__isnull=False).select_related('recovery_probe_task__run'):
        probe=source.recovery_probe_task
        if (probe and travel_date_valid(probe, now) and not probe.run.stop_requested
                and probe.run.status in ACTIVE_RUNS
                and probe.status in ['queued','retry_wait','running'] and source.recovery_next_at):
            # Adopt a longer policy without resetting the clock or interrupting
            # an access check that has already started.
            required=source.paused_at+timedelta(seconds=cooldown_seconds(source.recovery_failures))
            if probe.status!='running' and source.recovery_next_at<required:
                Source.objects.filter(pk=source.pk).update(recovery_next_at=required)
                source.recovery_next_at=required
                Task.objects.filter(pk=probe.pk,status__in=['queued','retry_wait']).update(next_retry_at=required)
                defer_pending(source,probe.run_id)
            continue
        # A cancelled run is never resumed. Prefer the attempt that caused the
        # current block, including a legacy run whose remaining tasks were skipped.
        context=Attempt.objects.filter(task__source=source,
            task__run__stop_requested=False, task__run__status__in=ACTIVE_RUNS+['blocked','partial'],
            cause_code__in=ACCESS_BLOCKS, finished_at__gte=source.paused_at-timedelta(seconds=1))
        if run is not None:
            context=context.filter(task__run=run)
        previous=context.select_related('task__run').order_by('-finished_at').first()
        candidate=None
        if previous:
            task=previous.task
            if travel_date_valid(task, now) and task.status in ['blocked','retry_wait','queued']:
                candidate=task
            else:
                candidate=Task.objects.filter(run=task.run,source=source,
                    status__in=['queued','retry_wait','skipped']).filter(active_q).order_by('pk').first()
        if candidate is None:
            pending=Task.objects.filter(source=source,
                run__stop_requested=False, run__status__in=ACTIVE_RUNS).filter(active_q).filter(
                    Q(status__in=['queued','retry_wait']) | Q(status='blocked',cause_code__in=ACCESS_BLOCKS))
            if run is not None:pending=pending.filter(run=run)
            candidate=pending.select_related('run').order_by('run__created_at','pk').first()
        if candidate is None:
            if source.recovery_next_at or source.recovery_probe_task_id:
                Source.objects.filter(pk=source.pk).update(recovery_next_at=None,recovery_probe_task=None)
            continue
        with transaction.atomic():
            source.refresh_from_db();candidate.refresh_from_db()
            if not automatic(source) or candidate.run.stop_requested:
                continue
            failures=max(1,source.recovery_failures)
            due=source.recovery_next_at or source.paused_at+timedelta(seconds=cooldown_seconds(failures))
            Source.objects.filter(pk=source.pk).update(recovery_failures=failures,
                recovery_next_at=due,recovery_probe_task=candidate)
            source.recovery_next_at=due;source.recovery_probe_task_id=candidate.pk
            Task.objects.filter(pk=candidate.pk).update(status='retry_wait',stage='source_cooldown',next_retry_at=due)
            # Only automatic, never-submitted skips in this affected run return.
            resumable_skips(Task.objects.filter(run=candidate.run,source=source).filter(active_q)).update(
                    status='retry_wait',stage='source_cooldown',next_retry_at=due,finished_at=None)
            defer_pending(source,candidate.run_id)
            Run.objects.filter(pk=candidate.run_id,stop_requested=False,
                status__in=['blocked','partial']).update(status='retry_wait',finished_at=None)
            Event.objects.create(run_id=candidate.run_id,task=candidate,stage='access_cooldown',
                message=f'Automatic {source.name} access recovery enabled. Next check: {due.isoformat()}.')
    # A deferred query cannot run once its travel date has passed (preserving in-flight overnight rollover).
    expired=Task.objects.filter(source__auto_recover=True,status='retry_wait',
        run__stop_requested=False,run__status__in=ACTIVE_RUNS,
        stage='source_cooldown').exclude(active_q)
    run_ids=list(expired.values_list('run_id',flat=True).distinct())
    expired.update(status='failed',cause_code='TRAVEL_DATE_PASSED',next_retry_at=None,finished_at=now)
    for run_id in run_ids:
        if not Task.objects.filter(run_id=run_id,status__in=['queued','running','retry_wait']).exists():
            Run.objects.filter(pk=run_id,status='retry_wait').update(status='partial',finished_at=now)
