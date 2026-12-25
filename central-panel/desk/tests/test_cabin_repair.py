import copy
import io
import json
from datetime import timedelta
from unittest.mock import patch

from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import TestCase
from django.utils import timezone

from desk.models import Quote, Route, Run, Source, Task
from desk.services.catalog import bootstrap
from desk.services.cabin_repair import classify_quotes, repair_indigo_cabins
from desk.services.normalization import normalize


class IndigoCabinRepairTests(TestCase):
    def setUp(self):
        bootstrap()
        self.source = Source.objects.get(pk='indigo')
        self.route = Route.objects.get(origin='DEL', destination='BOM')
        self.at = timezone.now() - timedelta(minutes=1)
        self.travel = timezone.localdate(self.at) + timedelta(days=30)
        self.run = Run.objects.create(name='cabin-repair-test', status='complete')
        self.task = Task.objects.create(run=self.run, source=self.source, route=self.route,
            travel_date=self.travel, window=30, status='ok', evidence_verified=True,
            evidence_path='/evidence/indigo/test')
        self.fare = {'query': {'origin': 'DEL', 'destination': 'BOM', 'travelDate': self.travel.isoformat()},
            'flight': '6E 123', 'operatingAirline': 'IndiGo', 'cabin': 'Displayed starting fare',
            'departureTime': '08:00', 'arrivalTime': '10:00',
            'price': {'currency': 'INR', 'base': 1000, 'taxesAndFees': 200, 'displayedTotal': 1200}}
        normalized = normalize(self.task, self.fare, self.at)
        self.quote = Quote.objects.create(task=self.task, **normalized)
        self.enriched = copy.deepcopy(self.fare)
        self.enriched['cabin'] = 'Economy'

    def classifier(self, quotes):
        return [{'id': quote.pk, 'cabin': 'Economy', 'fare': self.enriched} for quote in quotes]

    @patch('desk.services.cabin_repair.runtime_evidence')
    @patch('desk.services.cabin_repair.classify_quotes')
    def test_default_is_read_only_and_apply_updates_only_label_raw_and_fingerprint(self, classify, evidence):
        classify.side_effect = self.classifier
        original = {field: getattr(self.quote, field) for field in (
            'fingerprint', 'cabin', 'raw', 'quality', 'quality_notes', 'total', 'collected_at')}
        dry = repair_indigo_cabins()
        self.assertEqual(dry['updated'], 0)
        self.assertEqual(dry['candidates'][0]['status'], 'would_update')
        self.quote.refresh_from_db()
        self.assertEqual({field: getattr(self.quote, field) for field in original}, original)

        applied = repair_indigo_cabins(apply=True)
        self.quote.refresh_from_db()
        self.assertEqual(applied['updated'], 1)
        self.assertEqual(self.quote.cabin, 'economy')
        self.assertEqual(self.quote.raw, self.enriched)
        self.assertNotEqual(self.quote.fingerprint, original['fingerprint'])
        for field in ('quality', 'quality_notes', 'total', 'collected_at'):
            self.assertEqual(getattr(self.quote, field), original[field])

    @patch('desk.services.cabin_repair.runtime_evidence')
    @patch('desk.services.cabin_repair.classify_quotes')
    def test_price_or_flight_change_is_skipped(self, classify, evidence):
        bad = copy.deepcopy(self.enriched)
        bad['flight'] = '6E 999'
        classify.return_value = [{'id': self.quote.pk, 'cabin': 'Economy', 'fare': bad}]
        report = repair_indigo_cabins(apply=True)
        self.assertEqual(report['updated'], 0)
        self.assertIn('identity', report['candidates'][0]['reason'])
        self.quote.refresh_from_db()
        self.assertEqual(self.quote.cabin, 'displayed starting fare')

    @patch('desk.services.cabin_repair.runtime_evidence')
    @patch('desk.services.cabin_repair.classify_quotes')
    def test_duplicate_fingerprint_is_skipped_without_mutation(self, classify, evidence):
        new = normalize(self.task, self.enriched, self.at)
        Quote.objects.create(task=self.task, **new)
        classify.side_effect = self.classifier
        report = repair_indigo_cabins(apply=True)
        self.assertEqual(report['updated'], 0)
        self.assertIn('fingerprint', report['candidates'][0]['reason'])

    @patch('desk.services.cabin_repair.runtime_evidence')
    @patch('desk.services.cabin_repair.classify_quotes')
    def test_changed_quote_identity_is_not_overwritten_after_classification(self, classify, evidence):
        def classify_then_change(quotes):
            Quote.objects.filter(pk=self.quote.pk).update(total=1300)
            return self.classifier(quotes)
        classify.side_effect = classify_then_change
        report = repair_indigo_cabins(apply=True)
        self.assertEqual(report['updated'], 0)
        self.assertEqual(report['candidates'][0]['status'], 'skipped')
        self.quote.refresh_from_db()
        self.assertEqual(self.quote.total, 1300)
        self.assertEqual(self.quote.cabin, 'displayed starting fare')

    def test_command_defaults_to_dry_run_and_apply_is_explicit(self):
        report = {'examined': 0, 'classified': 0, 'skipped': 0, 'updated': 0, 'candidates': []}
        with patch('desk.management.commands.repair_indigo_cabins.repair_indigo_cabins', return_value=report) as repair:
            call_command('repair_indigo_cabins')
            self.assertEqual(repair.call_args.kwargs, {'apply': False, 'limit': None})
            call_command('repair_indigo_cabins', '--apply')
            self.assertEqual(repair.call_args.kwargs, {'apply': True, 'limit': None})

    def test_command_json_output_contains_full_report(self):
        report = {'examined': 0, 'classified': 0, 'skipped': 0, 'updated': 0, 'candidates': []}
        with patch('desk.management.commands.repair_indigo_cabins.repair_indigo_cabins', return_value=report):
            output = io.StringIO()
            call_command('repair_indigo_cabins', '--json', stdout=output)
        self.assertEqual(json.loads(output.getvalue()), report)

    @patch('desk.services.cabin_repair.subprocess.Popen')
    @patch('desk.services.cabin_repair.runtime_evidence', side_effect=ValueError('outside evidence root'))
    def test_rejects_uncontained_evidence_before_running_classifier(self, evidence, popen):
        with self.assertRaisesMessage(ValueError, 'outside evidence root'):
            classify_quotes([self.quote])
        popen.assert_not_called()

    def test_command_surfaces_classifier_failure_as_management_error(self):
        with patch('desk.management.commands.repair_indigo_cabins.repair_indigo_cabins', side_effect=ValueError('bad classifier')):
            with self.assertRaisesMessage(CommandError, 'bad classifier'):
                call_command('repair_indigo_cabins')
