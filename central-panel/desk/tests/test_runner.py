import io
import json
import tempfile
import threading
import time
import socket
from pathlib import Path
from unittest.mock import patch
from django.test import TransactionTestCase, override_settings
from django.db import close_old_connections
from django.utils import timezone
from desk.models import Run, Source, Quote, WorkerHeartbeat
from desk.services.catalog import bootstrap
from desk.services.planning import create_run, retry_run
from desk.services.execution import run_collection, process_source, finish_task, recover_workers


class ProtocolProcess:
    pid = 999999
    def __init__(self, tasks, messages=None):
        self.stdin = io.StringIO()
        active = {'type':'snapshot','status':'running','tasks':[{**t,'status':'running','stage':'search_submitted','worker':1} for t in tasks]}
        complete = {'type':'snapshot','status':'complete','tasks':[{**t,'status':'ok','evidenceVerified':True,
            'stage':'complete','collectedAt':timezone.now().isoformat(), 'fares':[{
                'origin':t['origin'],'destination':t['destination'],'travelDate':t['travelDate'], 'flight':'AI 123',
                'price':{'currency':'INR','base':800,'taxesAndFees':200,'displayedTotal':1000}}]} for t in tasks]}
        self.stdout = io.StringIO(''.join(json.dumps(message)+'\n' for message in
            (messages if messages is not None else [active, complete])))
    def poll(self):
        return 0
    def wait(self, timeout=None):
        return 0


class StopAfterRunningSnapshot(ProtocolProcess):
    def __init__(self, tasks, run_id):
        message = {'type':'snapshot','status':'running','tasks':[
            {**task,'status':'running','stage':'search_submitted','worker':1} for task in tasks]}
        super().__init__(tasks, [message])
        self.run_id = run_id

    def wait(self, timeout=None):
        Run.objects.filter(pk=self.run_id).update(stop_requested=True)
        return 0


class RunnerTests(TransactionTestCase):
    def setUp(self):
        folder=tempfile.TemporaryDirectory();self.addCleanup(folder.cleanup)
        self.browser=Path(folder.name)/'standalone-browser'
        self.browser.write_text('#!/bin/sh\nexit 0\n');self.browser.chmod(0o700)
        configuration=override_settings(PANEL_BROWSER_EXECUTABLE=str(self.browser),STATE_DIR=Path(folder.name))
        configuration.enable();self.addCleanup(configuration.disable)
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

    def test_terminal_snapshot_cannot_be_replayed_as_running_or_overwritten(self):
        task=self.run.tasks.first()
        query={'origin':'DEL','destination':'BOM','travelDate':str(task.travel_date)}
        complete={'type':'snapshot','id':'job-1','tasks':[{**query,'id':'query-1','status':'ok',
            'evidenceVerified':True,'stage':'complete','collectedAt':timezone.now().isoformat(),
            'fares':[{'origin':'DEL','destination':'BOM',
            'travelDate':str(task.travel_date),'flight':'AI 123','price':{'currency':'INR','base':800,
            'taxesAndFees':200,'displayedTotal':1000}}]}]}
        late_running={'type':'snapshot','id':'job-1','tasks':[{**query,'id':'query-1','status':'running',
            'stage':'search_submitted','worker':1}]}
        with patch('desk.services.execution.subprocess.Popen',
                return_value=ProtocolProcess([query],[late_running,complete,late_running,complete])):
            self.assertTrue(run_collection(self.run,'test-worker'))
        task.refresh_from_db()
        self.assertEqual(task.status,'ok')
        self.assertEqual(task.attempt_count,1)
        self.assertEqual(task.stage,'complete')
        self.assertTrue(task.evidence_verified)
        self.assertEqual(task.attempts.count(),1)
        self.assertEqual(Quote.objects.count(),1)

    def test_late_running_after_cancellation_does_not_reset_attempt_or_evidence(self):
        task=self.run.tasks.first()
        query={'origin':'DEL','destination':'BOM','travelDate':str(task.travel_date)}
        running={'type':'snapshot','tasks':[{**query,'status':'running','stage':'search_submitted'}]}
        cancelled={'type':'snapshot','tasks':[{**query,'status':'cancelled','stage':'cancelled',
            'cause':{'code':'USER_CANCELLED','detail':'User requested stop'}}]}
        late_running={'type':'snapshot','tasks':[{**query,'status':'running','stage':'browser_admission'}]}
        with patch('desk.services.execution.subprocess.Popen',
                return_value=ProtocolProcess([query],[running,cancelled,late_running,cancelled])):
            self.assertTrue(run_collection(self.run,'test-worker'))
        task.refresh_from_db()
        self.assertEqual(task.status,'cancelled')
        self.assertEqual(task.cause_code,'USER_CANCELLED')
        self.assertEqual(task.attempt_count,1)
        self.assertEqual(task.attempts.count(),1)

    def test_stop_racing_with_collector_exit_marks_active_task_cancelled(self):
        task=self.run.tasks.first()
        query={'origin':'DEL','destination':'BOM','travelDate':str(task.travel_date)}
        process=StopAfterRunningSnapshot([query],self.run.pk)
        with patch('desk.services.execution.subprocess.Popen',return_value=process):
            self.assertTrue(run_collection(self.run,'test-worker'))
        task.refresh_from_db()
        self.assertEqual(task.status,'cancelled')
        self.assertEqual(task.cause_code,'USER_CANCELLED')
        self.assertEqual(task.attempt_count,1)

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

    def test_two_airlines_enter_collection_simultaneously(self):
        run=create_run({'sources':['airindia','akasa'],'routes':['DEL-BOM'],'windows':[7]})
        gate=threading.Barrier(2)
        entered=[]
        def collect(run_id,source,ids,agent_id=None):
            entered.append(source)
            gate.wait(timeout=3)
        with patch('desk.services.execution.collection_capacity',return_value={'source_workers':2}), \
                patch('desk.services.execution.process_source',side_effect=collect):
            self.assertTrue(run_collection(run,'parallel-test'))
        self.assertEqual(set(entered),{'airindia','akasa'})

    @override_settings(PANEL_SOURCE_WORKERS='invalid')
    def test_invalid_capacity_configuration_does_not_claim_run(self):
        with self.assertRaises(ValueError):run_collection(self.run,'invalid-config')
        self.run.refresh_from_db()
        self.assertEqual(self.run.status,'queued')
        self.assertEqual(self.run.worker_id,'')

    def test_unexpected_source_crash_does_not_stop_other_airlines(self):
        run=create_run({'sources':['airindia','akasa'],'routes':['DEL-BOM'],'windows':[7],
            'auto_retry':False})
        entered=[]
        def collect(run_id,source,ids,agent_id=None):
            entered.append(source)
            if source=='airindia':raise RuntimeError('test worker failure')
        with patch('desk.services.execution.collection_capacity',return_value={'source_workers':2}), \
                patch('desk.services.execution.process_source',side_effect=collect):
            self.assertTrue(run_collection(run,'parallel-test'))
        self.assertEqual(set(entered),{'airindia','akasa'})
        self.assertEqual(run.tasks.get(source_id='airindia').cause_code,'WORKER_ERROR')
        self.assertEqual(run.tasks.get(source_id='akasa').status,'queued')

    def test_blocked_carrier_returns_its_agent_to_other_carriers(self):
        Source.objects.filter(pk='airindia').update(auto_recover=False)
        run=create_run({'sources':['airindia','akasa','spicejet'],'routes':['DEL-BOM'],
            'windows':[1,7],'auto_retry':False})
        starts=[];blocked=[];lock=threading.Lock();active=0;peak=0
        pair_ready=threading.Event()
        def collect(run_id,source,ids,agent_id=None):
            nonlocal active,peak
            self.assertEqual(len(ids),2)
            with lock:
                active+=1;peak=max(peak,active);starts.append((time.monotonic(),source,agent_id))
                if len(starts)>=2:pair_ready.set()
            self.assertTrue(pair_ready.wait(3),'Both browser agents enter before a test worker finishes')
            try:
                task=run.tasks.select_related('source','route','run').get(pk=ids[0])
                if source=='airindia':
                    finish_task(task,{'status':'blocked','cause':{'code':'ACCESS_DENIED',
                        'detail':'Test airline HTTP403'}},task.run)
                    for task_id in ids[1:]:
                        tail=run.tasks.select_related('source','route','run').get(pk=task_id)
                        finish_task(tail,{'status':'skipped','stage':None,'cause':{'code':'BATCH_STOPPED',
                            'detail':'Not submitted after ACCESS_DENIED'}},tail.run)
                    with lock:blocked.append((time.monotonic(),agent_id))
                else:
                    time.sleep(0.1)
                    for task_id in ids:
                        current=run.tasks.select_related('source','route','run').get(pk=task_id)
                        finish_task(current,{'status':'empty','evidenceVerified':True},current.run)
            finally:
                with lock:active-=1
                close_old_connections()
        with patch('desk.services.execution.collection_capacity',return_value={'source_workers':5,'max_agents':2}), \
                patch('desk.services.execution.source_ready_at',return_value=None), \
                patch('desk.services.execution.process_source',side_effect=collect):
            self.assertTrue(run_collection(run,'fair-test'))
        run.refresh_from_db()
        self.assertEqual(peak,2)
        self.assertEqual(run.status,'blocked')
        self.assertEqual(run.tasks.filter(status='empty').count(),4)
        self.assertEqual(run.tasks.filter(source_id='airindia',status='blocked').count(),1)
        self.assertEqual(run.tasks.filter(source_id='airindia',status='skipped').count(),1)
        self.assertEqual(len(blocked),1)
        when,agent=blocked[0]
        self.assertTrue(any(at>when and s!='airindia' and a==agent for at,s,a in starts))

    def test_cooldown_is_checked_before_assigning_a_browser_agent(self):
        from datetime import timedelta
        from desk.services.execution import source_ready_at
        source=Source.objects.get(pk='airindia')
        self.assertIsNone(source_ready_at(source))
        source.last_finished_at=timezone.now();source.min_interval=120
        self.assertEqual(source_ready_at(source),source.last_finished_at+timedelta(seconds=120))
        source.min_interval=1
        self.assertEqual(source_ready_at(source),source.last_finished_at+timedelta(seconds=10))

    def test_indigo_durable_burst_rest_is_preserved_outside_the_agent_pool(self):
        from datetime import timedelta
        from django.conf import settings
        from desk.services.execution import source_ready_at
        source=Source.objects.get(pk='indigo');source.min_interval=60
        source.last_finished_at=timezone.now()-timedelta(seconds=70)
        finished=int(source.last_finished_at.timestamp()*1000)
        file=settings.STATE_DIR/'collector-runs'/'indigo'/'.search-pacing.json'
        file.parent.mkdir(parents=True)
        state={'version':1,'lastLaunchAt':finished-10000,'lastFinishedAt':finished,'burstCount':6}
        file.write_text(json.dumps(state))
        self.assertGreater(source_ready_at(source),timezone.now())
        self.assertAlmostEqual(source_ready_at(source).timestamp(),finished/1000+90,places=3)
        state['burstCount']=5;file.write_text(json.dumps(state))
        self.assertLess(source_ready_at(source),timezone.now())

    def test_idle_owner_handoff_preserves_results_and_only_dispatches_pending_query(self):
        run=create_run({'sources':['airindia'],'routes':['DEL-BOM'],'windows':[1,7],'auto_retry':False})
        completed,pending=list(run.tasks.select_related('source','route','run').order_by('pk'))
        finish_task(completed,{'status':'ok','evidenceVerified':True,'collectedAt':timezone.now().isoformat(),
            'fares':[{'origin':'DEL','destination':'BOM','travelDate':str(completed.travel_date),
                'flight':'AI 123','price':{'currency':'INR','displayedTotal':1000}}]},run)
        self.assertEqual(completed.status,'ok',completed.cause_detail)
        original_quotes=set(Quote.objects.values_list('pk',flat=True))
        self.assertEqual(len(original_quotes),1)
        original_ids=set(run.tasks.values_list('pk',flat=True))
        run.status='running';run.worker_id='old-owner'
        run.plan={**run.plan,'dispatch_policy':'fair_carrier_rounds_v1'};run.save()
        owner=WorkerHeartbeat.objects.create(id='old-owner',pid=999999,host=socket.gethostname(),status='collecting')
        with patch('desk.services.execution.os.kill',side_effect=ProcessLookupError):recover_workers()
        run.refresh_from_db();completed.refresh_from_db();pending.refresh_from_db();owner.refresh_from_db()
        self.assertEqual((run.status,completed.status,pending.status),('retry_wait','ok','queued'))
        self.assertFalse(run.stop_requested);self.assertEqual(owner.status,'stopped')
        process=ProtocolProcess([{'origin':'DEL','destination':'BOM','travelDate':str(pending.travel_date)}])
        with patch('desk.services.execution.subprocess.Popen',return_value=process) as child:
            self.assertTrue(run_collection(run,'new-owner'));child.assert_called_once()
        run.refresh_from_db();completed.refresh_from_db();pending.refresh_from_db()
        self.assertEqual(run.status,'complete')
        self.assertEqual(run.worker_id,'new-owner')
        self.assertEqual((completed.attempt_count,pending.attempt_count),(1,1))
        self.assertEqual(set(run.tasks.values_list('pk',flat=True)),original_ids)
        self.assertTrue(original_quotes<=set(Quote.objects.values_list('pk',flat=True)))
        transition=run.plan['dispatch_transitions'][-1]
        self.assertEqual(transition['previous_policy'],'fair_carrier_rounds_v1')
        self.assertEqual(transition['applies_to_pending_task_ids'],[pending.pk])

    def test_incomplete_site_and_capture_failures_receive_bounded_rechecks(self):
        for cause in ['SITE_INCOMPLETE','EVIDENCE_CAPTURE_FAILED','SESSION_NOT_READY',
                'BOOKING_WIDGET_UNAVAILABLE','BROWSER_DISCONNECTED','RESULTS_UNVERIFIED']:
            with self.subTest(cause=cause):
                run=create_run({'sources':['airindia'],'routes':['DEL-BOM'],'windows':[7]})
                task=run.tasks.get()
                finish_task(task,{'status':'failed','cause':{'code':cause,'detail':'temporary site failure'}},run)
                task.refresh_from_db()
                self.assertEqual(task.status,'retry_wait')
                self.assertIsNotNone(task.next_retry_at)

    def test_airindia_generic_navigation_timeout_respects_recheck_delay_and_limit(self):
        for enabled, limit, expected in [(True, 2, 'retry_wait'), (True, 1, 'failed'), (False, 2, 'failed')]:
            with self.subTest(enabled=enabled, limit=limit):
                run=create_run({'sources':['airindia'],'routes':['BOM-MAA'],'windows':[7],
                    'auto_retry':enabled,'max_attempts':limit,'retry_delay':300})
                task=run.tasks.get(); original_date=task.travel_date
                finish_task(task,{'status':'failed','cause':{'code':'TIMEOUT',
                    'detail':'page.goto: Timeout 45000ms exceeded while navigating to https://www.airindia.com/'}},run)
                task.refresh_from_db()
                self.assertEqual(task.status,expected)
                self.assertEqual(task.travel_date,original_date)
                self.assertEqual(task.attempt_count,1)
                self.assertEqual(task.attempts.get().cause_code,'TIMEOUT')
                self.assertEqual(task.attempts.get().status,'failed')
                if expected=='retry_wait':
                    self.assertGreaterEqual((task.next_retry_at-task.finished_at).total_seconds(),300)
                else:self.assertIsNone(task.next_retry_at)
                self.assertEqual(Source.objects.get(pk='airindia').paused_reason,'')

    def test_repeated_rechecks_use_the_configured_fixed_delay_and_keep_attempt_limit(self):
        from datetime import timedelta
        from desk.services.execution import begin_attempt
        run=create_run({'sources':['indigo'],'routes':['DEL-BOM'],'windows':[7],
            'auto_retry':True,'max_attempts':3,'retry_delay':300})
        task=run.tasks.get(); started=timezone.now()
        for number in range(1,4):
            clock=started+timedelta(seconds=(number-1)*300)
            with patch('desk.services.execution.timezone.now',return_value=clock):
                begin_attempt(task)
                finish_task(task,{'status':'failed','cause':{'code':'SITE_NETWORK_FAILURE',
                    'detail':'Transient flight-search transport failure'}},run)
            task.refresh_from_db()
            self.assertEqual(task.attempt_count,number)
            self.assertEqual(task.attempts.filter(status='failed').count(),number)
            self.assertEqual(task.status,'retry_wait' if number<3 else 'failed')
            self.assertEqual(task.next_retry_at,clock+timedelta(seconds=300) if number<3 else None)

    def test_unrendered_results_get_only_the_configured_headless_recheck(self):
        for auto_retry, max_attempts, status in [(True, 2, 'retry_wait'), (True, 1, 'failed'), (False, 2, 'failed')]:
            with self.subTest(auto_retry=auto_retry, max_attempts=max_attempts):
                run=create_run({'sources':['airindia'],'routes':['DEL-BOM'],'windows':[7],
                    'browser_mode':'headless','auto_retry':auto_retry,'max_attempts':max_attempts})
                task=run.tasks.get(); original_date=task.travel_date
                finish_task(task,{'status':'failed','cause':{'code':'RESULTS_NOT_RENDERED',
                    'detail':'Booking app did not initialize'}},run)
                task.refresh_from_db()
                self.assertEqual(task.status,status)
                self.assertEqual(task.travel_date,original_date)
                self.assertEqual(task.run.browser_mode,'headless')
                self.assertEqual(task.attempt_count,1)
                self.assertEqual(task.attempts.get().cause_code,'RESULTS_NOT_RENDERED')
                self.assertEqual(bool(task.next_retry_at),status=='retry_wait')
                self.assertEqual(Source.objects.get(pk='airindia').paused_reason,'')

    def test_akasa_market_outage_uses_configured_recheck_limits(self):
        for enabled, limit, expected in [(True, 2, 'retry_wait'), (True, 1, 'failed'), (False, 2, 'failed')]:
            with self.subTest(enabled=enabled, limit=limit):
                run=create_run({'sources':['akasa'],'routes':['DEL-BLR'],'windows':[15],
                    'auto_retry':enabled,'max_attempts':limit})
                task=run.tasks.get(); original_date=task.travel_date
                finish_task(task,{'status':'failed','cause':{'code':'MARKETS_UNAVAILABLE',
                    'detail':'Airline markets endpoint returned HTTP 503'}},run)
                task.refresh_from_db()
                self.assertEqual(task.status,expected)
                self.assertEqual(task.travel_date,original_date)
                self.assertEqual(task.attempts.get().cause_code,'MARKETS_UNAVAILABLE')
                self.assertEqual(bool(task.next_retry_at),expected=='retry_wait')
                if task.next_retry_at:
                    self.assertGreaterEqual((task.next_retry_at-task.finished_at).total_seconds(),run.retry_delay)
                self.assertEqual(Source.objects.get(pk='akasa').paused_reason,'')

    def test_manual_market_outage_recheck_preserves_original_failure_and_exact_query(self):
        run=create_run({'sources':['akasa'],'routes':['DEL-BLR'],'windows':[15],'auto_retry':False})
        task=run.tasks.get()
        finish_task(task,{'status':'failed','cause':{'code':'MARKETS_UNAVAILABLE',
            'detail':'Airline markets endpoint returned HTTP 503'}},run)
        run.status='partial';run.save()
        recheck=retry_run(run,task_id=task.pk)
        repeated=recheck.tasks.get();task.refresh_from_db()
        self.assertEqual(task.status,'failed')
        self.assertEqual(task.attempt_count,1)
        self.assertEqual(recheck.retry_of_id,run.pk)
        self.assertEqual((repeated.source_id,repeated.route_id,repeated.travel_date,repeated.window),
            (task.source_id,task.route_id,task.travel_date,task.window))

    def test_recheck_metadata_preserves_selected_exact_queries_without_a_new_cross_product(self):
        original=create_run({'sources':['airindia','akasa'],'routes':['DEL-BOM','DEL-BLR'],
            'windows':[1,7],'auto_retry':False})
        original.tasks.update(status='skipped',cause_code='BATCH_STOPPED')
        selected=[original.tasks.get(source_id='akasa',route__destination='BOM',window=1),
            original.tasks.get(source_id='akasa',route__destination='BLR',window=7)]
        original.tasks.filter(pk__in=[t.pk for t in selected]).update(status='failed',cause_code='MARKETS_UNAVAILABLE')
        original.status='partial'
        original.plan={**original.plan,'dispatch_policy':'route_airline_waves_v2','wave_size':2,
            'dispatch_transitions':[{'applies_to_pending_task_ids':[selected[0].pk]}]}
        original.save()
        recheck=retry_run(original)
        self.assertEqual(recheck.tasks.count(),2)
        self.assertEqual(recheck.plan['sources'],['akasa'])
        self.assertEqual(len(recheck.plan['exact_queries']),2)
        self.assertNotIn('dispatch_transitions',recheck.plan)
        self.assertNotIn('wave_size',recheck.plan)
        self.assertEqual({q['original_task_id'] for q in recheck.plan['exact_queries']},{t.pk for t in selected})
        original.refresh_from_db()
        self.assertEqual(original.plan['sources'],['airindia','akasa'])

    def test_calendar_recheck_cannot_resume_a_denied_airline(self):
        for paused,expected in [('', 'retry_wait'), ('ACCESS_DENIED', 'failed')]:
            with self.subTest(paused=paused):
                Source.objects.filter(pk='indigo').update(paused_reason=paused)
                run=create_run({'sources':['indigo'],'routes':['BLR-DEL'],'windows':[45]})
                task=run.tasks.get()
                finish_task(task,{'status':'failed','cause':{'code':'CALENDAR_NAVIGATION_FAILED',
                    'detail':'Calendar closed before its month heading was read'}},run)
                task.refresh_from_db()
                self.assertEqual(task.status,expected)
                self.assertEqual(bool(task.next_retry_at),not paused)
                self.assertEqual(Source.objects.get(pk='indigo').paused_reason,paused)

    def test_visible_mode_is_sent_to_each_original_collector(self):
        for source in Source.objects.filter(kind='airline'):
            with self.subTest(source=source.slug):
                run=create_run({'sources':[source.slug],'routes':['DEL-BOM'],
                    'windows':[7],'browser_mode':'headed','auto_retry':False})
                task=run.tasks.get()
                process=ProtocolProcess([{'origin':'DEL','destination':'BOM',
                    'travelDate':str(task.travel_date)}])
                # Keep the sent plan available after process_source closes stdin.
                sent=[]
                process.stdin.close=lambda: sent.append(json.loads(process.stdin.getvalue()))
                with patch('desk.services.execution.subprocess.Popen',return_value=process) as child:
                    process_source(run.pk,source.slug,[task.pk])
                self.assertEqual(sent[0]['source'],source.slug)
                self.assertEqual(sent[0]['mode'],'headed')
                self.assertEqual(child.call_args.kwargs['env']['INDIGO_CHROME_PATH'],str(self.browser))

    def test_real_collector_denial_stays_paused_when_automatic_recovery_is_disabled(self):
        Source.objects.filter(pk='airindia').update(auto_recover=False)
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

    def test_actual_dispatcher_waits_for_both_agents_across_all_25_queries(self):
        sources=['airindia','spicejet','akasa','express','indigo']
        run=create_run({'sources':sources,'routes':['DEL-BOM','DEL-BLR','DEL-CCU','BOM-BLR','BOM-MAA'],
            'windows':[7],'auto_retry':False})
        trace=[];lock=threading.Lock();active=0;peak=0
        first_pair=threading.Barrier(2)
        def collect(run_id,source,ids,agent_id=None):
            nonlocal active,peak
            close_old_connections()
            task=run.tasks.get(pk=ids[0])
            with lock:
                active+=1;peak=max(peak,active)
                entry={'source':source,'route':task.route_id,'start':time.monotonic(),'agent':agent_id}
                trace.append(entry)
                first=len(trace)<=2
            try:
                if first:first_pair.wait(timeout=3)
                # The fast SpiceJet worker must wait for the slow Air India peer.
                time.sleep(0.3 if source=='airindia' else 0.02)
                run.tasks.filter(pk=task.pk).update(status='empty',evidence_verified=True)
            finally:
                with lock:entry['end']=time.monotonic();active-=1
                close_old_connections()
        with patch('desk.services.execution.collection_capacity',return_value={'source_workers':5,'max_agents':3}), \
                patch('desk.services.execution.source_ready_at',return_value=None), \
                patch('desk.services.execution.process_source',side_effect=collect):
            self.assertTrue(run_collection(run,'rolling-test'))
        self.assertEqual(peak,2)
        self.assertEqual(len(trace),25)
        self.assertEqual(len({(t['route'],t['source']) for t in trace}),25)
        first=sorted(trace[:2],key=lambda item:item['agent'])
        self.assertEqual([(t['agent'],t['source']) for t in first],[(1,'airindia'),(2,'spicejet')])
        for offset in range(2,len(trace),2):
            previous=trace[offset-2:offset]
            following=trace[offset:offset+2]
            self.assertGreaterEqual(min(t['start'] for t in following),max(t['end'] for t in previous))
        self.assertEqual({t['source'] for t in trace[2:4]},{'akasa','express'})
        assignments=list(run.events.filter(stage='agent_assigned').order_by('id').values_list(
            'task__route_id','task__source_id'))
        for source in sources:
            expected=list(run.tasks.filter(source_id=source).order_by('pk').values_list('route_id',flat=True))
            self.assertEqual([route for route,s in assignments if s==source],expected)
        for source in sources:
            own=[t for t in trace if t['source']==source]
            for before,after in zip(own,own[1:]):self.assertGreaterEqual(after['start'],before['end'])
        run.refresh_from_db()
        self.assertEqual(run.status,'complete')
        self.assertEqual(run.plan['dispatch_policy'],'paired_airline_rotation_v5')
        self.assertEqual(run.plan['wave_size'],2)
        self.assertEqual(run.plan['agent_limit'],2)
        self.assertEqual(run.plan['airline_rotation_order'],sources)

    def test_all_airlines_45_dates_use_nine_route_turns_each(self):
        from desk.services.catalog import ROUTES
        sources=['airindia','spicejet','akasa','express','indigo']
        run=create_run({'sources':sources,'routes':ROUTES,'windows':[1,7,15,30,45],
            'auto_retry':False})
        trace=[];lock=threading.Lock();active=0;peak=0
        def collect(run_id,source,ids,agent_id=None):
            nonlocal active,peak
            close_old_connections()
            with lock:
                active+=1;peak=max(peak,active);trace.append((source,list(ids)))
            try:
                time.sleep(0.005)
                run.tasks.filter(pk__in=ids).update(status='empty',evidence_verified=True)
            finally:
                with lock:active-=1
                close_old_connections()
        with patch('desk.services.execution.collection_capacity',return_value={'source_workers':2,'max_agents':2}), \
                patch('desk.services.execution.source_ready_at',return_value=None), \
                patch('desk.services.execution.process_source',side_effect=collect):
            self.assertTrue(run_collection(run,'route-batch-test'))
        self.assertLessEqual(peak,2)
        self.assertEqual(len(trace),45)
        ids=[pk for source,group in trace for pk in group]
        self.assertEqual(len(ids),225)
        self.assertEqual(set(ids),set(run.tasks.values_list('pk',flat=True)))
        for source in sources:
            self.assertEqual(len([group for carrier,group in trace if carrier==source]),9)
        for source,group in trace:
            tasks=list(run.tasks.filter(pk__in=group).order_by('travel_date'))
            self.assertEqual(len(tasks),5)
            self.assertEqual(len({task.route_id for task in tasks}),1)
            self.assertEqual([task.window for task in tasks],[1,7,15,30,45])
            self.assertEqual(group,[task.pk for task in tasks])
        run.refresh_from_db()
        self.assertEqual(run.status,'complete')
        self.assertEqual(run.plan['indigo_collection'],'route_date_edits_v1')
        self.assertEqual(run.plan['airline_collection'],'route_date_edits_v1')

    def test_indigo_route_turn_leaves_completed_dates_and_future_retries_untouched(self):
        from datetime import timedelta
        run=create_run({'sources':['indigo'],'routes':['DEL-BOM'],'windows':[1,7,15,30],
            'auto_retry':False})
        complete,future,*pending=list(run.tasks.order_by('travel_date'))
        run.tasks.filter(pk=complete.pk).update(status='ok',evidence_verified=True)
        until=timezone.now()+timedelta(seconds=300)
        run.tasks.filter(pk=future.pk).update(status='retry_wait',next_retry_at=until)
        trace=[]
        def collect(run_id,source,ids,agent_id=None):
            close_old_connections();trace.append(list(ids))
            run.tasks.filter(pk__in=ids).update(status='empty',evidence_verified=True)
            close_old_connections()
        with patch('desk.services.execution.collection_capacity',return_value={'source_workers':1,'max_agents':1}), \
                patch('desk.services.execution.source_ready_at',return_value=None), \
                patch('desk.services.execution.process_source',side_effect=collect):
            self.assertTrue(run_collection(run,'route-pending-test'))
        self.assertEqual(trace,[[task.pk for task in pending]])
        complete.refresh_from_db();future.refresh_from_db()
        self.assertEqual(complete.status,'ok');self.assertEqual(complete.attempt_count,0)
        self.assertEqual(future.status,'retry_wait');self.assertEqual(future.next_retry_at,until)

    def _assert_unsubmitted_route_tail_survives_denial(self,source_slug):
        from datetime import timedelta
        from desk.models import Attempt
        run=create_run({'sources':[source_slug],'routes':['BOM-MAA'],'windows':[1,7,15,30,45]})
        tasks=list(run.tasks.order_by('travel_date'))
        queries=[{'origin':'BOM','destination':'MAA','travelDate':str(task.travel_date)} for task in tasks]
        held=[{**query,'status':'running','stage':None,'attempt':0,'worker':1} for query in queries]
        skip=lambda query:{**query,'status':'skipped','stage':None,
            'cause':{'code':'BATCH_STOPPED','detail':'Not submitted after ACCESS_DENIED'}}
        empty=lambda query:{**query,'status':'empty','stage':'complete','evidenceVerified':True}
        # The route child reports unsubmitted skips before it finishes writing
        # and independently verifying the denied date's terminal result.
        messages=[{'type':'snapshot','tasks':held},
            {'type':'snapshot','tasks':[empty(queries[0]),
                {**queries[1],'status':'running','stage':'search_submitted'},
                *[skip(query) for query in queries[2:]]]},
            {'type':'snapshot','status':'blocked','tasks':[empty(queries[0]),
                {**queries[1],'status':'blocked','stage':'search_submitted',
                    'cause':{'code':'ACCESS_DENIED','detail':'Flight-search HTTP 403'}},
                *[skip(query) for query in queries[2:]]]}]
        clock=timezone.now()
        with patch('desk.services.execution.source_ready_at',return_value=None), \
                patch('desk.services.recovery.timezone.now',return_value=clock), \
                patch('desk.services.execution.subprocess.Popen',return_value=ProtocolProcess(queries,messages)):
            run_collection(run,'route-denial-owner')
        run.refresh_from_db()
        self.assertEqual(run.status,'retry_wait')
        state=Source.objects.get(pk=source_slug)
        self.assertEqual(state.recovery_probe_task_id,tasks[1].pk)
        self.assertEqual(state.recovery_next_at,clock+timedelta(seconds=300))
        self.assertEqual(run.tasks.filter(status='retry_wait').count(),4)
        for task in run.tasks.filter(pk__in=[task.pk for task in tasks[2:]]):
            self.assertEqual(task.attempt_count,0,'Opening the route browser must not count all later dates as attempted')
            self.assertFalse(task.attempts.exists())
            self.assertFalse(task.verification['submission']['started'])
            self.assertEqual(task.next_retry_at,state.recovery_next_at)
        self.assertEqual(Attempt.objects.filter(task__run=run,status='blocked').count(),1)
        def completed(group):
            return ProtocolProcess(group,[{'type':'snapshot','tasks':[
                {**query,'status':'running','stage':'search_submitted'} for query in group]},
                {'type':'snapshot','status':'complete','tasks':[empty(query) for query in group]}])
        with patch('desk.services.execution.source_ready_at',return_value=None), \
                patch('desk.services.recovery.timezone.now',return_value=clock+timedelta(seconds=300)), \
                patch('desk.services.execution.subprocess.Popen',side_effect=[completed([queries[1]]),completed(queries[2:])]) as browser:
            run_collection(run,'route-recovery-owner')
        run.refresh_from_db()
        self.assertEqual(browser.call_count,2,'One verified probe must precede the three remaining route dates')
        self.assertEqual(run.status,'complete')
        self.assertEqual(run.tasks.filter(status='empty',evidence_verified=True).count(),5)
        self.assertEqual(Source.objects.get(pk=source_slug).paused_reason,'')
        self.assertEqual(Attempt.objects.filter(task__run=run).count(),6)
        self.assertEqual(tasks[1].attempts.get(number=1).status,'blocked','Recovery must preserve the original failure')

    def test_all_airlines_preserve_unsubmitted_route_dates_through_denial_and_single_probe(self):
        for source_slug in ['airindia','express','akasa','spicejet','indigo']:
            with self.subTest(source=source_slug):
                self._assert_unsubmitted_route_tail_survives_denial(source_slug)

    def test_cancelled_run_does_not_requeue_unsubmitted_indigo_dates(self):
        run=create_run({'sources':['indigo'],'routes':['DEL-BOM'],'windows':[7]})
        task=run.tasks.select_related('source','route','run').get()
        Run.objects.filter(pk=run.pk).update(stop_requested=True,status='cancelled')
        finish_task(task,{'status':'skipped','stage':None,'cause':{
            'code':'BATCH_STOPPED','detail':'Not submitted after ACCESS_DENIED'}},run)
        task.refresh_from_db()
        self.assertEqual(task.status,'skipped')
        self.assertEqual(task.attempt_count,0)
        self.assertIsNone(task.next_retry_at)
        self.assertFalse(task.attempts.exists())

    def test_unexpected_indigo_route_child_failure_finishes_every_assigned_date(self):
        run=create_run({'sources':['indigo'],'routes':['DEL-BOM'],'windows':[1,7,15],
            'auto_retry':False})
        with patch('desk.services.execution.collection_capacity',return_value={'source_workers':1,'max_agents':1}), \
                patch('desk.services.execution.source_ready_at',return_value=None), \
                patch('desk.services.execution.process_source',side_effect=RuntimeError('Route child failed')):
            self.assertTrue(run_collection(run,'route-failed-test'))
        self.assertEqual(run.tasks.filter(status='failed',cause_code='WORKER_ERROR').count(),3)
        self.assertEqual(run.tasks.filter(attempt_count=1).count(),3)

    def test_cancelling_route_reservations_does_not_invent_attempts_for_later_dates(self):
        for source_slug in ['airindia','express','akasa','spicejet','indigo']:
            with self.subTest(source=source_slug):
                run=create_run({'sources':[source_slug],'routes':['DEL-BOM'],
                    'windows':[1,7,15],'auto_retry':False})
                tasks=list(run.tasks.order_by('travel_date'))
                queries=[{'origin':'DEL','destination':'BOM','travelDate':str(task.travel_date)} for task in tasks]
                reserved=[{**q,'status':'running','stage':None,'attempt':0} for q in queries]
                class CancelledRouteProcess(ProtocolProcess):
                    def wait(self,timeout=None):
                        Run.objects.filter(pk=run.pk).update(stop_requested=True)
                        return 0
                child=CancelledRouteProcess(queries,[{'type':'snapshot','tasks':reserved},
                    {'type':'snapshot','tasks':[{**reserved[0],'stage':'search_submitted','attempt':1},*reserved[1:]]}])
                with patch('desk.services.execution.source_ready_at',return_value=None), \
                        patch('desk.services.execution.subprocess.Popen',return_value=child):
                    process_source(run.pk,source_slug,[task.pk for task in tasks])
                self.assertEqual(run.tasks.filter(status='cancelled').count(),3)
                self.assertEqual(run.tasks.get(pk=tasks[0].pk).attempt_count,1)
                for task in run.tasks.filter(pk__in=[t.pk for t in tasks[1:]]):
                    self.assertEqual(task.attempt_count,0)
                    self.assertFalse(task.attempts.exists())
                    self.assertFalse(task.verification['submission']['started'])

    def test_unsubmitted_dates_after_transient_failure_retry_without_false_attempts(self):
        from datetime import timedelta
        for source_slug in ['airindia','express','akasa','spicejet','indigo']:
            with self.subTest(source=source_slug):
                run=create_run({'sources':[source_slug],'routes':['DEL-BOM'],
                    'windows':[1,7,15],'auto_retry':True,'retry_delay':300})
                tasks=list(run.tasks.select_related('source','route','run').order_by('travel_date'))
                clock=timezone.now()
                with patch('desk.services.execution.timezone.now',return_value=clock):
                    finish_task(tasks[0],{'status':'failed','cause':{
                        'code':'SITE_UNAVAILABLE','detail':'Gateway HTTP 504'}},run)
                    for task in tasks[1:]:
                        finish_task(task,{'status':'skipped','stage':None,'cause':{
                            'code':'BATCH_STOPPED','detail':'Not submitted after SITE_UNAVAILABLE'}},run)
                for task in tasks[1:]:
                    task.refresh_from_db()
                    self.assertEqual(task.status,'retry_wait')
                    self.assertEqual(task.next_retry_at,clock+timedelta(seconds=300))
                    self.assertEqual(task.attempt_count,0)
                    self.assertFalse(task.attempts.exists())
                    self.assertFalse(task.verification['submission']['started'])

    def test_explicit_cancelled_route_tails_never_create_a_browser_attempt(self):
        for source in ['airindia','express','akasa','spicejet','indigo']:
            for code,reason in [('BATCH_STOPPED','USER_CANCELLED'),('USER_STOP','USER_STOP')]:
                with self.subTest(source=source,reason=reason):
                    run=create_run({'sources':[source],'routes':['DEL-BOM'],'windows':[7]})
                    task=run.tasks.select_related('source','route','run').get()
                    task.stage='route_wait';task.save()
                    finish_task(task,{'status':'skipped','stage':None,'attempt':0,
                        'cause':{'code':code,'detail':f'Not submitted after {reason}'}},run)
                    task.refresh_from_db()
                    self.assertEqual(task.status,'skipped')
                    self.assertEqual(task.attempt_count,0)
                    self.assertFalse(task.attempts.exists())
                    self.assertTrue(task.verification['submission']['cancelled_before_start'])
                    self.assertIsNone(task.next_retry_at)

    def test_transient_retry_is_not_repeated_inside_first_route_airline_pass(self):
        run=create_run({'sources':['airindia','akasa','spicejet'],
            'routes':['DEL-BOM','DEL-BLR'],'windows':[7],
            'auto_retry':True,'max_attempts':2,'retry_delay':120})
        started=[]
        def collect(run_id,source,ids,agent_id=None):
            close_old_connections()
            task=run.tasks.select_related('source','route','run').get(pk=ids[0])
            started.append(task.pk)
            item=({'status':'failed','cause':{'code':'SITE_NETWORK_FAILURE','detail':'Transient test outage'}}
                if task.pk==first else {'status':'empty','evidenceVerified':True})
            finish_task(task,item,task.run)
            close_old_connections()
        first=run.tasks.order_by('pk').first().pk
        with patch('desk.services.execution.collection_capacity',return_value={'source_workers':1,'max_agents':2}), \
                patch('desk.services.execution.source_ready_at',return_value=None), \
                patch('desk.services.execution.process_source',side_effect=collect):
            self.assertTrue(run_collection(run,'deferred-retry-test'))
        run.refresh_from_db()
        self.assertEqual(run.status,'retry_wait')
        self.assertEqual(len(started),6)
        self.assertEqual(len(set(started)),6)
        self.assertEqual(run.tasks.get(pk=first).attempt_count,1)
        self.assertEqual(run.tasks.get(pk=first).status,'retry_wait')
        self.assertEqual(run.tasks.filter(status='empty').count(),5)

    def test_resumed_sparse_run_retains_planned_route_and_date_order(self):
        run=create_run({'sources':['airindia','akasa'],'routes':['DEL-BOM','DEL-BLR'],
            'windows':[1,7,15],'auto_retry':False})
        # First carrier already completed the middle date: sorting remaining
        # tasks by primary key alone would incorrectly move that date last.
        run.tasks.filter(source_id='airindia',window=7).update(status='empty',evidence_verified=True)
        seen=[]
        def collect(run_id,source,ids,agent_id=None):
            close_old_connections()
            for task in sorted(run.tasks.select_related('route').filter(pk__in=ids),key=lambda t:ids.index(t.pk)):
                seen.append((f'{task.route.origin}-{task.route.destination}',task.window,source))
                run.tasks.filter(pk=task.pk).update(status='empty',evidence_verified=True)
            close_old_connections()
        with patch('desk.services.execution.collection_capacity',return_value={'source_workers':1,'max_agents':2}), \
                patch('desk.services.execution.source_ready_at',return_value=None), \
                patch('desk.services.execution.process_source',side_effect=collect):
            run_collection(run,'sparse-resume-test')
        for source in ['akasa','airindia']:
            self.assertEqual([(route,window) for route,window,s in seen if s==source],
                [(route,window) for route in ['DEL-BOM','DEL-BLR'] for window in [1,7,15]
                    if not(source=='airindia' and window==7)])

    def test_launch_spacing_does_not_add_another_full_gap_after_long_search(self):
        from datetime import timedelta
        from desk.services.execution import source_ready_at
        source=Source.objects.get(pk='akasa');now=timezone.now()
        source.min_interval=20;source.last_started_at=now-timedelta(seconds=30)
        source.last_finished_at=now-timedelta(seconds=1)
        self.assertLessEqual(source_ready_at(source),now)

    def test_midnight_rollover_keeps_overnight_t1_tasks_and_express_uses_source_spacing(self):
        from datetime import datetime, timedelta
        from zoneinfo import ZoneInfo
        from desk.services.execution import process_source
        ist = ZoneInfo('Asia/Kolkata')
        created = datetime(2026, 12, 12, 23, 40, tzinfo=ist)
        after_midnight = datetime(2026, 12, 13, 0, 5, tzinfo=ist)
        run = create_run({'sources': ['express'], 'routes': ['DEL-BOM'], 'windows': [1],
            'auto_retry': True, 'max_attempts': 2, 'retry_delay': 300}, now=created)
        task = run.tasks.select_related('route', 'source', 'run').get()
        self.assertEqual(str(task.travel_date), '2026-12-13')
        Source.objects.filter(pk='express').update(min_interval=30)
        captured = {}
        class DummyProcess:
            pid = 999999
            def __init__(self, payload):
                self.stdout = iter([json.dumps({'type': 'snapshot', 'status': 'complete', 'tasks': [{
                    **payload['tasks'][0], 'status': 'empty', 'evidenceVerified': True,
                    'collectedAt': after_midnight.isoformat(), 'fares': []}]}) + '\n'])
                self.stdin = self
                self.returncode = 0
            def write(self, data): captured['config'] = json.loads(data)
            def flush(self): pass
            def close(self): pass
            def poll(self): return 0
            def wait(self, timeout=None): return 0
        with patch('desk.services.execution.timezone.now', return_value=after_midnight), \
                patch('desk.services.planning.timezone.now', return_value=after_midnight), \
                patch('desk.services.execution.timezone.localdate', return_value=after_midnight.date()), \
                patch('desk.services.execution.source_ready_at', return_value=None), \
                patch('desk.services.execution.routed_environment', return_value=({}, None)), \
                patch('desk.services.execution.subprocess.Popen', side_effect=lambda *a, **kw: DummyProcess(captured.get('last', {}))) as popen:
            # Capture stdin payload directly from a StringIO-like wrapper.
            configs = []
            class CapturePopen:
                pid = 999999
                def __init__(self, *a, **kw):
                    self._buf = ''
                    self.stdout = []
                    self.returncode = 0
                @property
                def stdin(self): return self
                def write(self, data): self._buf += data
                def flush(self):
                    cfg = json.loads(self._buf)
                    configs.append(cfg)
                    self.stdout = iter([json.dumps({'type': 'snapshot', 'status': 'complete', 'tasks': [{
                        **cfg['tasks'][0], 'status': 'empty', 'evidenceVerified': True,
                        'collectedAt': after_midnight.isoformat(), 'fares': []}]}) + '\n'])
                def close(self): pass
                def poll(self): return 0
                def wait(self, timeout=None): return 0
            popen.side_effect = CapturePopen
            process_source(run.pk, 'express', [task.pk])
        task.refresh_from_db()
        self.assertEqual(task.status, 'empty')
        self.assertEqual(task.cause_code, '')
        self.assertEqual(configs[0]['dateSearchIntervalMs'], 30000)

    def test_newly_registered_transient_causes_schedule_bounded_rechecks(self):
        for cause in ['FORM_UNCONFIRMED', 'WORKER_RESULT_UNAVAILABLE', 'SEARCH_ERROR']:
            with self.subTest(cause=cause):
                run = create_run({'sources': ['akasa'], 'routes': ['DEL-BOM'], 'windows': [7]})
                task = run.tasks.get()
                finish_task(task, {'status': 'failed', 'cause': {'code': cause, 'detail': 'temporary failure'}}, run)
                task.refresh_from_db()
                self.assertEqual(task.status, 'retry_wait')
                self.assertIsNotNone(task.next_retry_at)
