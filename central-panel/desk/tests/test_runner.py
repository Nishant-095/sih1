import io
import json
from unittest.mock import patch
from django.test import TransactionTestCase
from django.utils import timezone
from desk.models import Run, Source, Quote
from desk.services.catalog import bootstrap
from desk.services.planning import create_run
from desk.services.execution import run_collection, process_source


class ProtocolProcess:
    pid = 999999
    def __init__(self, tasks):
        self.stdin = io.StringIO()
        active = {'type':'snapshot','status':'running','tasks':[{**t,'status':'running','stage':'search_submitted','worker':1} for t in tasks]}
        complete = {'type':'snapshot','status':'complete','tasks':[{**t,'status':'ok','evidenceVerified':True,
            'stage':'complete','collectedAt':timezone.now().isoformat(), 'fares':[{
                'origin':t['origin'],'destination':t['destination'],'travelDate':t['travelDate'], 'flight':'AI 123',
                'price':{'currency':'INR','base':800,'taxesAndFees':200,'displayedTotal':1000}}]} for t in tasks]}
        self.stdout = io.StringIO(json.dumps(active)+'\n'+json.dumps(complete)+'\n')
    def poll(self):
        return 0
    def wait(self, timeout=None):
        return 0


class RunnerTests(TransactionTestCase):
    def setUp(self):
        bootstrap()
        self.run = create_run({'sources':['airindia'],'routes':['DEL-BOM'],'windows':[7]})

    def test_unreviewed_worker_handoff_normalizes_verified_protocol_and_finishes_run(self):
        t=self.run.tasks.first()
        tasks=[{'origin':'DEL','destination':'BOM','travelDate':str(t.travel_date)}]
        with patch('desk.services.execution.subprocess.Popen', return_value=ProtocolProcess(tasks)):
            self.assertTrue(run_collection(self.run,'test-worker'))
        self.run.refresh_from_db();t.refresh_from_db()
        self.assertEqual(self.run.status,'complete')
        self.assertEqual(t.attempt_count,1)
        self.assertEqual(Quote.objects.count(),1)
        self.assertTrue(t.evidence_verified)
        self.assertFalse(run_collection(self.run,'another-worker'))

    def test_paused_collector_stops_before_browser_process(self):
        Source.objects.filter(pk='airindia').update(paused_reason='RATE_LIMITED')
        self.run=create_run({'sources':['airindia'],'routes':['DEL-BOM'],'windows':[7]})
        with patch('desk.services.execution.subprocess.Popen') as child:
            run_collection(self.run,'test-worker')
            child.assert_not_called()
        self.run.refresh_from_db()
        self.assertEqual(self.run.status,'blocked')
        self.assertEqual(Source.objects.get(pk='airindia').paused_reason,'RATE_LIMITED')

    def test_stop_request_never_launches_queued_source(self):
        self.run.stop_requested=True;self.run.save()
        with patch('desk.services.execution.subprocess.Popen') as child:
            process_source(self.run.pk,'airindia',list(self.run.tasks.values_list('pk',flat=True)))
            child.assert_not_called()
        self.assertEqual(self.run.tasks.get().status,'cancelled')

    def test_real_collector_denial_pauses_without_automatic_recheck(self):
        task=self.run.tasks.get()
        process=ProtocolProcess([])
        process.stdout=io.StringIO(json.dumps({'type':'snapshot','status':'blocked','tasks':[{
            'origin':'DEL','destination':'BOM','travelDate':str(task.travel_date),'status':'blocked',
            'cause':{'code':'ACCESS_DENIED','detail':'Airline returned HTTP 403'}}]})+'\n')
        with patch('desk.services.execution.subprocess.Popen',return_value=process) as child:
            run_collection(self.run,'test-worker')
            child.assert_called_once()
        task.refresh_from_db()
        self.assertEqual(task.status,'blocked')
        self.assertEqual(task.cause_code,'ACCESS_DENIED')
        self.assertEqual(Source.objects.get(pk='airindia').paused_reason,'ACCESS_DENIED')
        self.assertIsNone(task.next_retry_at)
