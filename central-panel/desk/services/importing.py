import csv
import hashlib
import io
import json
import subprocess
import uuid
from datetime import date
from decimal import Decimal
from pathlib import Path
from urllib.parse import urlparse
from django.conf import settings
from django.db import transaction
from django.utils import timezone
from desk.models import Run, Task, Source, Route, Benchmark, Basket, BasketWeight, Audit, Quote
from .normalization import collected_time, ingest_verified, money, clean_outliers
from .planning import integer
from .evidence import runtime_evidence
from .evidence_archive import compress_task_evidence_paths


def historical_directories(source):
    root = settings.REPO_ROOT / source.adapter
    if source.slug == 'indigo':
        return sorted({
            p.parent for folder in ['runs', 'web-runs', 'evidence']
            for pattern in ('**/manifest.json', '**/manifest.json.zst')
            for p in (root / folder).glob(pattern)
        })
    return sorted({
        p.parent for folder in ['runs', 'web-runs']
        for pattern in ('**/result.json', '**/result.json.zst')
        for p in (root / folder).glob(pattern)
    })


def import_saved(source, limit=None):
    dirs = historical_directories(source)
    if limit:
        dirs = dirs[:limit]
    if not dirs:
        return {'files': 0, 'records': 0, 'verified': 0, 'quotes': 0, 'rejected': 0}
    config = {'action': 'verify', 'source': source.slug, 'directories': list(map(str, dirs))}
    process = subprocess.Popen([settings.NODE_BINARY, str(settings.BASE_DIR / 'bridge/collector.mjs')],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        output, errors = process.communicate(json.dumps(config) + '\n', timeout=max(120, len(dirs) * 3))
    except subprocess.TimeoutExpired:
        process.kill(); process.communicate()
        raise ValueError('Historical evidence verification timed out. Original evidence was preserved.')
    if process.returncode:
        raise ValueError(errors[-2000:])
    records = []
    for line in output.split('\n'):
        if not line.strip():
            continue
        try:
            payload = json.loads(line)
            if payload.get('type') != 'verified':
                raise ValueError('Unexpected verification record.')
            records.append(payload)
        except (ValueError, AttributeError) as error:
            raise ValueError('The verifier returned an incomplete or invalid record; import was not started.') from error
    summary = {'files': len(dirs), 'records': len(records), 'verified': 0, 'quotes': 0, 'rejected': 0}
    for payload in records:
        result = payload.get('result') or {}
        query = result.get('query') or {}
        if not all(query.get(k) for k in ['origin', 'destination', 'travelDate']):
            summary['rejected'] += 1; continue
        task = None
        try:
            travel = date.fromisoformat(query['travelDate'])
            at = collected_time(result.get('collectedAt') or result.get('finishedAt') or result.get('startedAt'))
            key = uuid.uuid5(uuid.NAMESPACE_URL, f'apix:{source.slug}:{payload["directory"]}')
            run, _ = Run.objects.get_or_create(pk=key, defaults={
                'name': f'Historical evidence · {source.name}', 'status': 'importing', 'auto_retry': False,
                'created_at': at, 'browser_mode': 'unknown', 'plan': {'kind': 'historical', 'source': source.slug}})
            route, _ = Route.objects.get_or_create(origin=query['origin'], destination=query['destination'])
            task, _ = Task.objects.get_or_create(run=run, source=source, route=route, travel_date=travel,
                defaults={'window': max(0, (travel - timezone.localdate(at)).days)})
            report = payload.get('report') or {}
            task.status = result.get('status', 'failed') if report.get('ok') else 'failed'
            task.evidence_verified = report.get('ok') is True
            task.verification = report
            task.evidence_path = payload['directory']
            task.verification['runtime'] = runtime_evidence(source, task.evidence_path, result)
            runtime = task.verification['runtime']
            run.browser_mode = 'headless' if runtime['observed_headless_argument'] else runtime['recorded_mode'] or 'unknown'
            task.cause_code = (result.get('cause') or {}).get('code', '') if report.get('ok') else 'HISTORICAL_EVIDENCE_REJECTED'
            task.cause_detail = '; '.join(report.get('errors') or [])[:2500]
            task.collected_at = at; task.finished_at = at; task.save()
            if task.evidence_verified and task.status == 'ok':
                summary['quotes'] += ingest_verified(task, result.get('fares', []), at)
                summary['verified'] += 1
            elif task.evidence_verified and task.status == 'empty':
                summary['verified'] += 1
            else:
                summary['rejected'] += 1
            run.status = 'complete' if task.evidence_verified else 'partial'
            run.finished_at = at; run.save(update_fields=['status', 'finished_at', 'browser_mode'])
        except (ValueError, KeyError, TypeError) as error:
            summary['rejected'] += 1
            if task is not None:
                task.status = 'failed'; task.evidence_verified = False
                task.cause_code = 'NORMALIZATION_FAILED'; task.cause_detail = str(error); task.save()
    clean_outliers(Quote.objects.filter(source=source))
    existing_dirs = [d for d in dirs if Path(d).is_dir()]
    if existing_dirs:
        compress_task_evidence_paths(existing_dirs, include_parent_meta=True, level=9)
    return summary


def read_csv(contents):
    text = contents.decode('utf-8-sig') if isinstance(contents, bytes) else contents
    rows = list(csv.DictReader(io.StringIO(text)))
    if not rows or len(rows) > 50000:
        raise ValueError('Upload a CSV with 1–50,000 rows.')
    return rows


@transaction.atomic
def import_benchmarks(contents, actor=None):
    rows = read_csv(contents)
    count = 0
    for row in rows:
        url = row.get('source_url', '')
        host = (urlparse(url).hostname or '').lower()
        if not url.startswith('https://') or not (host.endswith('.gov.in') or host in {'sansad.in', 'public-prd-dgca.s3.ap-south-1.amazonaws.com'}):
            raise ValueError('Official benchmark URLs must point to a government publisher or the DGCA public document store.')
        month = date.fromisoformat(row['month'])
        if month.day != 1 or not row.get('methodology') or not row.get('publisher'):
            raise ValueError('Use a month-start date and include the publisher and comparability methodology.')
        route = None
        if row.get('origin') and row.get('destination'):
            route = Route.objects.get(origin=row['origin'], destination=row['destination'])
        value = money(row['average_fare'])
        if value <= 0:
            raise ValueError('A benchmark fare must be positive.')
        _, added = Benchmark.objects.update_or_create(month=month, route=route, source_url=url,
            defaults={'average_fare': value, 'publisher': row['publisher'], 'methodology': row['methodology']})
        count += int(added)
    Audit.objects.create(actor=actor, action='benchmark.import', detail={'rows': len(rows), 'added': count,
        'sha256': hashlib.sha256(contents if isinstance(contents, bytes) else contents.encode()).hexdigest()})
    return count


@transaction.atomic
def save_basket(data, actor=None):
    name = str(data.get('name', '')).strip()
    provenance = str(data.get('provenance', '')).strip()
    if not name or not provenance:
        raise ValueError('Basket name and weight provenance are required.')
    start = date.fromisoformat(data['base_start']) if data.get('base_start') else None
    end = date.fromisoformat(data['base_end']) if data.get('base_end') else None
    if bool(start) != bool(end) or start and (end < start or end > timezone.localdate()):
        raise ValueError('Choose a complete, non-future base period.')
    windows = sorted(set(integer(w, 'Booking window', 1, 330) for w in data.get('windows', [1, 7, 15, 30, 45])))
    if not windows or any(w < 1 or w > 330 for w in windows):
        raise ValueError('Invalid booking windows.')
    coverage = float(data.get('min_coverage', 0.7))
    if not 0 < coverage <= 1:
        raise ValueError('Minimum coverage must be above 0 and at most 1.')
    entries = data.get('weights') or []
    if not entries:
        raise ValueError('Add at least one positive route weight.')
    basket = Basket.objects.create(name=name[:120], provenance=provenance, source_url=data.get('source_url', ''),
        base_start=start, base_end=end, windows=windows, min_coverage=coverage)
    Basket.objects.exclude(pk=basket.pk).update(active=False)
    for entry in entries:
        value = Decimal(str(entry['weight']))
        if not value.is_finite() or value <= 0 or value > Decimal('999999.99999999'):
            raise ValueError('Route weights must be positive finite numbers below 1,000,000.')
        route_id = integer(entry['route_id'], 'Route identifier', 1, 2**63-1)
        if not Route.objects.filter(pk=route_id).exists():
            raise ValueError('A selected route does not exist.')
        BasketWeight.objects.create(basket=basket, route_id=route_id, weight=value)
    Audit.objects.create(actor=actor, action='basket.version_created', target=str(basket.pk), detail={'provenance': provenance})
    return basket
