import hashlib
import json
import math
from decimal import Decimal, InvalidOperation
from statistics import median
from zoneinfo import ZoneInfo
from django.db import transaction
from django.utils import timezone
from django.utils.dateparse import parse_datetime
from desk.models import Quote


def money(value, *, optional=False):
    if value is None and optional:
        return None
    try:
        number = Decimal(str(value))
        if not number.is_finite() or number < 0:
            raise InvalidOperation()
        return number.quantize(Decimal('0.01'))
    except (ValueError, TypeError, InvalidOperation):
        raise ValueError('Invalid fare amount.')


def collected_time(value):
    if not value:
        raise ValueError('A collection timestamp is required; file modification time is not evidence.')
    result = parse_datetime(str(value))
    if result is None:
        raise ValueError('Invalid collection timestamp.')
    if timezone.is_naive(result):
        raise ValueError('Collection timestamp must include a timezone.')
    if result > timezone.now() + timezone.timedelta(minutes=5):
        raise ValueError('Collection timestamp is in the future.')
    return result


def normalize(task, fare, collected_at):
    query = fare.get('query') or fare
    for key, expected in [('origin', task.route.origin), ('destination', task.route.destination),
                          ('travelDate', task.travel_date.isoformat())]:
        if query.get(key) != expected:
            raise ValueError(f'Fare {key} differs from the assigned search.')
    price = fare.get('price') or {}
    total = money(price.get('displayedTotal', price.get('total', fare.get('amount'))))
    if total <= 0:
        raise ValueError('A fare must be positive.')
    currency = price.get('currency', fare.get('currency', ''))
    if currency != 'INR':
        raise ValueError('Only INR quotes can enter this basket.')
    components = price.get('charges') or price.get('taxComponents') or fare.get('charges') or []
    base = money(price.get('base'), optional=True)
    taxes = money(price.get('includedTaxesAndFees', price.get('taxesAndFees')), optional=True)
    if base is None and task.source_id == 'spicejet':
        base = sum((money(c['amount']) for c in components if c.get('type') == 0), Decimal('0')) or None
        if base is not None:
            taxes = total - base
    if base is not None and taxes is not None and abs(base + taxes - total) > Decimal('1'):
        raise ValueError('Base fare and included taxes do not reconcile to the displayed total.')
    udf_items = [money(c['amount']) for c in components if str(c.get('code', '')).upper() == 'UDF']
    convenience = price.get('additionalWfe')
    if convenience is None:
        items = [money(c['amount']) for c in components if str(c.get('code', '')).upper() in {'WFE', 'CONVENIENCE'}]
        convenience = sum(items) if items else None
    notes = []
    if base is None or taxes is None:
        notes.append('Breakdown not supplied; components remain unknown.')
    flight = str(fare.get('flight') or ' + '.join(fare.get('flights', [])))
    if not flight:
        raise ValueError('A flight identity is required.')
    cabin = str(fare.get('cabin') or 'economy').lower()
    actual_window = (task.travel_date - timezone.localdate(collected_at, ZoneInfo('Asia/Kolkata'))).days
    if actual_window < 0:
        raise ValueError('Observation was collected after the travel date.')
    identity = {'source': task.source_id, 'route': str(task.route), 'travel_date': str(task.travel_date),
        'collected_at': collected_at.isoformat(), 'flight': flight, 'cabin': cabin,
        'departure': fare.get('departureTime'), 'total': str(total)}
    fingerprint = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
    return {'fingerprint': fingerprint, 'source': task.source, 'route': task.route,
        'collected_at': collected_at, 'travel_date': task.travel_date, 'window': actual_window,
        'carrier': str(fare.get('operatingAirline') or flight.split()[0].rstrip('0123456789'))[:12],
        'flight': flight, 'departure': fare.get('departureTime', ''), 'arrival': fare.get('arrivalTime', ''),
        'cabin': cabin, 'currency': currency, 'base_fare': base, 'taxes_fees': taxes,
        'udf': sum(udf_items) if udf_items else None, 'convenience_fee': money(convenience, optional=True),
        'full_total': money(price.get('fullTotal'), optional=True), 'total': total,
        'components': components, 'quality_notes': notes, 'raw': fare}


@transaction.atomic
def ingest_verified(task, fares, at):
    if not task.evidence_verified:
        raise ValueError('Independent collector verification must pass before fare ingestion.')
    timestamp = collected_time(at)
    records = [normalize(task, f, timestamp) for f in fares]
    count = 0
    for record in records:
        _, added = Quote.objects.get_or_create(fingerprint=record.pop('fingerprint'), defaults={'task': task, **record})
        count += int(added)
    task.collected_at = timestamp
    task.save(update_fields=['collected_at'])
    return count


def clean_outliers(quotes):
    """Flag within comparable route/window/day/cabin groups; retain the raw quote."""
    groups = {}
    for q in quotes:
        groups.setdefault((q.route_id, q.window, timezone.localdate(q.collected_at), q.cabin), []).append(q)
    changed = []
    for group in groups.values():
        if len(group) < 5:
            continue
        values = [math.log(float(q.total)) for q in group]
        center = median(values)
        mad = median(abs(v - center) for v in values)
        if mad == 0:
            continue
        for quote, value in zip(group, values):
            if abs(value - center) / (1.4826 * mad) > 4.5:
                quote.quality = 'outlier'
                quote.quality_notes = list(dict.fromkeys(quote.quality_notes + ['Robust log-price deviation above 4.5 MAD; excluded from published index.']))
                changed.append(quote)
    if changed:
        Quote.objects.bulk_update(changed, ['quality', 'quality_notes'])
    return len(changed)
