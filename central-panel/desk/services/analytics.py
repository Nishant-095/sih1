import math
from collections import defaultdict
from datetime import date, timedelta
from statistics import mean
from zoneinfo import ZoneInfo
from django.db.models import Count, Min, Max
from django.utils import timezone
from desk.models import Basket, Quote, Benchmark


def geometric(values):
    values = list(values)
    return math.exp(sum(math.log(float(x)) for x in values) / len(values)) if values else None


def comparable_quotes(queryset=None):
    qs = queryset if queryset is not None else Quote.objects.all()
    return qs.filter(quality='accepted', cabin__in=['economy', 'Economy', 'ECONOMY'],
        task__evidence_verified=True).select_related('route', 'source')


def index_series(basket=None, start=None, end=None, frequency='daily'):
    basket = basket or Basket.objects.filter(active=True).order_by('-effective_from', '-id').first()
    if not basket:
        return {'status': 'unconfigured', 'points': [], 'reason': 'Configure a route basket.'}
    meta = {'basket': basket.name, 'provenance': basket.provenance, 'source_url': basket.source_url,
        'method': 'Matched source/route/window geometric relatives; fixed route weights, equal window weights; available-weight renormalization with coverage gate.',
        'base_start': basket.base_start, 'base_end': basket.base_end, 'frequency': frequency,
        'coverage_threshold': basket.min_coverage}
    if not basket.base_start or not basket.base_end:
        return {**meta, 'status': 'unconfigured', 'points': [], 'reason': 'Choose an explicit base period in Basket settings.'}
    weights = {w.route_id: float(w.weight) for w in basket.weights.all() if w.weight > 0}
    windows = basket.windows
    if not weights or not windows:
        return {**meta, 'status': 'unconfigured', 'points': [], 'reason': 'Positive route weights and booking windows are required.'}
    base = defaultdict(list)
    current = defaultdict(lambda: defaultdict(list))
    day_set = set()
    for q in comparable_quotes().filter(route_id__in=weights, window__in=windows).iterator():
        day = timezone.localdate(q.collected_at, ZoneInfo('Asia/Kolkata'))
        cell = (q.route_id, q.window, q.source_id)
        if basket.base_start <= day <= basket.base_end:
            base[cell].append(float(q.total))
        if (start is None or day >= start) and (end is None or day <= end):
            current[day][cell].append(float(q.total)); day_set.add(day)
    base_prices = {key: geometric(values) for key, values in base.items()}
    points = []
    total_weight = sum(weights.values())
    first = start or min(day_set, default=timezone.localdate())
    last = end or max(day_set, default=first)
    if (last - first).days > 3660:
        raise ValueError('Index requests are limited to ten years.')
    for offset in range((last - first).days + 1):
        day = first + timedelta(days=offset)
        route_window = defaultdict(list)
        matched_count = 0
        for cell, values in current[day].items():
            if cell in base_prices:
                route_window[cell[:2]].append(geometric(values) / base_prices[cell])
                matched_count += len(values)
        observed_weight = 0.0
        numerator = 0.0
        cells = []
        for (route_id, window), relatives in route_window.items():
            weight = weights[route_id] / len(windows)
            relative = geometric(relatives)
            observed_weight += weight
            numerator += weight * relative
            cells.append({'route_id': route_id, 'window': window, 'relative': round(relative * 100, 3)})
        coverage = observed_weight / total_weight
        published = coverage >= basket.min_coverage and observed_weight > 0
        points.append({'date': day.isoformat(), 'value': round(numerator / observed_weight * 100, 3) if published else None,
            'coverage': round(coverage, 4), 'quotes': matched_count, 'cells': cells,
            'status': 'published' if published else 'insufficient_coverage'})
    if frequency in ['weekly', 'monthly']:
        grouped = defaultdict(list)
        for point in points:
            day = date.fromisoformat(point['date'])
            key = day.replace(day=1) if frequency == 'monthly' else day - timedelta(days=day.weekday())
            grouped[key].append(point)
        points = [{'date': str(day), 'value': round(mean(p['value'] for p in group if p['value'] is not None), 3)
            if any(p['value'] is not None for p in group) else None,
            'coverage': round(mean(p['coverage'] for p in group), 4),
            'published_days': sum(p['value'] is not None for p in group), 'observed_days': len(group),
            'status': 'published' if any(p['value'] is not None for p in group) else 'insufficient_coverage'}
            for day, group in sorted(grouped.items())]
    return {**meta, 'status': 'ready' if any(p['value'] is not None for p in points) else 'insufficient_coverage', 'points': points}


def analysis_data():
    matrix = defaultdict(list)
    for q in comparable_quotes().iterator():
        matrix[(str(q.route), q.window)].append(float(q.total))
    heatmap = [{'route': route, 'window': window, 'fare': round(geometric(values), 2), 'quotes': len(values)}
        for (route, window), values in sorted(matrix.items())]
    windows = sorted({w for _, w in matrix})
    curve = [{'window': w, 'fare': round(geometric(v for (r, win), values in matrix.items() if win == w for v in values), 2)} for w in windows]
    elasticities = []
    for route in sorted({r for r, _ in matrix}):
        pairs = [(math.log(w), math.log(geometric(v))) for (r, w), v in matrix.items() if r == route and w > 0]
        if len(pairs) > 1:
            mx, my = mean(x for x, y in pairs), mean(y for x, y in pairs)
            denom = sum((x - mx) ** 2 for x, y in pairs)
            elasticities.append({'route': route, 'elasticity': round(sum((x - mx) * (y - my) for x, y in pairs) / denom, 4) if denom else None,
                'windows': len(pairs), 'note': 'Descriptive log-price/log-lead-time slope; pooled observed dates, not a causal estimate.'})
    return {'heatmap': heatmap, 'lead_time': curve, 'elasticities': elasticities,
        'note': 'Historical observed fares; not live offers. Economy quotes only; outliers excluded.'}


def backtest_report(start=None, end=None):
    qs = comparable_quotes()
    bounds = qs.aggregate(first=Min('collected_at'), last=Max('collected_at'))
    end = end or timezone.localdate()
    start = start or end - timedelta(days=29)
    if end < start or (end - start).days > 3660:
        raise ValueError('Choose an ordered backtest period of at most ten years.')
    by_day = defaultdict(list)
    route_month = defaultdict(list)
    for q in qs.iterator():
        day = timezone.localdate(q.collected_at)
        if start <= day <= end:
            by_day[day].append(q)
            route_month[(day.replace(day=1), q.route_id)].append(float(q.total))
    days = (end - start).days + 1
    missing = [str(start + timedelta(days=i)) for i in range(days) if not by_day[start + timedelta(days=i)]]
    comparisons = []
    for ref in Benchmark.objects.select_related('route').filter(month__range=[start.replace(day=1), end]):
        values = route_month.get((ref.month, ref.route_id), []) if ref.route_id else [v for (month, route), vals in route_month.items() if month == ref.month for v in vals]
        if values:
            observed = mean(values)
            error = (observed / float(ref.average_fare) - 1) * 100
            comparisons.append({'month': str(ref.month), 'route': str(ref.route) if ref.route else 'Domestic aggregate',
                'observed': round(observed, 2), 'reference': float(ref.average_fare), 'error_percent': round(error, 3),
                'source_url': ref.source_url, 'publisher': ref.publisher, 'methodology': ref.methodology,
                'comparability': 'Descriptive comparison. Booking-window/cabin/source differences must be reviewed.'})
    complete = days >= 30 and not missing and bool(comparisons)
    return {'status': 'complete' if complete else 'insufficient_evidence', 'start': str(start), 'end': str(end),
        'required_days': 30, 'observed_days': len([d for d, rows in by_day.items() if rows]),
        'first_collected_at': bounds['first'], 'last_collected_at': bounds['last'],
        'daily_coverage': [{'date': str(day), 'quotes': len(rows),
            'sources': sorted({q.source_id for q in rows}), 'routes': len({q.route_id for q in rows})}
            for day, rows in sorted(by_day.items()) if rows],
        'missing_days': missing, 'comparisons': comparisons,
        'mape': round(mean(abs(c['error_percent']) for c in comparisons), 3) if comparisons else None,
        'reason': '' if complete else '30 observed collection days and a matching official monthly fare reference are required. Missing days are never synthesized.'}
