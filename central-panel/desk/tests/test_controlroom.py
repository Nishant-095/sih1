import hashlib
import json
import math
import tempfile
from pathlib import Path
from datetime import date, datetime, timedelta, timezone as dt_timezone
from decimal import Decimal
from unittest.mock import patch
from django.contrib.auth import get_user_model
from django.test import TestCase, Client, override_settings
from django.utils import timezone
from desk.models import Source, Route, Run, Task, Attempt, Quote, Schedule, Basket, BasketWeight, Benchmark, ApiKey, Audit
from desk.services.catalog import bootstrap
from desk.services.planning import validate_plan, create_run, retry_run, next_occurrence
from desk.services.normalization import ingest_verified, clean_outliers
from desk.services.execution import begin_attempt, finish_task, schedule_due
from desk.services.analytics import index_series, backtest_report
from desk.services.importing import import_benchmarks, save_basket


class PanelCase(TestCase):
    def setUp(self):
        bootstrap()
        self.admin = get_user_model().objects.create_user('admin', password='A-strong-test-password-902', is_staff=True)
        Source.objects.filter(kind='airline').update(live_enabled=True)
        self.plan = {'sources': ['airindia', 'spicejet'], 'routes': ['DEL-BOM'], 'windows': [1,7,15,30,45], 'browser_mode': 'headless'}

    def run_plan(self, **changes):
        return create_run({**self.plan, **changes}, self.admin)

    def verified_task(self, source='airindia', day=date(2026,10,1), window=7, total=1000, flight='AI 123', route=None):
        run = Run.objects.create(name='Test evidence', status='complete')
        route = route or Route.objects.get(origin='DEL', destination='BOM')
        task = Task.objects.create(run=run, source_id=source, route=route, travel_date=day+timedelta(days=window),
            window=window, status='ok', evidence_verified=True)
        at = datetime.combine(day, datetime.min.time(), tzinfo=dt_timezone.utc)
        fare = {'origin':route.origin, 'destination':route.destination,'travelDate':str(task.travel_date),'flight':flight,
            'cabin':'economy','price':{'currency':'INR','base':total*.8,'taxesAndFees':total*.2,'displayedTotal':total}}
        ingest_verified(task,[fare],at.isoformat())
        return task


class PlanningTests(PanelCase):
    def test_plan_deduplicates_and_uses_problem_statement_windows(self):
        run=self.run_plan(routes=['DEL-BOM','DEL-BOM'])
        self.assertEqual(run.tasks.count(),10)
        self.assertEqual(set(run.tasks.values_list('window',flat=True)),{1,7,15,30,45})

    def test_every_requested_source_is_preserved(self):
        run=self.run_plan(sources=list(Source.objects.filter(kind='airline').values_list('slug',flat=True)))
        self.assertEqual(run.tasks.count(),25)

    def test_dates_use_india_day_across_utc_midnight(self):
        run=create_run({**self.plan,'windows':[1]},self.admin,now=datetime(2026,11,20,20,tzinfo=dt_timezone.utc))
        self.assertEqual(run.tasks.first().travel_date,date(2026,11,22))

    def test_invalid_inputs_and_unconfigured_ota_are_rejected(self):
        for changes in [{'routes':['DEL-DEL']},{'windows':[0]},{'concurrency':9},
            {'sources':['makemytrip']},{'browser_mode':'background'}, {'windows':[float('nan')]}]:
            with self.subTest(changes=changes),self.assertRaises((ValueError,OverflowError)):
                validate_plan({**self.plan,**changes})

    def test_no_manual_review_and_one_source_denial_does_not_block_other_sources(self):
        Source.objects.filter(pk='airindia').update(policy_status='unreviewed')
        self.assertEqual(self.run_plan().tasks.count(),10)
        Source.objects.filter(pk='airindia').update(live_enabled=False)
        with self.assertRaisesMessage(ValueError,'disabled'):
            self.run_plan()
        Source.objects.filter(pk='airindia').update(live_enabled=True,paused_reason='RATE_LIMITED')
        self.assertEqual(self.run_plan().tasks.count(),10)

    def test_recheck_preserves_original_exact_dates(self):
        run=self.run_plan();run.status='partial';run.save()
        task=run.tasks.first();task.status='failed';task.cause_code='SITE_NETWORK_FAILURE';task.save()
        retry=retry_run(run,self.admin)
        self.assertEqual(retry.tasks.count(),1)
        self.assertEqual(retry.tasks.first().travel_date,task.travel_date)
        self.assertEqual(retry.retry_of,run)
        self.assertEqual(run.tasks.get(pk=task.pk).status,'failed')

    def test_denial_and_past_dates_are_never_rechecked(self):
        run=self.run_plan(sources=['airindia'],windows=[7]);run.status='partial';run.save()
        run.tasks.update(status='failed',cause_code='ACCESS_DENIED')
        with self.assertRaisesMessage(ValueError,'No eligible'):
            retry_run(run,self.admin)
        run.tasks.update(cause_code='SITE_NETWORK_FAILURE',travel_date=timezone.localdate()-timedelta(days=1))
        with self.assertRaisesMessage(ValueError,'No eligible'):
            retry_run(run,self.admin)


class ExecutionTests(PanelCase):
    def test_transient_failure_has_delayed_bounded_retry_and_preserves_attempt(self):
        run=self.run_plan(sources=['airindia'],windows=[7]);task=run.tasks.select_related('route','source','run').first()
        begin_attempt(task)
        finish_task(task,{'status':'failed','cause':{'code':'SITE_NETWORK_FAILURE','detail':'timeout'}},run)
        task.refresh_from_db()
        self.assertEqual(task.status,'retry_wait')
        self.assertGreater(task.next_retry_at,timezone.now()+timedelta(seconds=100))
        begin_attempt(task)
        finish_task(task,{'status':'failed','cause':{'code':'SITE_NETWORK_FAILURE','detail':'again'}},run)
        self.assertEqual(task.status,'failed')
        self.assertEqual(task.attempts.count(),2)
        self.assertEqual(task.attempts.filter(status='failed').count(),2)

    def test_denial_pauses_source_without_retry(self):
        run=self.run_plan(sources=['airindia'],windows=[7]);task=run.tasks.select_related('route','source','run').first()
        begin_attempt(task)
        finish_task(task,{'status':'blocked','cause':{'code':'RATE_LIMITED','detail':'rest'}},run)
        self.assertEqual(task.status,'blocked')
        self.assertEqual(Source.objects.get(pk='airindia').paused_reason,'RATE_LIMITED')
        self.assertIsNone(task.next_retry_at)

    def test_success_without_evidence_never_creates_quotes(self):
        run=self.run_plan(sources=['airindia'],windows=[7]);task=run.tasks.select_related('route','source','run').first()
        begin_attempt(task);finish_task(task,{'status':'ok','fares':[{'amount':1000}]},run)
        self.assertEqual(task.cause_code,'EVIDENCE_UNVERIFIED')
        self.assertFalse(Quote.objects.exists())

    def test_successful_snapshot_is_normalized_and_timestamp_kept(self):
        run=self.run_plan(sources=['spicejet'],windows=[7]);task=run.tasks.select_related('route','source','run').first()
        begin_attempt(task)
        item={'status':'ok','evidenceVerified':True,'collectedAt':timezone.now().isoformat(),
            'fares':[{'query':{'origin':'DEL','destination':'BOM','travelDate':str(task.travel_date)},'flight':'SG 671',
            'currency':'INR','amount':1000,'charges':[{'type':0,'code':None,'amount':800},{'type':4,'code':'UDF','amount':200}]}]}
        finish_task(task,item,run)
        self.assertEqual(task.status,'ok')
        self.assertEqual(task.quotes.get().udf,Decimal('200'))
        self.assertEqual(task.quotes.get().base_fare,Decimal('800'))

    def test_live_ingestion_uses_original_verified_result_instead_of_summary_fares(self):
        run=self.run_plan(sources=['express'],windows=[7])
        task=run.tasks.select_related('route','source','run').get()
        with tempfile.TemporaryDirectory() as directory,override_settings(STATE_DIR=Path(directory)):
            at=timezone.now().isoformat()
            query={'origin':'DEL','destination':'BOM','travelDate':str(task.travel_date)}
            fare={**query,'flight':'IX1235','brand':'LT','price':{'currency':'INR',
                'base':800,'includedTaxesAndFees':200,'displayedTotal':1000}}
            (Path(directory)/'result.json').write_text(json.dumps({'status':'ok','query':query,
                'collectedAt':at,'fares':[fare]}))
            summary={'flight':fare['flight'],'price':fare['price']}
            finish_task(task,{'status':'ok','evidenceVerified':True,'runRoot':directory,'fares':[summary]},run)
        self.assertEqual(task.status,'ok',task.cause_detail)
        self.assertEqual(task.quotes.get().raw['brand'],'LT')
        self.assertEqual(task.quotes.get().source_id,'express')


class SchedulingTests(PanelCase):
    def test_daily_time_zone_and_weekdays(self):
        s=Schedule(timezone_name='Asia/Kolkata',local_time='08:00',weekdays=[0],frequency='daily')
        now=datetime(2026,11,20,5,tzinfo=dt_timezone.utc)
        next_run=next_occurrence(s,now)
        self.assertEqual(next_run.weekday(),0)
        self.assertEqual(next_run.hour,8)
        self.assertGreater(next_run,now)

    def test_schedule_creates_one_occurrence_and_skips_overlap(self):
        now=timezone.now()
        s=Schedule.objects.create(name='Daily',created_by=self.admin,next_run_at=now-timedelta(minutes=1),
            sources=['airindia'],routes=['DEL-BOM'],windows=[7],frequency='interval',interval_minutes=60)
        schedule_due(now)
        self.assertEqual(Run.objects.filter(schedule=s).count(),1)
        schedule_due(now)
        self.assertEqual(Run.objects.filter(schedule=s).count(),1)
        s.refresh_from_db();s.next_run_at=now;s.save()
        schedule_due(now)
        self.assertEqual(Run.objects.filter(schedule=s).count(),1)
        s.refresh_from_db();self.assertIn('overlapping',s.last_error)


class DataTests(PanelCase):
    def test_import_requires_verification_and_reconciled_components(self):
        task=self.verified_task();q=task.quotes.first()
        self.assertEqual(q.base_fare+q.taxes_fees,q.total)
        self.assertIsNone(q.udf)
        task.evidence_verified=False;task.save()
        with self.assertRaisesMessage(ValueError,'verification'):
            ingest_verified(task,[],timezone.now().isoformat())

    def test_deduplication_uses_observation_identity(self):
        task=self.verified_task();q=task.quotes.get()
        self.assertEqual(ingest_verified(task,[q.raw],q.collected_at.isoformat()),0)
        self.assertEqual(Quote.objects.count(),1)

    def test_route_date_and_currency_mismatch_cannot_enter_database(self):
        task=self.verified_task();q=task.quotes.get();fare=dict(q.raw)
        for changed in [{'origin':'BLR'},{'travelDate':'2020-01-01'},{'price':{'currency':'USD','displayedTotal':1000}}]:
            with self.subTest(changed=changed),self.assertRaises(ValueError):
                ingest_verified(task,[{**fare,**changed}],q.collected_at.isoformat())
        self.assertEqual(Quote.objects.count(),1)

    def test_outlier_retains_raw_evidence(self):
        for i,total in enumerate([980,990,1000,1010,1020,10000]):
            self.verified_task(total=total,flight=f'AI {i}')
        self.assertEqual(clean_outliers(Quote.objects.all()),1)
        self.assertEqual(Quote.objects.count(),6)
        self.assertTrue(Quote.objects.get(quality='outlier').raw)

    def test_benchmark_requires_official_provenance(self):
        header='month,origin,destination,average_fare,source_url,publisher,methodology\n'
        with self.assertRaisesMessage(ValueError,'Official'):
            import_benchmarks(header+'2026-10-01,DEL,BOM,1000,https://example.com,DGCA,monthly economy')
        self.assertEqual(import_benchmarks(header+'2026-10-01,DEL,BOM,1000,https://www.dgca.gov.in/reference,DGCA,monthly economy'),1)
        self.assertTrue(Audit.objects.filter(action='benchmark.import').exists())


class AnalyticsTests(PanelCase):
    def configure_basket(self, coverage=1):
        basket=Basket.objects.first();basket.base_start=date(2026,10,1);basket.base_end=date(2026,10,1)
        basket.windows=[7];basket.min_coverage=coverage;basket.save()
        basket.weights.exclude(route__origin='DEL',route__destination='BOM').delete()
        return basket

    def test_fixed_source_relatives_avoid_composition_bias(self):
        self.configure_basket()
        self.verified_task(source='airindia',total=1000)
        self.verified_task(source='spicejet',total=5000)
        self.verified_task(source='airindia',day=date(2026,10,2),total=1100)
        data=index_series(start=date(2026,10,1),end=date(2026,10,3))
        self.assertEqual(data['points'][0]['value'],100)
        self.assertEqual(data['points'][1]['value'],110)
        self.assertIsNone(data['points'][2]['value'])

    def test_insufficient_weight_coverage_withholds_index(self):
        basket=self.configure_basket()
        BasketWeight.objects.create(basket=basket,route=Route.objects.get(origin='DEL',destination='BLR'),weight=1)
        self.verified_task()
        point=index_series(start=date(2026,10,1),end=date(2026,10,1))['points'][0]
        self.assertEqual(point['coverage'],.5)
        self.assertIsNone(point['value'])

    def test_weekly_and_monthly_expose_published_day_counts(self):
        self.configure_basket();self.verified_task()
        self.verified_task(day=date(2026,10,2),total=1200)
        for freq in ['weekly','monthly']:
            data=index_series(start=date(2026,10,1),end=date(2026,10,3),frequency=freq)
            self.assertEqual(data['points'][0]['published_days'],2)
            self.assertEqual(data['points'][0]['value'],110)

    def test_backtest_cannot_pass_on_fewer_than_30_observed_days(self):
        self.verified_task()
        report=backtest_report(start=date(2026,10,1),end=date(2026,10,30))
        self.assertEqual(report['status'],'insufficient_evidence')
        self.assertEqual(len(report['missing_days']),29)
        self.assertIsNone(report['mape'])

    def test_30_day_backtest_needs_actual_reference_and_observations(self):
        for i in range(30):
            self.verified_task(day=date(2026,10,1)+timedelta(days=i))
        kwargs={'start':date(2026,10,1),'end':date(2026,10,30)}
        self.assertEqual(backtest_report(**kwargs)['status'],'insufficient_evidence')
        Benchmark.objects.create(month=date(2026,10,1),route=Route.objects.get(origin='DEL',destination='BOM'),
            average_fare=1000,source_url='https://www.dgca.gov.in/reference',methodology='Test fixture',publisher='DGCA')
        report=backtest_report(**kwargs)
        self.assertEqual(report['status'],'complete');self.assertEqual(report['mape'],0)


class AccessTests(PanelCase):
    def test_anonymous_cannot_read_private_observations(self):
        for path in ['/api/v1/state/','/api/v1/quotes/','/api/v1/analytics/index/']:
            self.assertEqual(self.client.get(path).status_code,401)

    def test_reader_key_cannot_mutate_and_can_be_revoked(self):
        key=ApiKey.objects.create(name='NSO',prefix='test',digest=hashlib.sha256(b'secret').hexdigest())
        self.assertEqual(self.client.get('/api/v1/state/',HTTP_AUTHORIZATION='Bearer secret').status_code,200)
        self.assertEqual(self.client.post('/api/v1/runs/',self.plan,content_type='application/json',HTTP_AUTHORIZATION='Bearer secret').status_code,401)
        key.active=False;key.save()
        self.assertEqual(self.client.get('/api/v1/state/',HTTP_AUTHORIZATION='Bearer secret').status_code,401)

    def test_read_only_account_cannot_change_source_or_run(self):
        user=get_user_model().objects.create_user('observer',password='Test-password')
        self.client.force_login(user)
        self.assertEqual(self.client.get('/api/v1/state/').status_code,200)
        self.assertEqual(self.client.post('/api/v1/runs/',self.plan,content_type='application/json').status_code,403)

    def test_csrf_protects_administrator_actions(self):
        client=Client(enforce_csrf_checks=True);client.force_login(self.admin)
        self.assertEqual(client.post('/api/v1/runs/',self.plan,content_type='application/json').status_code,403)

    def test_admin_api_queues_run_and_stop_cancels_unsent_tasks(self):
        self.client.force_login(self.admin)
        response=self.client.post('/api/v1/runs/',self.plan,content_type='application/json')
        self.assertEqual(response.status_code,201,response.content)
        run_id=response.json()['id']
        response=self.client.post(f'/api/v1/runs/{run_id}/stop/',{},content_type='application/json')
        self.assertEqual(response.json()['status'],'cancelled')
        self.assertFalse(Task.objects.filter(run_id=run_id,status='queued').exists())

    def test_all_page_shells_render_and_invalid_section_is_404(self):
        get_user_model().objects.create_superuser('owner',password='A-valid-password')
        self.client.force_login(self.admin)
        for section in ['overview','collectors','runs','scheduler','quotes','quality','index','heatmap','elasticity','backtest','basket','api','diagnostics','audit']:
            url='/' if section=='overview' else f'/workspace/{section}/'
            with self.subTest(section=section):
                response=self.client.get(url)
                self.assertEqual(response.status_code,200)
                self.assertContains(response,'AIRFARE OBSERVATORY')
                self.assertNotContains(response,'Source governance')
        self.assertRedirects(self.client.get('/workspace/sources/'),'/workspace/collectors/')
        self.assertEqual(self.client.get('/workspace/missing/').status_code,404)

    def test_collector_controls_work_without_a_review_form(self):
        self.client.force_login(self.admin)
        response=self.client.post('/api/v1/sources/akasa/',{'live_enabled':False,'min_interval':30},content_type='application/json')
        self.assertEqual(response.status_code,200,response.content)
        self.assertFalse(Source.objects.get(pk='akasa').live_enabled)
        Source.objects.filter(pk='akasa').update(paused_reason='RATE_LIMITED')
        response=self.client.post('/api/v1/sources/akasa/',{'resume':True,'live_enabled':True},content_type='application/json')
        self.assertEqual(response.status_code,200,response.content)
        source=Source.objects.get(pk='akasa')
        self.assertEqual(source.min_interval,30)
        self.assertTrue(source.live_enabled);self.assertEqual(source.paused_reason,'')
        self.assertEqual(source.policy_status,'unreviewed');self.assertIsNone(source.reviewed_at)
        self.assertTrue(Audit.objects.filter(action='collector.updated').exists())
