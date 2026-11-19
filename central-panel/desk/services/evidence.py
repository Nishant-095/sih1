import json
import re
from pathlib import Path
from django.conf import settings
from .catalog import SOURCES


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
    for candidate in [base / 'manifest.json', base.parent / 'manifest.json']:
        if candidate.exists() and any(candidate.resolve().is_relative_to(root) for root in allowed):
            try:
                manifest = json.loads(candidate.read_text()); break
            except (OSError, ValueError):
                pass
    record = {**(result or {}), **manifest}
    process = record.get('browserProcess') or record.get('processEvidence') or {}
    argument = process.get('observedHeadlessArgument')
    argument = argument if argument in {'--headless', '--headless=new', '--headless=old'} else None
    mode = record.get('browserMode')
    mode = mode if mode in {'headless', 'headed', 'background'} else None
    fingerprint = str(record.get('sourceFingerprint') or '')
    return {'recorded_mode': mode, 'observed_headless_argument': argument,
        'mode_evidence': 'observed_process_argument' if argument else 'recorded_configuration' if mode else 'unavailable',
        'process_id': process.get('pid') if isinstance(process.get('pid'), int) else None,
        'process_evidence_source': process.get('evidenceSource') if process.get('evidenceSource') == 'linux-proc-cmdline' else None,
        'native_headless_recorded': record.get('nativeHeadless') if isinstance(record.get('nativeHeadless'), bool) else None,
        'browser_version': str(record.get('browserVersion') or '')[:80],
        'source_fingerprint': fingerprint if re.fullmatch(r'[a-f0-9]{64}', fingerprint) else None}


def screenshot_path(task):
    if not task.evidence_path:
        return None
    base = Path(task.evidence_path).resolve()
    runtime_evidence(task.source, base)  # Enforce the same source/state containment.
    search = base if (base / 'result.json').exists() else base / f'01-{task.route.origin}-{task.route.destination}-{task.travel_date}'
    names = []
    try:
        result = json.loads((search / 'result.json').read_text())
        for key, reference in result.get('evidence', {}).items():
            if 'screenshot' in key.lower():
                name = reference.get('file') if isinstance(reference, dict) else reference
                if isinstance(name, str):
                    names.append(name)
    except (OSError, ValueError):
        pass
    names += ['results.png', 'failure.png', 'failure-attempt-2.png', 'failure-attempt-1.png']
    for name in names:
        if Path(name).name != name or not name.endswith('.png'):
            continue
        candidate = (search / name).resolve()
        if not candidate.is_relative_to(base) or not candidate.is_file() or candidate.stat().st_size > 25 * 1024 * 1024:
            continue
        with candidate.open('rb') as file:
            if file.read(8) == b'\x89PNG\r\n\x1a\n':
                return candidate
    return None
