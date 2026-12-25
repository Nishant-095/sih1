import json
import subprocess
from unittest.mock import patch
from django.test import TestCase
from desk.models import Source, Task, Run
from desk.services.catalog import bootstrap
from desk.services.importing import import_saved


class ImportProtocolTests(TestCase):
    def setUp(self):
        bootstrap(); self.source=Source.objects.get(pk='express')

    @patch('desk.services.importing.historical_directories', return_value=['/history/search'])
    @patch('desk.services.importing.subprocess.Popen')
    def test_truncated_record_aborts_before_any_database_import(self, popen, directories):
        process=popen.return_value; process.returncode=0
        process.communicate.return_value=('{}\n{"type":"verified",', '')
        with self.assertRaisesMessage(ValueError,'incomplete or invalid'):
            import_saved(self.source)
        self.assertFalse(Task.objects.exists())

    @patch('desk.services.importing.historical_directories', return_value=['/history/search'])
    @patch('desk.services.importing.subprocess.Popen')
    def test_unicode_line_separator_is_inside_a_record(self, popen, directories):
        process=popen.return_value; process.returncode=0
        process.communicate.return_value=(json.dumps({'type':'verified','directory':'/history/search',
            'report':{'ok':False,'errors':['before\u2028after']},'result':{}},ensure_ascii=False)+'\n', '')
        report=import_saved(self.source)
        self.assertEqual(report['records'],1)
        self.assertEqual(report['rejected'],1)
        self.assertFalse(Task.objects.exists())

    @patch('desk.services.importing.historical_directories', return_value=['/history/search'])
    @patch('desk.services.importing.subprocess.Popen')
    def test_verification_timeout_reaps_its_process(self, popen, directories):
        process=popen.return_value
        process.communicate.side_effect=[subprocess.TimeoutExpired('verifier',120), ('', '')]
        with self.assertRaisesMessage(ValueError,'timed out'):
            import_saved(self.source)
        process.kill.assert_called_once()
        self.assertEqual(process.communicate.call_count,2)
        self.assertFalse(Task.objects.exists())

    @patch('desk.services.importing.runtime_evidence', return_value={'recorded_mode':'headed','observed_headless_argument':None})
    @patch('desk.services.importing.historical_directories', return_value=['/history/search'])
    @patch('desk.services.importing.subprocess.Popen')
    def test_historical_mode_comes_from_saved_evidence_not_headless_default(self, popen, directories, runtime):
        process=popen.return_value; process.returncode=0
        process.communicate.return_value=(json.dumps({'type':'verified','directory':'/history/search',
            'report':{'ok':False,'errors':['failure evidence']},'result':{'status':'failed',
            'collectedAt':'2020-11-20T00:00:00Z','query':{'origin':'DEL','destination':'BOM','travelDate':'2020-11-27'}}})+'\n','')
        report=import_saved(self.source)
        self.assertEqual(report['rejected'],1)
        self.assertEqual(Run.objects.get().browser_mode,'headed')
