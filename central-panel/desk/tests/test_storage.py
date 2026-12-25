import csv
import hashlib
import json
import sqlite3
import tempfile
from datetime import datetime, date, timezone
from pathlib import Path
from django.db import connection
from django.test import TransactionTestCase
from desk.models import Run, Task, Source, Route
from desk.services.catalog import bootstrap
from desk.services.normalization import ingest_verified
from desk.services.storage import archive_database


class ArchiveTests(TransactionTestCase):
    def setUp(self):
        bootstrap()
        run = Run.objects.create(status='complete')
        task = Task.objects.create(run=run, source=Source.objects.get(pk='airindia'),
            route=Route.objects.get(origin='DEL', destination='BOM'), travel_date=date(2020, 11, 27),
            window=7, status='ok', evidence_verified=True, evidence_path='/saved/evidence')
        ingest_verified(task, [{'origin': 'DEL', 'destination': 'BOM', 'travelDate': '2020-11-27',
            'flight': 'AI 123', 'cabin': 'economy', 'price': {'currency': 'INR', 'displayedTotal': 1234}}],
            datetime(2020, 11, 19, 20, tzinfo=timezone.utc))
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.database = self.root / 'source.sqlite3'
        with sqlite3.connect(self.database) as target:
            connection.connection.backup(target)

    def test_snapshot_and_exports_agree_and_preserve_unknown_components(self):
        output = self.root / 'archive'
        report = archive_database(self.database, output)
        self.assertEqual(report['counts']['quote'], 1)
        self.assertEqual(report['daily_coverage'], [{'date': '2020-11-20', 'quotes': 1, 'comparable_quotes': 1}])
        with (output / 'observations.csv').open() as handle:
            row = next(csv.DictReader(handle))
        self.assertEqual(row['base_fare'], '')
        self.assertEqual(row['actual_advance_days'], '7')
        self.assertEqual(row['collection_day_ist'], '2020-11-20')
        self.assertEqual(row['evidence_path'], '/saved/evidence')
        with sqlite3.connect(self.database) as source:
            source.execute('DELETE FROM desk_quote')
        with sqlite3.connect(output / 'panel.sqlite3') as snapshot:
            self.assertEqual(snapshot.execute('SELECT COUNT(*) FROM desk_quote').fetchone()[0], 1)
            self.assertEqual(snapshot.execute('PRAGMA integrity_check').fetchone()[0], 'ok')
        self.assertEqual(json.loads((output / 'manifest.json').read_text()), report)
        for name, item in report['files'].items():
            self.assertEqual(hashlib.sha256((output / name).read_bytes()).hexdigest(), item['sha256'])
            self.assertEqual((output / name).stat().st_mode & 0o777, 0o600)

    def test_archive_csv_escapes_formula_text_and_preserves_numeric_values(self):
        with sqlite3.connect(self.database) as db:
            db.execute('UPDATE desk_quote SET flight = ?', ('=HYPERLINK("https://example.invalid","fare")',))
        output = self.root / 'formula-archive'

        archive_database(self.database, output)

        with (output / 'observations.csv').open() as handle:
            row = next(csv.DictReader(handle))
        self.assertEqual(row['flight'], "'=HYPERLINK(\"https://example.invalid\",\"fare\")")
        self.assertEqual(row['displayed_total'], '1234')

    def test_existing_output_is_never_overwritten(self):
        output = self.root / 'archive'; output.mkdir()
        sentinel = output / 'important.txt'; sentinel.write_text('preserve')
        with self.assertRaises(FileExistsError):
            archive_database(self.database, output)
        self.assertEqual(sentinel.read_text(), 'preserve')

    def test_failed_archive_removes_only_its_own_incomplete_output(self):
        bad = self.root / 'empty.sqlite3'
        with sqlite3.connect(bad):
            pass
        with self.assertRaises(sqlite3.DatabaseError):
            archive_database(bad, self.root / 'incomplete')
        self.assertFalse((self.root / 'incomplete').exists())
        self.assertTrue(bad.exists())
