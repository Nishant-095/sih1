import csv
import hashlib
import io
import json
from datetime import date, datetime
from functools import wraps
from pathlib import Path
from zoneinfo import ZoneInfo
from django.conf import settings
from django.contrib import messages
from django.conf import settings
from django.contrib.auth import get_user_model, login
from django.contrib.auth.decorators import login_required
from django.contrib.auth.forms import UserCreationForm
from django.core.exceptions import ValidationError
from django.db import IntegrityError, transaction
from django.db.models import Count, Avg, Min, Max, Q
from django.http import JsonResponse, HttpResponse, FileResponse, Http404
from django.shortcuts import render, redirect, get_object_or_404
from django.utils import timezone
from django.views.decorators.http import require_GET
from .models import Source, Route, Run, Task, Event, Quote, Schedule, Basket, Benchmark, Diagnostic, Audit, ApiKey, WorkerHeartbeat
from .services.catalog import bootstrap
from .services.recovery import resume_source_work, cooldown_seconds
from .services.planning import create_run, retry_run, validate_plan, next_occurrence, integer
from .services.analytics import index_series, analysis_data, backtest_report
from .services.importing import save_basket, import_benchmarks
from .services.policy import inspect_robots
from .services.evidence import has_screenshot, screenshot_bytes, screenshot_path
from .services.resources import collection_capacity
from .services.csv_export import safe_csv_cell


def api_access(write=False):
    def decorate(view):
        @wraps(view)
        def wrapped(request, *args, **kwargs):
            authorized = request.user.is_authenticated and (not write or request.user.is_staff)
            if not authorized and not write and request.method == 'GET':
                key = request.headers.get('Authorization', '').removeprefix('Bearer ')
                if key:
                    match = ApiKey.objects.filter(digest=hashlib.sha256(key.encode()).hexdigest(), active=True).first()
                    if match:
                        ApiKey.objects.filter(pk=match.pk).update(last_used_at=timezone.now()); authorized = True
            if not authorized:
                return JsonResponse({'error': 'Administrator sign-in required.' if write else 'Sign in or supply a read-only API key.'}, status=403 if request.user.is_authenticated else 401)
            try:
                return view(request, *args, **kwargs)
            except (ValueError, KeyError, TypeError, ValidationError, IntegrityError) as error:
                return JsonResponse({'error': str(error)}, status=400)
        return wrapped
    return decorate


def body(request):
    if request.content_type != 'application/json':
        raise ValueError('Send an application/json request.')
    def invalid_constant(value):
        raise ValueError('Non-finite JSON numbers are not accepted.')
    result = json.loads(request.body or '{}', parse_constant=invalid_constant)
    if not isinstance(result, dict):
        raise ValueError('Expected a JSON object.')
    return result


def setup(request):
    if get_user_model().objects.filter(is_superuser=True).exists():
        return redirect('login')
    if request.META.get('REMOTE_ADDR') not in {'127.0.0.1', '::1'}:
        return HttpResponse('First-time setup is available only from this computer.', status=403)
    form = UserCreationForm(request.POST or None)
    if request.method == 'POST' and form.is_valid():
        with transaction.atomic():
            # Another local setup request may have created the first owner
            # while this request was validating its form.
            if get_user_model().objects.filter(is_superuser=True).exists():
                return redirect('login')
            user = form.save(commit=False); user.is_staff = True; user.is_superuser = True; user.save()
            bootstrap(); login(request, user)
        return redirect('panel')
    return render(request, 'desk/setup.html', {'form': form})


def panel(request, section='overview', source_slug=None):
    if not get_user_model().objects.filter(is_superuser=True).exists():
        return redirect('setup')
    if not request.user.is_authenticated:
        return redirect('login')
    if section == 'sources':
        return redirect('/workspace/collectors/')
    valid = {'overview', 'collectors', 'runs', 'scheduler', 'quotes', 'quality', 'index', 'heatmap', 'elasticity', 'backtest', 'basket', 'api', 'diagnostics', 'audit'}
    if section not in valid:
        raise Http404()
    return render(request, 'desk/panel.html', {'section': section, 'selected_source': source_slug or '',
        'sources': Source.objects.filter(kind='airline'), 'is_admin': request.user.is_staff})


def source_json(source):
    return {'slug': source.slug, 'name': source.name, 'kind': source.kind, 'homepage': source.homepage,
        'enabled': source.enabled, 'live_enabled': source.live_enabled, 'modes': source.modes,
        'adapter': source.adapter, 'policy_status': source.policy_status, 'policy_note': source.policy_note,
        'robots_url': source.robots_url, 'terms_url': source.terms_url, 'reviewed_at': source.reviewed_at,
        'robots_checked_at': source.robots_checked_at,
        'robots_allowed': source.robots_report.get('allowed'),
        'paused_reason': source.paused_reason, 'min_interval': source.min_interval,
        'auto_recover': source.auto_recover, 'recovery_next_at': source.recovery_next_at,
        'recovery_failures': source.recovery_failures,
        'recovery_cooldown_seconds': cooldown_seconds(max(1,source.recovery_failures)),
        'recovery_probe_task_id': source.recovery_probe_task_id,
        'recovery_check_running': bool(source.recovery_probe_task_id and source.recovery_probe_task.status == 'running'),
        'last_started_at': source.last_started_at, 'last_finished_at': source.last_finished_at}


def run_json(run, detail=False):
    counts = dict(run.tasks.values('status').annotate(n=Count('id')).values_list('status', 'n'))
    result = {'id': str(run.pk), 'name': run.name, 'status': run.status, 'browser_mode': run.browser_mode,
        'schedule_id': run.schedule_id,
        'created_at': run.created_at, 'started_at': run.started_at, 'finished_at': run.finished_at,
        'auto_retry': run.auto_retry, 'max_attempts': run.max_attempts, 'counts': counts,
        'task_count': sum(counts.values()), 'verified_count': counts.get('ok', 0) + counts.get('empty', 0),
        'quote_count': Quote.objects.filter(task__run=run).count(), 'plan': run.plan,
        'stop_requested': run.stop_requested, 'retry_of': str(run.retry_of_id) if run.retry_of_id else None,
        'note': run.note}
    if detail:
        result['tasks'] = [task_json(t) for t in run.tasks.select_related('route', 'source').annotate(quote_count=Count('quotes'))]
        result['events'] = list(run.events.values('id', 'at', 'kind', 'stage', 'message', 'severity', 'task_id')[:80])
    return result


def task_json(task):
    return {'id': task.pk, 'source': task.source_id, 'source_name': task.source.name,
        'route': f'{task.route.origin}-{task.route.destination}', 'travel_date': task.travel_date,
        'window': task.window, 'status': task.status, 'stage': task.stage, 'worker': task.worker,
        'attempts': task.attempt_count, 'next_retry_at': task.next_retry_at,
        'cause_code': task.cause_code, 'cause_detail': task.cause_detail, 'evidence_verified': task.evidence_verified,
        'verification': task.verification, 'collected_at': task.collected_at,
        'quote_count': task.quote_count if hasattr(task, 'quote_count') else task.quotes.count(),
        'started_at': task.started_at, 'finished_at': task.finished_at}


@require_GET
@api_access()
def state(request):
    sources = []
    for source in Source.objects.all():
        item = source_json(source)
        item['quotes'] = source.quote_set.count()
        item['active_tasks'] = source.task_set.filter(status='running').count()
        item['last_task'] = source.task_set.order_by('-id').values('status', 'cause_code', 'finished_at').first()
        sources.append(item)
    quotes = Quote.objects.aggregate(count=Count('id'), average=Avg('total'), first=Min('collected_at'), last=Max('collected_at'))
    active = list(Run.objects.filter(status__in=['queued', 'running', 'retry_wait', 'stopping']).order_by('created_at'))
    workers = list(WorkerHeartbeat.objects.exclude(status='stopped').filter(last_seen__gte=timezone.now() - timezone.timedelta(seconds=15)).values('id', 'status', 'last_seen'))
    return JsonResponse({'sources': sources, 'routes': list(Route.objects.filter(enabled=True).values()),
        'stats': quotes, 'active_runs': [run_json(r, True) for r in active],
        'runs': [run_json(r) for r in Run.objects.all()[:20]], 'workers': workers,
        'scheduled': Schedule.objects.filter(enabled=True).count(),
        'capacity': collection_capacity(settings.PANEL_SOURCE_WORKERS),
        'quality': list(Quote.objects.values('quality').annotate(count=Count('id'))),
        'today': timezone.localdate(), 'now': timezone.now(),
        'collection_days': len({timezone.localdate(t) for t in Quote.objects.values_list('collected_at', flat=True)}),
        'notices': ['OTA integrations are deferred. The five airline collectors can be run directly.']})


@api_access()
def runs(request, run_id=None, action=None):
    if request.method != 'GET' and not request.user.is_staff:
        return JsonResponse({'error': 'Administrator sign-in required.'}, status=403)
    if request.method == 'POST' and not run_id:
        run = create_run(body(request), request.user)
        return JsonResponse(run_json(run, True), status=201)
    run = get_object_or_404(Run, pk=run_id) if run_id else None
    if request.method == 'GET':
        if run:
            return JsonResponse(run_json(run, True))
        page = integer(request.GET.get('page', 1), 'Page', 1, 1000000)
        qs = Run.objects.all()
        if request.GET.get('status'):
            qs = qs.filter(status=request.GET['status'])
        if request.GET.get('source'):
            qs = qs.filter(tasks__source_id=request.GET['source']).distinct()
        if request.GET.get('q'):
            qs = qs.filter(name__icontains=request.GET['q'])
        return JsonResponse({'runs': [run_json(r) for r in qs[(page-1)*20:page*20]], 'count': qs.count(), 'page': page, 'page_size': 20})
    if request.method != 'POST':
        return JsonResponse({'error': 'Method not allowed.'}, status=405)
    data = body(request)
    if action == 'stop':
        if run.status in {'queued', 'retry_wait'}:
            run.status = 'cancelled'; run.finished_at = timezone.now()
            run.tasks.filter(status__in=['queued', 'retry_wait']).update(status='cancelled', cause_code='USER_CANCELLED', finished_at=timezone.now())
        elif run.status in {'running', 'stopping'}:
            run.status = 'stopping'
        else:
            raise ValueError('This run is already finished.')
        run.stop_requested = True; run.save()
        Audit.objects.create(actor=request.user, action='run.stop', target=str(run.pk))
        return JsonResponse(run_json(run, True))
    if action == 'retry':
        retried = retry_run(run, request.user, data.get('task_id'))
        return JsonResponse(run_json(retried, True), status=201)
    return JsonResponse({'error': 'Unknown action.'}, status=404)


@require_GET
@api_access()
def read_run(request, run_id):
    return JsonResponse(run_json(get_object_or_404(Run, pk=run_id), True))


@require_GET
@api_access()
def events(request, run_id):
    after = integer(request.GET.get('after', 0), 'Event cursor', 0, 2**63 - 1)
    run = get_object_or_404(Run, pk=run_id)
    return JsonResponse({'events': list(run.events.filter(id__gt=after).order_by('id').values(
        'id', 'task_id', 'at', 'kind', 'stage', 'message', 'severity')[:200])})


def quote_query(request):
    qs = Quote.objects.select_related('route', 'source', 'task')
    for key in ['source', 'quality', 'cabin']:
        if request.GET.get(key):
            qs = qs.filter(**{key if key != 'source' else 'source_id': request.GET[key]})
    if request.GET.get('route'):
        parts = request.GET['route'].split('-')
        if len(parts) != 2:
            raise ValueError('Use an airport pair such as DEL-BOM.')
        qs = qs.filter(route__origin=parts[0], route__destination=parts[1])
    for key, lookup in [('start', 'gte'), ('end', 'lte')]:
        if request.GET.get(key):
            qs = qs.filter(**{f'collected_at__date__{lookup}': date.fromisoformat(request.GET[key])})
    if request.GET.get('window'):
        qs = qs.filter(window=integer(request.GET['window'], 'Window', 0, 330))
    return qs


@require_GET
@api_access()
def quotes(request):
    qs = quote_query(request)
    page = integer(request.GET.get('page', 1), 'Page', 1, 1000000)
    rows = [{'id': q.pk, 'source': q.source.name, 'source_slug': q.source_id, 'route': f'{q.route.origin}-{q.route.destination}',
        'flight': q.flight, 'carrier': q.carrier, 'travel_date': q.travel_date, 'collected_at': q.collected_at,
        'window': q.window, 'departure': q.departure, 'arrival': q.arrival, 'cabin': q.cabin,
        'base': q.base_fare, 'taxes': q.taxes_fees, 'udf': q.udf, 'convenience': q.convenience_fee,
        'total': q.total, 'full_total': q.full_total, 'quality': q.quality, 'notes': q.quality_notes,
        'components': q.components, 'task_id': q.task_id, 'verified': q.task.evidence_verified} for q in qs[(page-1)*50:page*50]]
    return JsonResponse({'count': qs.count(), 'page': page, 'page_size': 50, 'quotes': rows})


@require_GET
@api_access()
def export_quotes(request):
    output = io.StringIO(); writer = csv.writer(output)
    writer.writerow(['quote_id', 'fingerprint', 'run_id', 'task_id', 'source', 'source_slug', 'origin', 'destination',
        'carrier', 'flight', 'cabin', 'collected_at', 'collection_day_ist', 'travel_date', 'advance_days',
        'departure', 'arrival', 'currency', 'base_fare', 'taxes_fees', 'udf', 'convenience_fee',
        'displayed_total', 'full_total', 'quality', 'verified', 'quality_notes_json', 'components_json'])
    for q in quote_query(request).iterator():
        writer.writerow([safe_csv_cell(value) for value in [q.pk, q.fingerprint, q.task.run_id, q.task_id, q.source.name, q.source_id,
            q.route.origin, q.route.destination, q.carrier, q.flight, q.cabin, q.collected_at.isoformat(),
            timezone.localdate(q.collected_at), q.travel_date, q.window, q.departure, q.arrival,
            q.currency, q.base_fare, q.taxes_fees, q.udf, q.convenience_fee, q.total,
            q.full_total, q.quality, q.task.evidence_verified, json.dumps(q.quality_notes), json.dumps(q.components)]])
    response = HttpResponse(output.getvalue(), content_type='text/csv')
    response['Content-Disposition'] = 'attachment; filename="apix-observations.csv"'
    return response


@require_GET
@api_access()
def analytics(request, kind):
    if kind == 'index':
        frequency = request.GET.get('frequency', 'daily')
        if frequency not in ['daily', 'weekly', 'monthly']:
            raise ValueError('Frequency must be daily, weekly or monthly.')
        return JsonResponse(index_series(start=date.fromisoformat(request.GET['start']) if request.GET.get('start') else None,
            end=date.fromisoformat(request.GET['end']) if request.GET.get('end') else None, frequency=frequency))
    if kind == 'backtest':
        return JsonResponse(backtest_report(start=date.fromisoformat(request.GET['start']) if request.GET.get('start') else None,
            end=date.fromisoformat(request.GET['end']) if request.GET.get('end') else None))
    return JsonResponse(analysis_data())


@api_access(write=True)
def schedules(request, schedule_id=None):
    if request.method == 'GET':
        return JsonResponse({'schedules': list(Schedule.objects.order_by('next_run_at').values())})
    if request.method == 'DELETE' and schedule_id:
        with transaction.atomic():
            schedule = Schedule.objects.select_for_update().filter(pk=schedule_id).first()
            if not schedule:
                return JsonResponse({'error': 'Schedule not found.'}, status=404)
            Audit.objects.create(actor=request.user, action='schedule.deleted', target=str(schedule.pk),
                detail={'name': schedule.name, 'browser_mode': schedule.browser_mode,
                    'preserved_runs': [str(pk) for pk in schedule.run_set.values_list('pk', flat=True)]})
            schedule.delete()  # Run.schedule is SET_NULL; saved tasks and fares survive.
        return JsonResponse({'id': schedule_id, 'deleted': True})
    if request.method != 'POST':
        return JsonResponse({'error': 'Method not allowed.'}, status=405)
    data = body(request)
    if schedule_id:
        schedule = get_object_or_404(Schedule, pk=schedule_id)
        schedule.enabled = data.get('enabled') is True; schedule.save(update_fields=['enabled'])
    else:
        plan = validate_plan(data)
        frequency = data.get('frequency', 'daily')
        if frequency not in ['daily', 'interval']:
            raise ValueError('Unsupported frequency.')
        if frequency == 'daily' and not data.get('weekdays', list(range(7))):
            raise ValueError('Choose at least one weekday.')
        schedule = Schedule(name=str(data.get('name', 'Daily collection'))[:120], created_by=request.user,
            frequency=frequency, local_time=data.get('local_time', '08:00'), timezone_name=data.get('timezone_name', 'Asia/Kolkata'),
            interval_minutes=integer(data.get('interval_minutes', 1440), 'Interval', 15, 525600),
            weekdays=data.get('weekdays', list(range(7))), **plan)
        schedule.next_run_at = next_occurrence(schedule); schedule.save()
    Audit.objects.create(actor=request.user, action='schedule.updated', target=str(schedule.pk))
    return JsonResponse({'id': schedule.pk, 'enabled': schedule.enabled, 'next_run_at': schedule.next_run_at}, status=201)


@api_access(write=True)
def source_update(request, slug):
    if request.method != 'POST':
        return JsonResponse({'error': 'Method not allowed.'}, status=405)
    source = get_object_or_404(Source, pk=slug, kind='airline')
    data = body(request)
    if data.get('resume') is True:
        source.paused_reason = ''; source.paused_at = None
        source.recovery_next_at = None; source.recovery_probe_task = None; source.recovery_failures = 0
    if 'auto_recover' in data:
        if not isinstance(data['auto_recover'], bool):
            raise ValueError('Automatic block recovery must be true or false.')
        source.auto_recover = data['auto_recover']
    if 'live_enabled' in data:
        if not isinstance(data['live_enabled'], bool):
            raise ValueError('Collector availability must be true or false.')
        if data['live_enabled'] and not source.adapter:
            raise ValueError('A configured live adapter is required.')
        source.live_enabled = data['live_enabled']
    if 'min_interval' in data:
        source.min_interval = max(integer(data['min_interval'], 'Launch interval', 10, 86400), source.robots_report.get('crawl_delay') or 10)
    source.full_clean(); source.save()
    if data.get('resume') is True and source.live_enabled:
        resume_source_work(source)
    Audit.objects.create(actor=request.user, action='collector.updated', target=source.pk,
        detail={'live_enabled': source.live_enabled, 'paused_reason': source.paused_reason,
            'min_interval': source.min_interval, 'auto_recover': source.auto_recover})
    return JsonResponse(source_json(source))


@api_access(write=True)
def source_policy(request, slug):
    if request.method != 'POST':
        return JsonResponse({'error': 'Method not allowed.'}, status=405)
    source = get_object_or_404(Source, pk=slug)
    report = inspect_robots(source)
    Source.objects.filter(pk=slug).update(robots_report=report, robots_checked_at=timezone.now())
    Audit.objects.create(actor=request.user, action='source.robots_inspected', target=source.pk,
        detail={k: v for k, v in report.items() if k != 'rules'})
    return JsonResponse(report)


@api_access(write=True)
def basket(request):
    if request.method == 'POST':
        return JsonResponse({'id': save_basket(body(request), request.user).pk}, status=201)
    current = Basket.objects.filter(active=True).order_by('-id').first()
    data = {f.name: getattr(current, f.name) for f in current._meta.fields} if current else None
    if data:
        data['weights'] = list(current.weights.select_related('route').values('route_id', 'route__origin', 'route__destination', 'weight'))
    return JsonResponse({'basket': data})


@api_access(write=True)
def diagnostics(request):
    if request.method == 'POST':
        data = body(request)
        source = get_object_or_404(Source, pk=data['source'], kind='airline')
        if Diagnostic.objects.filter(source=source, status__in=['queued', 'running']).exists():
            raise ValueError('A test run for this source is already queued or active.')
        check = Diagnostic.objects.create(source=source, created_by=request.user)
        Audit.objects.create(actor=request.user, action='tests.queued', target=str(check.pk), detail={'source': source.pk})
        return JsonResponse({'id': check.pk, 'status': check.status}, status=201)
    return JsonResponse({'checks': list(Diagnostic.objects.order_by('-id').values()[:50])})


@api_access(write=True)
def upload_benchmark(request):
    if request.method != 'POST' or 'file' not in request.FILES:
        raise ValueError('Upload an official monthly benchmark CSV as file.')
    file = request.FILES['file']
    if file.size > 10 * 1024 * 1024:
        raise ValueError('File is too large.')
    return JsonResponse({'imported': import_benchmarks(file.read(), request.user)})


@require_GET
@api_access()
def evidence(request, task_id):
    task = get_object_or_404(Task.objects.select_related('source', 'route'), pk=task_id)
    return JsonResponse({'task_id': task.pk, 'verified': task.evidence_verified,
        'verification': task.verification, 'attempts': list(task.attempts.values(
            'number', 'status', 'cause_code', 'cause_detail', 'started_at', 'finished_at', 'verification')),
        'external_task_id': task.external_id,
        'screenshot_url': f'/api/v1/tasks/{task.pk}/screenshot/' if request.user.is_staff and has_screenshot(task) else None,
        'events': list(task.event_set.order_by('id').values('at', 'stage', 'message', 'severity'))})


@require_GET
@api_access(write=True)
def screenshot(request, task_id):
    task = get_object_or_404(Task.objects.select_related('source', 'route'), pk=task_id)
    path = screenshot_path(task)
    if path:
        response = FileResponse(path.open('rb'), content_type='image/png')
    else:
        payload = screenshot_bytes(task)
        if not payload:
            raise Http404('A saved screenshot is not available.')
        response = HttpResponse(payload, content_type='image/png')
    response['Cache-Control'] = 'no-store, private'
    response['X-Content-Type-Options'] = 'nosniff'
    return response


@require_GET
@api_access(write=True)
def audit(request):
    return JsonResponse({'events': list(Audit.objects.select_related('actor').values('at', 'actor__username', 'action', 'target', 'detail')[:200])})


@require_GET
def health(request):
    return JsonResponse({'status': 'ok', 'service': 'apix-controlroom'})
