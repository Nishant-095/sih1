from datetime import timedelta
from unittest.mock import patch
import threading
from django.test import TestCase, TransactionTestCase
from django.db import close_old_connections
from django.utils import timezone
from desk.models import Source, Run, Task, Attempt, Event
from desk.services.catalog import bootstrap
from desk.services.planning import create_run
from desk.services.execution import finish_task, begin_attempt, run_collection, process_source
from desk.services.recovery import (prepare_access_recoveries, probe_allowed,
    cooldown_seconds, resume_source_work, defer_pending)


class AccessRecoveryTests(TestCase):
    def setUp(self):
        bootstrap()
        self.now=timezone.now()

    def blocked(self, source='indigo', windows=None):
        run=create_run({'sources':[source],'routes':['DEL-BOM'],'windows':windows or [7,15],
            'auto_retry':False,'max_attempts':1})
        Run.objects.filter(pk=run.pk).update(status='running')
        run.refresh_from_db()
        task=run.tasks.select_related('source','route','run').first()
        with patch('desk.services.recovery.timezone.now',return_value=self.now):
            finish_task(task,{'status':'blocked','cause':{'code':'ACCESS_DENIED','detail':'Test HTTP 403'}},run)
        return run,task,Source.objects.get(pk=source)

    def test_all_five_airlines_schedule_exactly_five_minutes_without_manual_resume(self):
        for source in ['akasa','airindia','indigo','express','spicejet']:
            with self.subTest(source=source):
                run,task,state=self.blocked(source)
                task.refresh_from_db()
                self.assertTrue(state.auto_recover)
                self.assertEqual(state.recovery_next_at,self.now+timedelta(seconds=300))
                self.assertEqual(state.recovery_probe_task_id,task.pk)
                self.assertEqual(task.status,'retry_wait')
                self.assertEqual(task.attempts.get().status,'blocked')
                self.assertFalse(probe_allowed(state,task,self.now+timedelta(seconds=299)))
                self.assertTrue(probe_allowed(state,task,self.now+timedelta(seconds=300)))
                self.assertEqual(run.tasks.filter(status='retry_wait').count(),2)

    def test_failed_checks_keep_five_minute_waits_beyond_normal_attempt_limit(self):
        run,task,state=self.blocked()
        for number in range(2,5):
            self.now=state.recovery_next_at
            with patch('desk.services.recovery.timezone.now',return_value=self.now):
                task.refresh_from_db();begin_attempt(task)
                finish_task(task,{'status':'blocked','cause':{'code':'ACCESS_DENIED'}},run)
            state.refresh_from_db();task.refresh_from_db()
            self.assertEqual(task.attempt_count,number)
            self.assertEqual(task.status,'retry_wait')
            self.assertEqual(state.recovery_next_at,self.now+timedelta(seconds=300))
        self.assertEqual(task.attempts.filter(status='blocked').count(),4)
        self.assertEqual(cooldown_seconds(100),300)
        self.assertEqual(cooldown_seconds(1,900),900)

    def test_airline_retry_after_delays_the_probe_and_unsubmitted_queue(self):
        run=create_run({'sources':['indigo'],'routes':['DEL-BOM'],'windows':[7,15],
            'auto_retry':False,'max_attempts':1})
        Run.objects.filter(pk=run.pk).update(status='running');run.refresh_from_db()
        task=run.tasks.select_related('source','route','run').first()
        with patch('desk.services.recovery.timezone.now',return_value=self.now):
            finish_task(task,{'status':'blocked','cause':{'code':'RATE_LIMITED',
                'detail':'IndiGo HTTP 429','retryAfterSeconds':900}},run)
        state=Source.objects.get(pk='indigo');task.refresh_from_db()
        self.assertEqual(state.recovery_next_at,self.now+timedelta(seconds=900))
        self.assertFalse(probe_allowed(state,task,self.now+timedelta(seconds=300)))
        self.assertTrue(probe_allowed(state,task,self.now+timedelta(seconds=900)))
        self.assertEqual(set(run.tasks.values_list('next_retry_at',flat=True)),
            {self.now+timedelta(seconds=900)})
        self.assertEqual(task.attempts.get().status,'blocked')

    def test_only_verified_probe_reopens_access_and_releases_pending_queries(self):
        run,task,state=self.blocked()
        first_attempt=dict(task.attempts.get().__dict__)
        with patch('desk.services.recovery.timezone.now',return_value=self.now+timedelta(seconds=300)):
            begin_attempt(task)
            finish_task(task,{'status':'empty','evidenceVerified':True},run)
        state.refresh_from_db();task.refresh_from_db()
        self.assertEqual(state.paused_reason,'')
        self.assertIsNone(state.recovery_next_at)
        self.assertEqual(state.recovery_failures,0)
        self.assertEqual(task.status,'empty')
        self.assertEqual(run.tasks.exclude(pk=task.pk).get().status,'queued')
        first=task.attempts.get(number=1)
        self.assertEqual(first.status,first_attempt['status'])
        self.assertEqual(first.cause_code,first_attempt['cause_code'])
        self.assertTrue(Event.objects.filter(task=task,stage='access_restored').exists())

    def test_unverified_or_network_failed_probe_never_declares_access_restored(self):
        run,task,state=self.blocked()
        with patch('desk.services.recovery.timezone.now',return_value=self.now+timedelta(seconds=300)):
            begin_attempt(task)
            finish_task(task,{'status':'ok','evidenceVerified':False},run)
        state.refresh_from_db();task.refresh_from_db()
        self.assertEqual(state.paused_reason,'ACCESS_DENIED')
        self.assertEqual(task.status,'retry_wait')
        self.assertEqual(state.recovery_next_at,self.now+timedelta(seconds=600))

    def test_stale_dispatcher_cannot_defer_queue_after_probe_restores_access(self):
        run,task,stale_state=self.blocked()
        with patch('desk.services.recovery.timezone.now',return_value=self.now+timedelta(seconds=300)):
            begin_attempt(task)
            finish_task(task,{'status':'empty','evidenceVerified':True},run)
        # The dispatcher fetched this source before the collector's transaction
        # released the queue, then reached defer_pending after that commit.
        defer_pending(stale_state,run.pk)
        self.assertEqual(run.tasks.exclude(pk=task.pk).get().status,'queued')
        self.assertFalse(run.tasks.filter(status='retry_wait').exists())

    def test_stale_dispatcher_cannot_replace_newer_probe_cooldown(self):
        run,task,stale_state=self.blocked()
        newer_due=self.now+timedelta(seconds=900)
        Source.objects.filter(pk=stale_state.pk).update(recovery_next_at=newer_due)
        run.tasks.exclude(pk=task.pk).update(status='queued',stage='queued',next_retry_at=None)
        defer_pending(stale_state,run.pk)
        self.assertEqual(run.tasks.exclude(pk=task.pk).get().status,'queued')
        state=Source.objects.get(pk=stale_state.pk)
        defer_pending(state,run.pk)
        waiting=run.tasks.exclude(pk=task.pk).get()
        self.assertEqual(waiting.status,'retry_wait')
        self.assertEqual(waiting.next_retry_at,newer_due)

    def test_restart_adopts_legacy_block_and_restores_only_unsubmitted_skips(self):
        source=Source.objects.get(pk='indigo');source.auto_recover=False;source.save()
        run,blocked,state=self.blocked(windows=[7,15,30])
        skipped=run.tasks.exclude(pk=blocked.pk)
        skipped.update(status='skipped',cause_code='BATCH_STOPPED',finished_at=self.now)
        Run.objects.filter(pk=run.pk).update(status='blocked')
        Source.objects.filter(pk='indigo').update(auto_recover=True)
        with patch('desk.services.recovery.timezone.now',return_value=self.now+timedelta(seconds=301)):
            prepare_access_recoveries();prepare_access_recoveries()
        state.refresh_from_db();run.refresh_from_db()
        self.assertEqual(state.recovery_probe_task_id,blocked.pk)
        self.assertEqual(state.recovery_failures,1)
        self.assertEqual(run.status,'retry_wait')
        self.assertEqual(run.tasks.filter(status='retry_wait').count(),3)
        self.assertEqual(blocked.attempts.get().status,'blocked')
        self.assertEqual(Event.objects.filter(task=blocked,stage='access_cooldown').count(),1)

    def test_legacy_route_reservations_resume_without_rewriting_their_attempts(self):
        Source.objects.filter(pk='indigo').update(auto_recover=False)
        run,blocked,state=self.blocked(windows=[7,15,30,45])
        held,ambiguous,with_evidence=list(run.tasks.exclude(pk=blocked.pk).order_by('pk'))
        for task in [held,ambiguous,with_evidence]:
            task.status='skipped';task.cause_code='BATCH_STOPPED';task.attempt_count=1
            task.cause_detail='Not submitted after ACCESS_DENIED'
            if task.pk==ambiguous.pk:task.cause_detail='Another search was interrupted'
            if task.pk==with_evidence.pk:task.evidence_path='/saved/partial-query'
            task.save()
            Attempt.objects.create(task=task,number=1,status='skipped',cause_code='BATCH_STOPPED',
                cause_detail=task.cause_detail,finished_at=self.now)
        Run.objects.filter(pk=run.pk).update(status='blocked')
        Source.objects.filter(pk='indigo').update(auto_recover=True)
        with patch('desk.services.recovery.timezone.now',return_value=self.now+timedelta(seconds=301)):
            prepare_access_recoveries()
        held.refresh_from_db();ambiguous.refresh_from_db();with_evidence.refresh_from_db()
        self.assertEqual(held.status,'retry_wait')
        self.assertEqual(held.attempt_count,1)
        self.assertEqual(held.attempts.get().status,'skipped')
        self.assertEqual(ambiguous.status,'skipped','An actually interrupted query is not an unsubmitted date')
        self.assertEqual(with_evidence.status,'skipped','Partial query evidence must not be treated as untouched')

    def test_manual_resume_restores_legacy_route_reservation_with_explicit_skip_proof(self):
        Source.objects.filter(pk='indigo').update(auto_recover=False)
        run,blocked,state=self.blocked()
        held=run.tasks.exclude(pk=blocked.pk).get()
        held.status='skipped';held.cause_code='BATCH_STOPPED';held.attempt_count=1
        held.cause_detail='Not submitted after ACCESS_DENIED';held.save()
        Attempt.objects.create(task=held,number=1,status='skipped',cause_code='BATCH_STOPPED')
        Source.objects.filter(pk='indigo').update(paused_reason='',paused_at=None)
        state.refresh_from_db()
        self.assertEqual(resume_source_work(state,run),2)
        held.refresh_from_db()
        self.assertEqual(held.status,'queued')
        self.assertEqual(held.attempts.get().status,'skipped')

    def test_cancelled_run_and_disabled_collector_are_never_automatically_resumed(self):
        run,task,state=self.blocked()
        Run.objects.filter(pk=run.pk).update(status='cancelled',stop_requested=True)
        prepare_access_recoveries()
        run.refresh_from_db();state.refresh_from_db()
        self.assertEqual(run.status,'cancelled');self.assertFalse(probe_allowed(state,task))
        self.assertIsNone(state.recovery_next_at)
        Source.objects.filter(pk='indigo').update(live_enabled=False)
        prepare_access_recoveries();state.refresh_from_db()
        self.assertFalse(state.live_enabled)

    def test_expired_travel_dates_finish_instead_of_creating_endless_retry_wait(self):
        run,task,state=self.blocked()
        Run.objects.filter(pk=run.pk).update(status='retry_wait')
        for index,row in enumerate(run.tasks.order_by('pk')):
            Task.objects.filter(pk=row.pk).update(travel_date=timezone.localdate()-timedelta(days=index+1))
        prepare_access_recoveries()
        run.refresh_from_db()
        self.assertEqual(run.status,'partial')
        self.assertEqual(run.tasks.filter(cause_code='TRAVEL_DATE_PASSED').count(),2)

    def test_manual_resume_restores_legacy_skipped_work_instead_of_only_clearing_badge(self):
        Source.objects.filter(pk='indigo').update(auto_recover=False)
        run,task,state=self.blocked()
        run.tasks.exclude(pk=task.pk).update(status='skipped',cause_code='BATCH_STOPPED')
        Source.objects.filter(pk='indigo').update(paused_reason='',paused_at=None)
        state.refresh_from_db()
        self.assertEqual(resume_source_work(state),2)
        self.assertEqual(run.tasks.filter(status='queued').count(),2)
        self.assertEqual(task.attempts.get().status,'blocked')


    def test_existing_two_and_four_minute_timers_extend_to_five_on_restart(self):
        for source,failures,old_seconds in [('indigo',1,120),('airindia',2,240)]:
            with self.subTest(old_seconds=old_seconds):
                run,task,state=self.blocked(source)
                old_due=state.paused_at+timedelta(seconds=old_seconds)
                Source.objects.filter(pk=state.pk).update(recovery_failures=failures,recovery_next_at=old_due)
                run.tasks.update(next_retry_at=old_due)
                prepare_access_recoveries()
                state.refresh_from_db();task.refresh_from_db()
                self.assertEqual(state.recovery_next_at,state.paused_at+timedelta(seconds=300))
                self.assertEqual(task.next_retry_at,state.recovery_next_at)
                self.assertFalse(run.tasks.exclude(next_retry_at=state.recovery_next_at).exists())
                self.assertFalse(probe_allowed(state,task,state.paused_at+timedelta(seconds=299)))
                self.assertTrue(probe_allowed(state,task,state.paused_at+timedelta(seconds=300)))

    def test_resume_api_restores_work_and_exposes_timer_configuration(self):
        from django.contrib.auth import get_user_model
        admin=get_user_model().objects.create_user(username='recovery-admin',is_staff=True)
        self.client.force_login(admin)
        Source.objects.filter(pk='indigo').update(auto_recover=False)
        run,task,state=self.blocked()
        run.tasks.exclude(pk=task.pk).update(status='skipped',cause_code='BATCH_STOPPED')
        response=self.client.post('/api/v1/sources/indigo/',{'resume':True,'auto_recover':True},content_type='application/json')
        self.assertEqual(response.status_code,200,response.content)
        data=response.json()
        self.assertEqual(data['paused_reason'],'')
        self.assertTrue(data['auto_recover'])
        self.assertIsNone(data['recovery_next_at'])
        self.assertEqual(run.tasks.filter(status='queued').count(),2)
        self.assertEqual(task.attempts.get().status,'blocked')

    def test_every_source_api_exposes_durable_five_minute_deadline(self):
        from desk.views import source_json
        for source in ['akasa','airindia','indigo','express','spicejet']:
            run,task,state=self.blocked(source)
            data=source_json(state)
            self.assertTrue(data['auto_recover'])
            self.assertEqual(data['recovery_next_at'],self.now+timedelta(seconds=300))
            self.assertEqual(data['recovery_cooldown_seconds'],300)
            self.assertEqual(data['recovery_probe_task_id'],task.pk)
            self.assertFalse(data['recovery_check_running'])


    def test_access_wait_does_not_suppress_next_scheduled_collection(self):
        from desk.models import Schedule
        from desk.services.execution import schedule_due
        from desk.services.recovery import only_access_cooldowns
        run,task,state=self.blocked()
        schedule=Schedule.objects.create(name='Daily fares',sources=['indigo','akasa'],
            routes=['DEL-BOM'],windows=[7],next_run_at=self.now-timedelta(minutes=1))
        Run.objects.filter(pk=run.pk).update(status='retry_wait',schedule=schedule)
        run.refresh_from_db()
        self.assertTrue(only_access_cooldowns(run))
        schedule_due(self.now)
        self.assertEqual(Run.objects.filter(schedule=schedule).count(),2)
        schedule.refresh_from_db()
        self.assertEqual(schedule.last_error,'')
        # Normal retry waits still retain the existing overlap protection.
        run.tasks.filter(pk=task.pk).update(stage='failed')
        self.assertFalse(only_access_cooldowns(run))


class AccessRecoveryRunnerTests(TransactionTestCase):
    def setUp(self):bootstrap()

    def test_other_airlines_finish_and_worker_yields_cooldown_then_recovers_automatically(self):
        run=create_run({'sources':['indigo','akasa'],'routes':['DEL-BOM'],'windows':[7,15],
            'auto_retry':False,'max_attempts':1})
        clock=timezone.now();calls=[]
        def collect(run_id,source,ids,agent_id=None):
            close_old_connections()
            first_block=source=='indigo' and not any(s=='indigo' for s,t in calls)
            calls.append((source,ids[0]))
            for index,task_id in enumerate(ids):
                task=Task.objects.select_related('source','route','run').get(pk=task_id)
                item=({'status':'blocked','cause':{'code':'ACCESS_DENIED'}} if first_block and index==0 else
                    {'status':'skipped','stage':None,'cause':{'code':'BATCH_STOPPED','detail':'Not submitted after ACCESS_DENIED'}} if first_block else
                    {'status':'empty','evidenceVerified':True})
                if task.status=='retry_wait':begin_attempt(task)
                finish_task(task,item,task.run)
            close_old_connections()
        with patch('desk.services.recovery.timezone.now',return_value=clock), \
                patch('desk.services.execution.source_ready_at',return_value=None), \
                patch('desk.services.execution.process_source',side_effect=collect):
            run_collection(run,'first-owner')
        run.refresh_from_db()
        self.assertEqual(run.status,'retry_wait')
        self.assertEqual(run.tasks.filter(source_id='akasa',status='empty').count(),2)
        self.assertEqual(len([s for s,t in calls if s=='indigo']),1)
        # Survive a worker replacement: the due time and selected probe are in DB.
        with patch('desk.services.recovery.timezone.now',return_value=clock+timedelta(seconds=300)), \
                patch('desk.services.execution.source_ready_at',return_value=None), \
                patch('desk.services.execution.process_source',side_effect=collect):
            run_collection(run,'second-owner')
        run.refresh_from_db()
        self.assertEqual(run.status,'complete',list(run.tasks.values('id','source_id','status','cause_code','cause_detail')))
        self.assertEqual(Source.objects.get(pk='indigo').paused_reason,'')
        self.assertEqual(run.tasks.filter(status='empty').count(),4)

    def test_manual_resume_rejoins_already_running_queue_without_restarting_run(self):
        Source.objects.filter(pk='indigo').update(auto_recover=False,paused_reason='ACCESS_DENIED',paused_at=timezone.now())
        run=create_run({'sources':['indigo','akasa'],'routes':['DEL-BOM'],'windows':[7,15]})
        calls=[];resumed=[]
        def collect(run_id,source,ids,agent_id=None):
            close_old_connections()
            if source=='akasa' and not resumed:
                Source.objects.filter(pk='indigo').update(paused_reason='',paused_at=None)
                resumed.append(resume_source_work(Source.objects.get(pk='indigo')))
            for task_id in ids:
                task=Task.objects.select_related('source','route','run').get(pk=task_id);calls.append(task.pk)
                finish_task(task,{'status':'empty','evidenceVerified':True},task.run)
            close_old_connections()
        with patch('desk.services.execution.source_ready_at',return_value=None), \
                patch('desk.services.execution.process_source',side_effect=collect):
            run_collection(run,'same-owner')
        run.refresh_from_db()
        self.assertEqual(run.status,'complete',list(run.tasks.values('id','source_id','status','cause_code','cause_detail')))
        self.assertEqual(resumed,[2])
        self.assertEqual(len(calls),4)
        self.assertEqual(len(set(calls)),4)
        self.assertEqual(run.tasks.filter(status='empty').count(),4)

    def test_enabling_automatic_recovery_is_adopted_during_active_collection(self):
        Source.objects.filter(pk='indigo').update(auto_recover=False)
        run=create_run({'sources':['indigo','akasa'],'routes':['DEL-BOM','DEL-BLR'],
            'windows':[7,15,30],'auto_retry':False})
        clock=[timezone.now()];blocked=[];enabled=[];calls=[]
        def collect(run_id,source,ids,agent_id=None):
            close_old_connections();calls.append((source,list(ids)))
            if source=='indigo' and not blocked:
                blocked.append(ids[0])
                for index,task_id in enumerate(ids):
                    task=Task.objects.select_related('source','route','run').get(pk=task_id)
                    item=({'status':'blocked','cause':{'code':'ACCESS_DENIED'}} if index==0 else
                        {'status':'skipped','stage':None,'cause':{'code':'BATCH_STOPPED',
                            'detail':'Not submitted after ACCESS_DENIED'}})
                    finish_task(task,item,task.run)
            else:
                if source=='akasa' and blocked and not enabled:
                    enabled.append(True)
                    Source.objects.filter(pk='indigo').update(auto_recover=True)
                    clock[0]+=timedelta(seconds=301)
                for task_id in ids:
                    task=Task.objects.select_related('source','route','run').get(pk=task_id)
                    if task.status=='retry_wait':begin_attempt(task)
                    finish_task(task,{'status':'empty','evidenceVerified':True},task.run)
            close_old_connections()
        with patch('desk.services.execution.collection_capacity',return_value={'source_workers':1,'max_agents':1}), \
                patch('desk.services.recovery.timezone.now',side_effect=lambda:clock[0]), \
                patch('desk.services.execution.source_ready_at',return_value=None), \
                patch('desk.services.execution.process_source',side_effect=collect):
            run_collection(run,'same-active-owner')
        run.refresh_from_db()
        self.assertTrue(enabled,'The dashboard change must occur while this run is still active')
        self.assertEqual(run.status,'complete')
        self.assertEqual(run.tasks.filter(status='empty',evidence_verified=True).count(),12)
        self.assertGreaterEqual(len([source for source,ids in calls if source=='indigo']),2)
        self.assertTrue(Event.objects.filter(run=run,stage='access_restored').exists())

    def test_midnight_rollover_preserves_access_recovery_for_overnight_t1_tasks(self):
        from datetime import datetime
        from zoneinfo import ZoneInfo
        ist=ZoneInfo('Asia/Kolkata')
        created=datetime(2026,12,12,23,40,tzinfo=ist)
        after_midnight=datetime(2026,12,13,0,5,tzinfo=ist)
        run=create_run({'sources':['express'],'routes':['DEL-BOM'],'windows':[1]},now=created)
        task=run.tasks.select_related('route','source','run').get()
        Source.objects.filter(pk='express').update(paused_reason='RATE_LIMITED',paused_at=created)
        with patch('desk.services.recovery.timezone.now',return_value=after_midnight), \
                patch('desk.services.planning.timezone.now',return_value=after_midnight):
            finish_task(task,{'status':'blocked','cause':{'code':'RATE_LIMITED','detail':'Take a break'}},run)
            prepare_access_recoveries()
        task.refresh_from_db()
        state=Source.objects.get(pk='express')
        self.assertEqual(task.status,'retry_wait')
        self.assertEqual(task.stage,'source_cooldown')
        self.assertTrue(probe_allowed(state,task,now=after_midnight+timedelta(seconds=301)))
