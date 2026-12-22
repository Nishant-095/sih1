"""Evidence-backed repair of generic Indigo starting-fare cabin labels."""
import json
import subprocess
from contextlib import ExitStack
from itertools import islice
from pathlib import Path

from django.conf import settings
from django.db import IntegrityError, transaction

from desk.models import Quote
from .evidence import runtime_evidence
from .evidence_archive import unpacked_evidence_dir
from .normalization import normalize


GENERIC_CABIN = 'displayed starting fare'


def classify_quotes(quotes):
    """Ask the Indigo evidence classifier to resolve a batch of saved quotes."""
    records = []
    checked_paths = set()
    for quote in quotes:
        task = quote.task
        if (quote.source_id != 'indigo' or task.source_id != 'indigo'
                or not task.evidence_verified or not task.evidence_path):
            raise ValueError(f'Quote {quote.pk} lacks verified Indigo task evidence.')
        # This checks that the evidence path resolves inside the configured adapter
        # or state directory before passing it to the independent Node verifier.
        if task.evidence_path not in checked_paths:
            runtime_evidence(task.source, task.evidence_path)
            checked_paths.add(task.evidence_path)
        records.append({'id': quote.pk, 'directory': task.evidence_path, 'fare': quote.raw})
    if not records:
        return []
    script = settings.REPO_ROOT / 'indigo-collector' / 'scripts' / 'classify-cabins.mjs'
    with ExitStack() as stack:
        for item in records:
            unpacked = stack.enter_context(unpacked_evidence_dir(Path(item['directory'])))
            item['directory'] = str(unpacked)
        process = subprocess.Popen([settings.NODE_BINARY, str(script)], stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            output, errors = process.communicate(json.dumps(records), timeout=min(600, max(120, len(records) * 3)))
        except subprocess.TimeoutExpired as error:
            process.kill()
            process.communicate()
            raise ValueError('Indigo cabin evidence classification timed out.') from error
    if process.returncode:
        raise ValueError(f'Indigo cabin evidence classifier failed: {errors[-2000:]}')
    try:
        results = json.loads(output)
    except (TypeError, ValueError) as error:
        raise ValueError('Indigo cabin classifier returned invalid JSON.') from error
    expected = {quote.pk for quote in quotes}
    if (not isinstance(results, list) or len(results) != len(expected)
            or any(not isinstance(item, dict) for item in results)
            or {item.get('id') for item in results} != expected):
        raise ValueError('Indigo cabin classifier returned missing or duplicate quote IDs.')
    return results


def _identity(record):
    """Fields that a cabin classification is never allowed to change."""
    return tuple(record.get(key) for key in (
        'source', 'route', 'collected_at', 'travel_date', 'window', 'carrier',
        'flight', 'departure', 'arrival', 'currency', 'base_fare', 'taxes_fees',
        'udf', 'convenience_fee', 'full_total', 'total', 'components'))


def _saved_identity(quote):
    return tuple(getattr(quote, key) for key in (
        'source', 'route', 'collected_at', 'travel_date', 'window', 'carrier',
        'flight', 'departure', 'arrival', 'currency', 'base_fare', 'taxes_fees',
        'udf', 'convenience_fee', 'full_total', 'total', 'components'))


def repair_indigo_cabins(*, apply=False, limit=None):
    """Classify generic Indigo quote cabins. Default behavior is read-only."""
    query = Quote.objects.filter(source_id='indigo', cabin__iexact=GENERIC_CABIN,
        task__source_id='indigo', task__evidence_verified=True).select_related(
            'task__source', 'task__route', 'task__run', 'source', 'route').order_by('pk')
    if limit is not None:
        if limit <= 0:
            raise ValueError('Limit must be a positive integer.')
        query = query[:limit]
    quotes = list(query)
    response = classify_quotes(quotes)
    by_id = {item['id']: item for item in response}
    report = {'examined': len(quotes), 'classified': 0, 'skipped': 0,
        'updated': 0, 'candidates': []}
    plans = []
    for quote in quotes:
        item = by_id[quote.pk]
        if item.get('error'):
            report['skipped'] += 1
            report['candidates'].append({'id': quote.pk, 'status': 'skipped', 'reason': str(item['error'])[:300]})
            continue
        cabin, fare = item.get('cabin'), item.get('fare')
        if cabin not in {'Economy', 'Business'} or not isinstance(fare, dict):
            report['skipped'] += 1
            report['candidates'].append({'id': quote.pk, 'status': 'skipped', 'reason': 'Invalid classifier result.'})
            continue
        if str(fare.get('cabin', '')).casefold() != cabin.casefold():
            report['skipped'] += 1
            report['candidates'].append({'id': quote.pk, 'status': 'skipped', 'reason': 'Classifier cabin disagrees with enriched fare.'})
            continue
        try:
            record = normalize(quote.task, fare, quote.collected_at)
        except (ValueError, TypeError, KeyError) as error:
            report['skipped'] += 1
            report['candidates'].append({'id': quote.pk, 'status': 'skipped', 'reason': str(error)[:300]})
            continue
        if _identity(record) != _saved_identity(quote):
            report['skipped'] += 1
            report['candidates'].append({'id': quote.pk, 'status': 'skipped', 'reason': 'Enriched fare changes saved price or flight identity.'})
            continue
        report['classified'] += 1
        report['candidates'].append({'id': quote.pk, 'status': 'would_update' if not apply else 'updated',
            'cabin': cabin, 'old_fingerprint': quote.fingerprint,
            'new_fingerprint': record['fingerprint']})
        plans.append((quote, record, cabin, _saved_identity(quote)))

    # Check collisions in one query, then account for two generic fares that
    # independently resolve to the same target fingerprint.
    new_fingerprints = {record['fingerprint'] for _, record, _, _ in plans}
    existing = dict(Quote.objects.filter(fingerprint__in=new_fingerprints).values_list('fingerprint', 'pk'))
    plan_owners = {}
    for quote, record, _, _ in plans:
        plan_owners.setdefault(record['fingerprint'], []).append(quote.pk)
    collisions = {fingerprint for fingerprint, owners in plan_owners.items() if len(owners) > 1}
    collisions.update(fingerprint for fingerprint, owner in existing.items()
        if owner not in plan_owners[fingerprint])
    if collisions:
        kept = []
        for quote, record, cabin, identity in plans:
            if record['fingerprint'] in collisions:
                report['classified'] -= 1
                report['skipped'] += 1
                for row in report['candidates']:
                    if row.get('id') == quote.pk:
                        row.update(status='skipped', reason='New fingerprint already belongs to another quote.')
                        break
            else:
                kept.append((quote, record, cabin, identity))
        plans = kept

    if apply:
        iterator = iter(plans)
        while chunk := list(islice(iterator, 250)):
          fingerprints = {record['fingerprint'] for _, record, _, _ in chunk}
          current_owners = dict(Quote.objects.filter(fingerprint__in=fingerprints).values_list('fingerprint', 'pk'))
          with transaction.atomic():
            for original, record, cabin, original_identity in chunk:
                quote = Quote.objects.select_for_update().get(pk=original.pk)
                if (quote.cabin.casefold() != GENERIC_CABIN
                        or quote.fingerprint != original.fingerprint or quote.raw != original.raw
                        or _saved_identity(quote) != original_identity):
                    report['skipped'] += 1
                    report['classified'] -= 1
                    report['candidates'] = [
                        ({**row, 'status': 'skipped', 'reason': 'Quote changed after classification.'}
                         if row.get('id') == quote.pk else row) for row in report['candidates']]
                    continue
                if current_owners.get(record['fingerprint']) not in (None, quote.pk):
                    report['skipped'] += 1
                    report['classified'] -= 1
                    report['candidates'] = [
                        ({**row, 'status': 'skipped', 'reason': 'Fingerprint collision appeared during repair.'}
                         if row.get('id') == quote.pk else row) for row in report['candidates']]
                    continue
                quote.cabin = record['cabin']
                quote.raw = record['raw']
                quote.fingerprint = record['fingerprint']
                try:
                    with transaction.atomic():
                        quote.save(update_fields=['cabin', 'raw', 'fingerprint'])
                except IntegrityError:
                    report['skipped'] += 1
                    report['classified'] -= 1
                    for row in report['candidates']:
                        if row.get('id') == quote.pk:
                            row.update(status='skipped', reason='Fingerprint collision appeared during repair.')
                            break
                    continue
                report['updated'] += 1
    return report
