import re
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from django.db import transaction
from django.utils import timezone
from desk.models import Source, Route, Run, Task, Audit
from .catalog import CITIES, WINDOWS

DENIAL = {'ACCESS_DENIED', 'CAPTCHA', 'RATE_LIMITED', 'SESSION_EXPIRED', 'SESSION_INVALID',
    'VERIFICATION_SERVICE_UNAVAILABLE'}
TRANSIENT = {'SITE_NETWORK_FAILURE', 'SITE_UNAVAILABLE', 'LOADING_TIMEOUT', 'RESULTS_TIMEOUT',
    'NAVIGATION_TIMEOUT', 'BROWSER_START_FAILED', 'WORKER_ERROR', 'WORKER_LAUNCH_FAILED', 'SERVER_INTERRUPTED', 'SOURCE_POLICY_UNAVAILABLE'}
TERMINAL_TASK = {'ok', 'empty', 'failed', 'blocked', 'skipped', 'interrupted', 'cancelled'}


def integer(value, name, low, high):
    if isinstance(value, bool):
        raise ValueError(f'{name} must be a whole number.')
    try:
        result = int(value)
        if str(result) != str(value):
            raise ValueError()
    except (TypeError, ValueError, OverflowError):
        raise ValueError(f'{name} must be a whole number.')
    if not low <= result <= high:
        raise ValueError(f'{name} must be between {low} and {high}.')
    return result


def validate_plan(data, *, check_policy=True):
    if not isinstance(data.get('sources'), list) or not all(isinstance(s, str) for s in data['sources']):
        raise ValueError('Sources must be a list of registered source identifiers.')
    slugs = list(dict.fromkeys(data.get('sources', [])))
    if not slugs or len(slugs) > 11:
        raise ValueError('Select at least one source.')
    sources = list(Source.objects.filter(slug__in=slugs, enabled=True))
    if len(sources) != len(slugs):
        raise ValueError('A selected source is missing or disabled.')
    mode = data.get('browser_mode', 'headless')
    if mode not in ['headless', 'headed', 'background']:
        raise ValueError('Select a supported browser mode.')
    for source in sources:
        if not source.adapter or mode not in source.modes:
            raise ValueError(f'{source.name} does not have a live adapter for this mode.')
        if check_policy and (not source.live_enabled or source.policy_status != 'reviewed'):
            raise ValueError(f'Review source access and enable {source.name} in Source governance first.')
        if check_policy and source.paused_reason:
            raise ValueError(f'{source.name} is paused after {source.paused_reason}. Review access before resuming.')
    raw_routes = data.get('routes', [])
    if isinstance(raw_routes, str):
        raw_routes = re.split(r'[,\s]+', raw_routes.strip())
    if not isinstance(raw_routes, list):
        raise ValueError('Routes must be a list of airport pairs.')
    routes = list(dict.fromkeys(str(r).upper().replace(':', '-').replace('→', '-') for r in raw_routes))
    if not routes or len(routes) > 10:
        raise ValueError('Choose 1–10 routes.')
    for route in routes:
        if not re.fullmatch(r'[A-Z]{3}-[A-Z]{3}', route) or route[:3] == route[-3:]:
            raise ValueError(f'Invalid route: {route}. Use DEL-BOM.')
    if not isinstance(data.get('windows', WINDOWS), list):
        raise ValueError('Booking windows must be a list of day counts.')
    windows = sorted(set(integer(w, 'Booking window', 1, 330) for w in data.get('windows', WINDOWS)))
    if not windows or len(windows) > 6 or len(routes) * len(windows) > 54:
        raise ValueError('Select 1–6 windows and at most 54 searches per source.')
    return {'sources': slugs, 'routes': routes, 'windows': windows, 'browser_mode': mode,
        'concurrency': integer(data.get('concurrency', 1), 'Workers', 1, 3),
        'auto_retry': data.get('auto_retry', True) is True,
        'max_attempts': integer(data.get('max_attempts', 2), 'Maximum recheck attempts', 1, 3),
        'retry_delay': integer(data.get('retry_delay', 120), 'Recheck delay', 60, 86400)}


@transaction.atomic
def create_run(data, actor=None, schedule=None, now=None):
    plan = validate_plan(data)
    now = now or timezone.now()
    today = timezone.localdate(now, ZoneInfo('Asia/Kolkata'))
    run = Run.objects.create(name=str(data.get('name', 'Fare collection'))[:140],
        created_by=actor, schedule=schedule, plan=plan, created_at=now,
        **{k: plan[k] for k in ['browser_mode', 'concurrency', 'auto_retry', 'max_attempts', 'retry_delay']})
    tasks = []
    for code in plan['routes']:
        origin, destination = code.split('-')
        route, _ = Route.objects.get_or_create(origin=origin, destination=destination,
            defaults={'origin_city': CITIES.get(origin, origin), 'destination_city': CITIES.get(destination, destination)})
        for source in plan['sources']:
            for window in plan['windows']:
                tasks.append(Task(run=run, source_id=source, route=route,
                    travel_date=today + timedelta(days=window), window=window))
    Task.objects.bulk_create(tasks)
    Audit.objects.create(actor=actor, action='run.created', target=str(run.id), detail=plan)
    return run


@transaction.atomic
def retry_run(source_run, actor=None, task_id=None):
    if source_run.status in {'running', 'queued', 'retry_wait', 'stopping'}:
        raise ValueError('Wait for this run to finish before rechecking it.')
    tasks = source_run.tasks.select_related('source', 'route').filter(status__in=['failed', 'interrupted', 'skipped'])
    if task_id:
        tasks = tasks.filter(id=task_id)
    today = timezone.localdate()
    selected = [t for t in tasks if t.travel_date > today and t.cause_code not in DENIAL
        and t.cause_code in TRANSIENT and not t.source.paused_reason and t.source.live_enabled
        and t.source.policy_status == 'reviewed']
    if not selected:
        raise ValueError('No eligible transient failures with future travel dates. Access blocks require a source review.')
    run = Run.objects.create(name=f'Recheck · {source_run.name}'[:140], plan=source_run.plan,
        retry_of=source_run, created_by=actor, browser_mode=source_run.browser_mode,
        concurrency=source_run.concurrency, auto_retry=source_run.auto_retry,
        max_attempts=source_run.max_attempts, retry_delay=source_run.retry_delay)
    Task.objects.bulk_create([Task(run=run, source=t.source, route=t.route,
        travel_date=t.travel_date, window=t.window) for t in selected])
    Audit.objects.create(actor=actor, action='run.recheck', target=str(run.id),
        detail={'original': str(source_run.id), 'tasks': [t.id for t in selected]})
    return run


def next_occurrence(schedule, after=None):
    after = after or timezone.now()
    if schedule.frequency == 'interval':
        return after + timedelta(minutes=integer(schedule.interval_minutes, 'Interval', 15, 525600))
    try:
        zone = ZoneInfo(schedule.timezone_name)
    except ZoneInfoNotFoundError:
        raise ValueError('Unknown schedule timezone.')
    local = after.astimezone(zone)
    days = schedule.weekdays or list(range(7))
    if not isinstance(days, list) or any(not isinstance(d, int) or isinstance(d, bool) or d not in range(7) for d in days):
        raise ValueError('Weekdays must be between Monday (0) and Sunday (6).')
    clock = schedule.local_time
    if isinstance(clock, str):
        clock = datetime.strptime(clock, '%H:%M').time()
    for offset in range(9):
        day = local.date() + timedelta(days=offset)
        candidate = datetime.combine(day, clock, tzinfo=zone)
        if candidate > local and day.weekday() in days:
            return candidate
    raise ValueError('The schedule has no valid future occurrence.')
