"""Consistent, private research archives; no synthetic observations or dates."""
import csv
import hashlib
import json
import os
import shutil
import sqlite3
from collections import Counter, defaultdict
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo
from .csv_export import safe_csv_cell


def collection_day(value):
    instant = datetime.fromisoformat(value)
    if instant.tzinfo is None:  # Django stores SQLite datetimes in UTC.
        instant = instant.replace(tzinfo=timezone.utc)
    return instant.astimezone(ZoneInfo('Asia/Kolkata')).date().isoformat()


def archive_database(database, output):
    """Back up a live SQLite DB, then derive every export from that same snapshot."""
    database = Path(database).resolve(strict=True)
    output = Path(output).resolve()
    output.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    output.mkdir(mode=0o700)  # Refuse to overwrite even an empty existing directory.
    try:
        snapshot = output / 'panel.sqlite3'
        fd = os.open(snapshot, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(fd)
        with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True, timeout=30)) as origin:
            with closing(sqlite3.connect(snapshot, timeout=30)) as target:
                origin.backup(target, pages=256, sleep=0.05)
                target.execute('PRAGMA journal_mode=DELETE')
                if target.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
                    raise ValueError('The archived database failed its integrity check.')
        with closing(sqlite3.connect(snapshot.as_uri() + '?mode=ro', uri=True)) as saved:
            saved.row_factory = sqlite3.Row
            counts = {name: saved.execute(f'SELECT COUNT(*) FROM desk_{name}').fetchone()[0]
                for name in ['quote', 'run', 'task', 'attempt', 'event', 'benchmark', 'schedule']}
            cursor = saved.execute('''SELECT q.id AS quote_id, q.fingerprint, t.run_id, q.task_id,
                q.source_id AS source, r.origin, r.destination, q.carrier, q.flight, q.cabin,
                q.collected_at AS collected_at_utc, q.travel_date, q.window AS actual_advance_days,
                q.departure, q.arrival, q.currency, q.base_fare, q.taxes_fees, q.udf,
                q.convenience_fee, q.total AS displayed_total, q.full_total, q.components,
                q.quality, q.quality_notes, t.evidence_verified, t.evidence_path,
                t.verification AS verification_json
                FROM desk_quote q JOIN desk_task t ON t.id = q.task_id
                JOIN desk_route r ON r.id = q.route_id ORDER BY q.collected_at, q.id''')
            days, sources = defaultdict(Counter), Counter()
            with (output / 'observations.csv').open('w', newline='', encoding='utf-8') as handle:
                writer = csv.writer(handle)
                writer.writerow([column[0] for column in cursor.description] + ['collection_day_ist'])
                for row in cursor:
                    day = collection_day(row['collected_at_utc'])
                    writer.writerow([safe_csv_cell(value) for value in list(row) + [day]])
                    days[day]['quotes'] += 1
                    if row['evidence_verified'] and row['quality'] == 'accepted' and row['cabin'].lower() == 'economy':
                        days[day]['comparable_quotes'] += 1
                    sources[row['source']] += 1
            with (output / 'evidence-index.jsonl').open('w', encoding='utf-8') as handle:
                for row in saved.execute('''SELECT id AS task_id, run_id, source_id AS source, status,
                        evidence_verified, evidence_path, verification FROM desk_task ORDER BY id'''):
                    record = dict(row)
                    record['verification'] = json.loads(record['verification'])
                    handle.write(json.dumps(record, ensure_ascii=False) + '\n')
            source_counts = {row['slug']: sources[row['slug']] for row in saved.execute(
                "SELECT slug FROM desk_source WHERE kind = 'airline' ORDER BY slug")}
        files = {}
        for path in sorted(output.iterdir()):
            path.chmod(0o600)
            digest = hashlib.sha256()
            with path.open('rb') as handle:
                for chunk in iter(lambda: handle.read(1024 * 1024), b''):
                    digest.update(chunk)
            files[path.name] = {'bytes': path.stat().st_size, 'sha256': digest.hexdigest()}
        manifest = {'schema_version': 1, 'created_at': datetime.now(timezone.utc).isoformat(),
            'counts': counts, 'source_quote_counts': source_counts,
            'observed_collection_days': len(days),
            'daily_coverage': [{'date': day, 'quotes': values['quotes'],
                'comparable_quotes': values['comparable_quotes']} for day, values in sorted(days.items())],
            'collection_timezone': 'Asia/Kolkata', 'files': files,
            'notes': ['Exports and counts come from the same SQLite online-backup snapshot.',
                'Blank fare components remain unknown. Outliers remain in the archive.',
                'Raw browser artifacts are referenced, not copied; preserve the original evidence directories.',
                'The database contains private accounts, sessions and settings. Keep the archive private.',
                'Stop the worker and disable schedules/live sources before starting a restored copy.']}
        (output / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
        (output / 'manifest.json').chmod(0o600)
        return manifest
    except Exception:
        shutil.rmtree(output)
        raise
