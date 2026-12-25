import json
import re
from pathlib import Path
from urllib.parse import urlsplit
from django.conf import settings
from .catalog import SOURCES
from .evidence_archive import has_result_artifact, read_artifact_bytes, read_artifact_json


def search_directory(task, directory=None):
    """Locate one exact route/date within either a search or route-batch root."""
    base = Path(directory or task.evidence_path).resolve()
    runtime_evidence(task.source, base)

    def checked(candidate):
        resolved = candidate.resolve()
        if not resolved.is_relative_to(base):
            raise ValueError('Search evidence escaped its run directory.')
        return resolved if has_result_artifact(resolved, base) else None

    if has_result_artifact(base, base):
        return checked(base)
    if not base.is_dir():
        raise ValueError('Saved search evidence directory does not exist.')
    suffix = f'{task.route.origin}-{task.route.destination}-{task.travel_date}'
    matches = []
    for candidate in base.iterdir():
        if re.fullmatch(r'\d{2,}-' + re.escape(suffix), candidate.name):
            found = checked(candidate)
            if found is not None:
                matches.append(found)
    if len(matches) != 1:
        raise ValueError('Expected one saved result for the exact route and travel date; '
            f'found {len(matches)}.')
    return matches[0]


def indigo_network_failure(task, item):
    """Resolve an original collector's empty-page error from its saved request.

    This changes panel classification only. The original evidence is retained,
    and a missing HTTP status never becomes an inferred access denial.
    """
    if (task.source_id != 'indigo' or item.get('status') != 'failed'
            or (item.get('cause') or {}).get('code') != 'EMPTY_RESULTS'
            or not item.get('runRoot')):
        return None
    base = Path(item['runRoot']).resolve()
    query = {'origin': task.route.origin, 'destination': task.route.destination,
        'travelDate': str(task.travel_date)}
    directory = None

    def read(name):
        return read_artifact_json(directory, base, name)

    endpoints = {'api-prod-flight-skyplus6e.goindigo.in': '/v2/flight/search',
        'api-prod-skyplus.goindigo.in': '/flightsearch/v3/flight/search'}
    try:
        # Use the existing source/state containment rule before reading files.
        directory = search_directory(task, base)
        saved = read('result.json')
        if (not isinstance(saved, dict) or saved.get('query') != query or saved.get('status') != 'failed'
                or saved.get('fares') or (saved.get('cause') or {}).get('code') != 'EMPTY_RESULTS'):
            return None
        attempt = saved['attempts'][-1]
        started = attempt['startedAt']
        if not isinstance(started, str) or not isinstance(attempt['number'], int):
            return None
        events = [('network.json', read('network.json') or [])]
        diagnostic = f'network-diagnostics-attempt-{attempt["number"]}.json'
        diag_payload = read(diagnostic)
        if isinstance(diag_payload, dict):
            events.append((diagnostic, diag_payload.get('events', [])))
        failed = None
        for filename, entries in events:
            for entry in entries:
                url = urlsplit(entry.get('url', ''))
                if (url.scheme != 'https' or endpoints.get(url.hostname) != url.path
                        or entry.get('at', '') < started or entry.get('method', 'POST') != 'POST'):
                    continue
                status = entry.get('status')
                code = 'RATE_LIMITED' if status == 429 else 'ACCESS_DENIED' if status in (401, 403) else None
                if code:
                    return {'code': code, 'detail': f'IndiGo flight search HTTP {status}.',
                        'evidence_file': filename, 'original_code': 'EMPTY_RESULTS'}
                if entry.get('failed') or entry.get('kind') == 'failed':
                    failed = {'code': 'SITE_NETWORK_FAILURE',
                        'detail': 'IndiGo flight-search request failed; the page empty state was not a verified no-flights result.',
                        'evidence_file': filename, 'original_code': 'EMPTY_RESULTS'}
        return failed
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError):
        return None


def runtime_evidence(source, directory, result=None):
    """Expose allowlisted mode evidence without profiles, cookies or proxy values."""
    base = Path(directory).resolve()
    adapter = next((row[2] for row in SOURCES if row[0] == source.slug), None)
    if not adapter or adapter != source.adapter:
        raise ValueError('No evidence adapter is configured for this source.')
    allowed = [settings.STATE_DIR.resolve(), (settings.REPO_ROOT / adapter).resolve()]
    if not any(base.is_relative_to(root) for root in allowed):
        raise ValueError('Evidence path is outside the source or central state directory.')
    manifest = {}
    for candidate_dir in [base, base.parent]:
        containing = [root for root in allowed if candidate_dir.resolve().is_relative_to(root)]
        if not containing:
            continue
        try:
            loaded = read_artifact_json(candidate_dir, containing[0], 'manifest.json')
            if isinstance(loaded, dict):
                manifest = loaded
                break
        except (OSError, ValueError):
            pass
    record = {**(result or {}), **manifest}
    process = record.get('browserProcess') or record.get('processEvidence') or {}
    argument = process.get('observedHeadlessArgument')
    argument = argument if argument in {'--headless', '--headless=new', '--headless=old'} else None
    mode = record.get('browserMode')
    if source.slug == 'indigo':
        mode = {'headless-cdp': 'headless', 'headed-cdp': 'headed',
            'virtual-display-cdp': 'background'}.get(mode, mode)
    mode = mode if mode in {'headless', 'headed', 'background'} else None
    display = record.get('virtualDisplay')
    virtual_display = (isinstance(display, dict) and display.get('kind') == 'virtual'
        and display.get('driver') == 'Xvfb' and display.get('owned') is True
        and type(display.get('pid')) is int and display['pid'] > 0
        and isinstance(display.get('display'), str)
        and re.fullmatch(r':\d+', display['display']) is not None
        and record.get('browserDisplay') == 'virtual')
    fingerprint = str(record.get('sourceFingerprint') or '')
    return {'recorded_mode': mode, 'observed_headless_argument': argument,
        'mode_evidence': 'observed_process_argument' if argument else 'recorded_configuration' if mode else 'unavailable',
        'process_id': process.get('pid') if isinstance(process.get('pid'), int) else None,
        'process_evidence_source': process.get('evidenceSource') if process.get('evidenceSource') == 'linux-proc-cmdline' else None,
        'native_headless_recorded': record.get('nativeHeadless') if isinstance(record.get('nativeHeadless'), bool) else None,
        'virtual_display_recorded': bool(virtual_display),
        'virtual_display': {key: display.get(key) for key in ('driver','pid','display','closedAt')} if virtual_display else None,
        'browser_version': str(record.get('browserVersion') or '')[:80],
        'source_fingerprint': fingerprint if re.fullmatch(r'[a-f0-9]{64}', fingerprint) else None}


def _candidate_screenshot_names(search, base):
    names = []
    try:
        result = read_artifact_json(search, base, 'result.json')
        if not isinstance(result, dict):
            result = {}
        # Collectors save evidence as either a mapping, a list of captures, or
        # references on each fare. Prefer the result/failure over a home page.
        references = [result.get('emptyEvidence'), result.get('failureEvidence')]
        fares = result.get('fares')
        if isinstance(fares, list) and fares and isinstance(fares[0], dict):
            references.append(fares[0].get('evidence'))
        evidence = result.get('evidence')
        references.extend(reversed(evidence) if isinstance(evidence, list) else [evidence])
        for reference_group in references:
            if not isinstance(reference_group, dict):
                continue
            for key, reference in reference_group.items():
                if 'screenshot' in key.lower():
                    name = reference.get('file') if isinstance(reference, dict) else reference
                    if isinstance(name, str):
                        names.append(name)
    except (OSError, ValueError):
        pass
    names += ['results.png', 'failure.png', 'failure-attempt-2.png', 'failure-attempt-1.png']
    return [name for name in names if Path(name).name == name and name.endswith('.png')]


def screenshot_path(task):
    if not task.evidence_path:
        return None
    base = Path(task.evidence_path).resolve()
    runtime_evidence(task.source, base)
    try:
        search = search_directory(task, base)
    except (OSError, ValueError):
        return None
    for name in _candidate_screenshot_names(search, base):
        candidate = (search / name).resolve()
        if not candidate.is_relative_to(base) or not candidate.is_file() or candidate.stat().st_size > 25 * 1024 * 1024:
            continue
        with candidate.open('rb') as file:
            if file.read(8) == b'\x89PNG\r\n\x1a\n':
                return candidate
    return None


def screenshot_bytes(task):
    """Return PNG screenshot bytes from disk or a compressed snapshots.tar.zst archive."""
    if not task.evidence_path:
        return None
    base = Path(task.evidence_path).resolve()
    runtime_evidence(task.source, base)
    try:
        search = search_directory(task, base)
    except (OSError, ValueError):
        return None
    for name in _candidate_screenshot_names(search, base):
        try:
            data = read_artifact_bytes(search, base, name, max_bytes=25 * 1024 * 1024)
        except (OSError, ValueError):
            continue
        if data and data[:8] == b'\x89PNG\r\n\x1a\n':
            return data
    return None


def has_screenshot(task):
    """Return True if a task has a valid saved or archived PNG screenshot."""
    return screenshot_path(task) is not None or screenshot_bytes(task) is not None
