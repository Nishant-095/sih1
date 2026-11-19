import json
import tempfile
from datetime import timedelta
from pathlib import Path
from django.contrib.auth import get_user_model
from django.test import TestCase, override_settings
from django.utils import timezone
from desk.models import Source, Run, Task, Route
from desk.services.catalog import bootstrap
from desk.services.evidence import runtime_evidence, screenshot_path
from desk.services.execution import begin_attempt, finish_task


class RuntimeEvidenceTests(TestCase):
    def setUp(self):
        bootstrap(); self.source = Source.objects.get(pk='airindia')

    def test_observed_headless_flag_is_distinct_from_recorded_mode(self):
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            root=Path(directory)
            (root/'manifest.json').write_text(json.dumps({'browserMode':'headless','processEvidence':{
                'pid':123,'evidenceSource':'linux-proc-cmdline','observedHeadlessArgument':'--headless=new'},
                'proxyServer':'http://user:password@example.com','profile':'/private/profile'}))
            report=runtime_evidence(self.source,root)
            self.assertEqual(report['mode_evidence'],'observed_process_argument')
            self.assertEqual(report['observed_headless_argument'],'--headless=new')
            self.assertNotIn('password',json.dumps(report)); self.assertNotIn('/private',json.dumps(report))

    def test_configuration_is_not_mislabeled_as_process_observation(self):
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            root=Path(directory)
            (root/'manifest.json').write_text(json.dumps({'browserMode':'headless'}))
            report=runtime_evidence(self.source,root)
            self.assertEqual(report['mode_evidence'],'recorded_configuration')
            self.assertIsNone(report['observed_headless_argument'])

    def test_evidence_path_must_be_within_its_source_or_state(self):
        with self.assertRaisesMessage(ValueError,'outside'):
            runtime_evidence(self.source,'/etc')

    def task(self, directory):
        return Task.objects.create(run=Run.objects.create(), source=self.source,
            route=Route.objects.get(origin='DEL', destination='BOM'), window=7,
            travel_date=timezone.localdate()+timedelta(days=7), evidence_path=str(directory))

    def test_mode_conflict_fails_central_verification(self):
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            root = Path(directory)
            (root/'manifest.json').write_text(json.dumps({'browserMode':'headed'}))
            task = self.task(root); begin_attempt(task)
            finish_task(task, {'status':'empty','evidenceVerified':True,'runRoot':str(root)}, task.run)
            self.assertEqual(task.status, 'failed')
            self.assertFalse(task.evidence_verified)
            self.assertEqual(task.cause_code, 'BROWSER_MODE_MISMATCH')
            self.assertFalse(task.verification['central_check']['ok'])
            self.assertFalse(task.quotes.exists())

    def test_saved_screenshot_is_admin_only_and_cannot_escape_its_directory(self):
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            root=Path(directory); search=root/'search'; search.mkdir()
            (search/'result.json').write_text('{}')
            image=search/'results.png'; image.write_bytes(b'\x89PNG\r\n\x1a\npng fixture')
            task=self.task(search)
            self.assertEqual(screenshot_path(task), image)
            path=f'/api/v1/tasks/{task.pk}/screenshot/'
            self.assertEqual(self.client.get(path).status_code,401)
            observer=get_user_model().objects.create_user('observer')
            self.client.force_login(observer)
            self.assertEqual(self.client.get(path).status_code,403)
            observer.is_staff=True; observer.save()
            response=self.client.get(path)
            self.assertEqual(response.status_code,200)
            self.assertEqual(response['Cache-Control'],'no-store, private')
            response.close()
            outside=root/'outside.png'; outside.write_bytes(image.read_bytes())
            image.unlink(); image.symlink_to(outside)
            self.assertIsNone(screenshot_path(task))

    def test_unconfigured_extension_slot_cannot_read_repository_files(self):
        with self.assertRaisesMessage(ValueError,'No evidence adapter'):
            runtime_evidence(Source.objects.get(pk='makemytrip'), Path(__file__).parents[3])
