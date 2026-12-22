import json
import tempfile
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch
from django.test import TestCase, TransactionTestCase, override_settings
from django.db import close_old_connections
from django.utils import timezone
from desk.models import Source, Run, Task, Event
from desk.services.catalog import bootstrap, ROUTES, WINDOWS
from desk.services.planning import create_run
from desk.services.execution import finish_task, begin_attempt, run_collection
from desk.services.recovery import probe_allowed
from desk.services.routing import routed_environment, routing_status, ProxyConfigurationError


class ProxyRoutingTests(TestCase):
    def setUp(self):
        bootstrap()
        self.folder=tempfile.TemporaryDirectory();self.addCleanup(self.folder.cleanup)
        self.file=Path(self.folder.name)/'routes.json'
        self.settings=override_settings(PANEL_PROXY_CONFIG=str(self.file))
        self.settings.enable();self.addCleanup(self.settings.disable)
        self.routes=[{'id':'primary','server':'http://127.0.0.1:18080',
            'username_env':'TEST_PROXY_USER','password_env':'TEST_PROXY_PASSWORD'},
            {'id':'backup','server':'https://127.0.0.1:18443'}]
        self.config={'sources':{'airindia':self.routes,'indigo':self.routes}}
        self.write()
        self.env={'PATH':'/usr/bin','TEST_PROXY_USER':'fixture-user','TEST_PROXY_PASSWORD':'fixture-secret'}

    def write(self):self.file.write_text(json.dumps(self.config))

    def test_routes_are_isolated_and_credentials_remain_child_only(self):
        source=Source.objects.get(pk='airindia')
        env,meta=routed_environment(source,self.env)
        self.assertNotIn('AIRFARE_UPSTREAM_PROXY',self.env)
        self.assertEqual(json.loads(env['AIRFARE_UPSTREAM_PROXY'])['password'],'fixture-secret')
        self.assertNotIn('fixture-secret',json.dumps(meta))
        source.refresh_from_db()
        self.assertEqual(source.proxy_route_id,'primary')
        self.assertEqual(Source.objects.get(pk='indigo').proxy_route_id,'')
        self.assertEqual(routing_status(source),{'mode':'proxy','pool_size':2,'can_rotate':True,'route_id':'primary'})

    def test_block_rotates_only_failed_airline_then_waits_five_minutes(self):
        run=create_run({'sources':['airindia'],'routes':['DEL-BOM'],'windows':[7,15]})
        Run.objects.filter(pk=run.pk).update(status='running');run.refresh_from_db()
        task=run.tasks.select_related('source','route','run').first()
        _,meta=routed_environment(task.source,self.env)
        now=timezone.now()
        with patch('desk.services.recovery.timezone.now',return_value=now):
            finish_task(task,{'status':'blocked','networkRoute':meta,
                'cause':{'code':'ACCESS_DENIED','detail':'Fixture 403'}},run)
        source=Source.objects.get(pk='airindia')
        self.assertEqual(source.proxy_route_id,'backup')
        self.assertEqual(Source.objects.get(pk='indigo').proxy_route_id,'')
        self.assertEqual(source.recovery_next_at,now+timedelta(seconds=300))
        self.assertFalse(probe_allowed(source,task,now+timedelta(seconds=299)))
        self.assertTrue(Event.objects.filter(task=task,stage='proxy_route_changed').exists())
        env,retry=routed_environment(source,self.env)
        self.assertEqual(retry['route_id'],'backup')
        self.assertEqual(json.loads(env['AIRFARE_UPSTREAM_PROXY']),{'server':'https://127.0.0.1:18443'})
        self.assertEqual(task.attempts.get().verification['network_route']['route_id'],'primary')
        begin_attempt(task)
        finish_task(task,{'status':'empty','evidenceVerified':True,'networkRoute':retry},run)
        source.refresh_from_db()
        self.assertEqual(source.proxy_route_id,'backup')
        self.assertEqual(source.paused_reason,'')
        self.assertEqual(task.attempts.get(number=1).status,'blocked')

    def test_all_five_support_configured_pools_and_actual_proxy_failures_use_access_wait(self):
        self.config['sources']={slug:self.routes for slug in ['airindia','express','akasa','indigo','spicejet']};self.write()
        for slug in self.config['sources']:
            with self.subTest(slug=slug):
                run=create_run({'sources':[slug],'routes':['DEL-BOM'],'windows':[7]})
                task=run.tasks.select_related('source','route','run').first()
                env,meta=routed_environment(task.source,self.env)
                self.assertEqual(env['AIRFARE_ROUTE_ID'],'primary')
                finish_task(task,{'status':'blocked','networkRoute':meta,
                    'cause':{'code':'PROXY_CONNECTION_FAILED'}},run)
                source=Source.objects.get(pk=slug)
                self.assertEqual(source.proxy_route_id,'backup')
                self.assertEqual(task.status,'retry_wait')
                self.assertEqual(round((source.recovery_next_at-source.paused_at).total_seconds()),300)

    def test_unconfirmed_network_outage_keeps_working_route_and_bounded_retry(self):
        self.config['sources']['airindia']=[{'id':'direct','server':None},*self.routes];self.write()
        for initial in ['direct','primary']:
            for cause in ['SITE_NETWORK_FAILURE','MARKETS_UNAVAILABLE','TIMEOUT']:
                with self.subTest(route=initial,cause=cause):
                    Source.objects.filter(pk='airindia').update(proxy_route_id=initial)
                    run=create_run({'sources':['airindia'],'routes':['DEL-BOM'],'windows':[7],
                        'auto_retry':True,'max_attempts':2,'retry_delay':300})
                    task=run.tasks.select_related('source','route','run').get()
                    _,meta=routed_environment(task.source,self.env)
                    finish_task(task,{'status':'failed','networkRoute':meta,
                        'cause':{'code':cause,'detail':'No response from the booking service'}},run)
                    source=Source.objects.get(pk='airindia')
                    self.assertEqual(source.proxy_route_id,initial)
                    self.assertEqual(source.paused_reason,'')
                    self.assertEqual(task.status,'retry_wait')
                    self.assertGreaterEqual((task.next_retry_at-task.finished_at).total_seconds(),300)
                    self.assertFalse(Event.objects.filter(task=task,stage='proxy_route_changed').exists())

    def test_invalid_and_missing_config_never_falls_back_to_direct(self):
        source=Source.objects.get(pk='airindia')
        for routes in [[{'id':'bad','server':'http://user:password@localhost:8080'}],
                [self.routes[0],self.routes[0]], [{'id':'bad','server':'socks5://localhost:1080'}]]:
            with self.subTest(routes=routes):
                self.config['sources']['airindia']=routes;self.write()
                with self.assertRaises(ProxyConfigurationError):routed_environment(source,self.env)
                self.assertEqual(routing_status(source)['mode'],'configuration_error')
        self.file.unlink()
        with self.assertRaises(ProxyConfigurationError):routed_environment(source,self.env)

    def test_recovery_probe_moves_past_a_proxy_that_repeatedly_cannot_load_the_app(self):
        run=create_run({'sources':['airindia'],'routes':['DEL-BOM'],'windows':[7]})
        task=run.tasks.select_related('source','route','run').get()
        Run.objects.filter(pk=run.pk).update(status='running')
        Source.objects.filter(pk=task.source_id).update(proxy_route_id='primary',
            paused_reason='ACCESS_DENIED',paused_at=timezone.now()-timedelta(seconds=300),
            recovery_probe_task=task,recovery_next_at=timezone.now(),recovery_failures=1)
        network={'route_id':'primary','mode':'proxy','egress_verified':True}
        for number,cause in enumerate(['SITE_NETWORK_FAILURE','BOOKING_WIDGET_UNAVAILABLE'],1):
            begin_attempt(task)
            finish_task(task,{'status':'failed','networkRoute':network,
                'cause':{'code':cause,'detail':'Booking application assets did not load'}},run)
            source=Source.objects.get(pk=task.source_id)
            self.assertEqual(source.proxy_route_id,'primary' if number==1 else 'backup')
            self.assertEqual(task.status,'retry_wait')
            self.assertGreaterEqual((task.next_retry_at-task.finished_at).total_seconds(),300)
        self.assertEqual(list(task.attempts.order_by('number').values_list('status',flat=True)),['failed','failed'])
        self.assertEqual(Source.objects.get(pk='indigo').proxy_route_id,'')
        self.assertEqual(Event.objects.filter(task=task,stage='proxy_route_changed').count(),1)

    def test_probe_cannot_rotate_for_a_previous_other_route_or_unverified_exit(self):
        for previous_route,verified in [('other',True),('primary',False)]:
            with self.subTest(previous_route=previous_route,verified=verified):
                run=create_run({'sources':['airindia'],'routes':['DEL-BOM'],'windows':[7]})
                task=run.tasks.select_related('source','route','run').get()
                Source.objects.filter(pk=task.source_id).update(proxy_route_id='primary',
                    paused_reason='ACCESS_DENIED',paused_at=timezone.now()-timedelta(seconds=300),
                    recovery_probe_task=task,recovery_next_at=timezone.now(),recovery_failures=1)
                begin_attempt(task)
                finish_task(task,{'status':'failed','networkRoute':{'route_id':previous_route,
                    'mode':'proxy','egress_verified':verified},'cause':{'code':'SITE_NETWORK_FAILURE'}},run)
                begin_attempt(task)
                finish_task(task,{'status':'failed','networkRoute':{'route_id':'primary',
                    'mode':'proxy','egress_verified':True},'cause':{'code':'SITE_NETWORK_FAILURE'}},run)
                self.assertEqual(Source.objects.get(pk=task.source_id).proxy_route_id,'primary')

    def test_no_configuration_preserves_direct_mode_and_cleans_inherited_route(self):
        with override_settings(PANEL_PROXY_CONFIG='',STATE_DIR=Path(self.folder.name)):
            source=Source.objects.get(pk='airindia')
            env,meta=routed_environment(source,{**self.env,'AIRFARE_UPSTREAM_PROXY':'stale',
                'AIRFARE_CHROME_PROXY_SERVER':'http://127.0.0.1:10000','AIRFARE_ROUTE_ID':'stale'})
            self.assertIsNone(meta)
            self.assertNotIn('AIRFARE_UPSTREAM_PROXY',env)
            self.assertNotIn('AIRFARE_CHROME_PROXY_SERVER',env)
            with patch.dict('os.environ',{},clear=True):self.assertEqual(routing_status(source)['mode'],'direct')

    def test_missing_credentials_fail_without_printing_secrets(self):
        with self.assertRaisesMessage(ProxyConfigurationError,'TEST_PROXY_PASSWORD'):
            routed_environment(Source.objects.get(pk='airindia'),{'TEST_PROXY_USER':'fixture-user'})

    def test_removed_route_id_on_denied_source_cannot_fall_back_to_direct(self):
        self.config['sources']['airindia']=[{'id':'direct','server':None},*self.routes];self.write()
        source=Source.objects.get(pk='airindia')
        source.proxy_route_id='removed';source.paused_reason='ACCESS_DENIED'
        _,meta=routed_environment(source,self.env)
        self.assertEqual(meta['route_id'],'primary')

    def test_expected_exit_is_validated_and_is_child_only(self):
        self.routes[0]['expected_exit_ip']='2001:0db8::1';self.write()
        env,_=routed_environment(Source.objects.get(pk='indigo'),self.env)
        self.assertEqual(env['AIRFARE_ROUTE_EXPECTED_IP'],'2001:db8::1')
        self.assertNotIn('AIRFARE_ROUTE_EXPECTED_IP',self.env)
        self.routes[0]['expected_exit_ip']='not-an-ip';self.write()
        with self.assertRaises(ProxyConfigurationError):
            routed_environment(Source.objects.get(pk='indigo'),self.env)

    def test_duplicate_expected_exit_ips_are_not_a_distinct_pool(self):
        for route in self.routes:
            route['expected_exit_ip']='198.51.100.7'
        self.write()
        with self.assertRaises(ProxyConfigurationError):
            routed_environment(Source.objects.get(pk='indigo'),self.env)

    def test_child_receives_only_its_selected_credentials(self):
        self.config['sources']['indigo']=[{'id':'other','server':'http://127.0.0.1:18082',
            'username_env':'OTHER_USER','password_env':'OTHER_SECRET'}];self.write()
        parent={**self.env,'INDIGO_PROXY_USERNAME':'other-user','INDIGO_PROXY_PASSWORD':'other-secret',
            'AKASA_PROXY_PASSWORD':'akasa-secret','OTHER_USER':'custom-user','OTHER_SECRET':'custom-secret'}
        child,_=routed_environment(Source.objects.get(pk='airindia'),parent)
        for name in ['TEST_PROXY_USER','TEST_PROXY_PASSWORD','OTHER_USER','OTHER_SECRET',
                'INDIGO_PROXY_USERNAME','INDIGO_PROXY_PASSWORD','AKASA_PROXY_PASSWORD']:
            self.assertNotIn(name,child)
            self.assertIn(name,parent)
        upstream=json.loads(child['AIRFARE_UPSTREAM_PROXY'])
        self.assertEqual(upstream['username'],'fixture-user')
        self.assertEqual(upstream['password'],'fixture-secret')

    def test_legacy_single_proxy_keeps_its_own_configuration_only(self):
        self.config['sources']['airindia']=[];self.write()
        child,_=routed_environment(Source.objects.get(pk='airindia'),{
            'AIRINDIA_PROXY_SERVER':'http://127.0.0.1:8080','AIRINDIA_PROXY_PASSWORD':'own',
            'INDIGO_PROXY_PASSWORD':'other'})
        self.assertEqual(child['AIRINDIA_PROXY_PASSWORD'],'own')
        self.assertNotIn('INDIGO_PROXY_PASSWORD',child)

    def test_broken_other_airline_pool_does_not_disable_healthy_source(self):
        self.config['sources']['indigo']=[{'id':'bad','server':'not a proxy'}];self.write()
        _,meta=routed_environment(Source.objects.get(pk='airindia'),self.env)
        self.assertEqual(meta['route_id'],'primary')

    def test_direct_route_switches_after_denial_and_never_becomes_a_silent_fallback(self):
        self.config['sources']['airindia']=[{'id':'direct','server':None},*self.routes];self.write()
        run=create_run({'sources':['airindia'],'routes':['DEL-BOM'],'windows':[7]})
        task=run.tasks.select_related('source','route','run').first()
        env,route=routed_environment(task.source,self.env)
        self.assertEqual(route['mode'],'direct')
        self.assertNotIn('AIRFARE_UPSTREAM_PROXY',env)
        finish_task(task,{'status':'blocked','networkRoute':route,'cause':{'code':'ACCESS_DENIED'}},run)
        source=Source.objects.get(pk='airindia')
        self.assertEqual(source.proxy_route_id,'primary')
        # A block known before installing routing also goes straight to a proxy.
        source.proxy_route_id=''
        env,route=routed_environment(source,self.env)
        self.assertEqual(route['route_id'],'primary')
        # After the last proxy fails, return to the first proxy, never to direct.
        Source.objects.filter(pk=source.pk).update(proxy_route_id='backup')
        source.refresh_from_db()
        _,route=routed_environment(source,self.env)
        begin_attempt(task)
        finish_task(task,{'status':'blocked','networkRoute':route,'cause':{'code':'ACCESS_DENIED'}},run)
        source.refresh_from_db()
        self.assertEqual(source.proxy_route_id,'primary')


class ProxyRotationBatchTests(TransactionTestCase):
    def test_all_225_fixture_searches_finish_after_isolated_airline_proxy_switches(self):
        # This checks queue/retry behaviour in a disposable test DB. It does not
        # submit airline searches or claim that fixture endpoints are real exits.
        bootstrap()
        with tempfile.TemporaryDirectory() as folder:
            config=Path(folder)/'routes.json'
            pool=[{'id':'primary','server':'http://127.0.0.1:18080'},
                {'id':'backup','server':'http://127.0.0.1:18081'}]
            slugs=['akasa','airindia','indigo','express','spicejet']
            config.write_text(json.dumps({'sources':{s:pool for s in slugs}}))
            clock=timezone.now();calls=[];failures=set()
            with override_settings(PANEL_PROXY_CONFIG=str(config)):
                run=create_run({'sources':slugs,'routes':ROUTES,'windows':WINDOWS,'auto_retry':False})
                ids=set(run.tasks.values_list('pk',flat=True))
                self.assertEqual(len(ids),225)
                def collect(run_id,slug,task_ids,agent_id=None):
                    close_old_connections()
                    for task_id in task_ids:
                        task=Task.objects.select_related('source','route','run').get(pk=task_id)
                        _,route=routed_environment(task.source,{})
                        calls.append((task.pk,slug,route['route_id']))
                        if task.status=='retry_wait':begin_attempt(task)
                        if slug in {'airindia','indigo'} and slug not in failures:
                            failures.add(slug)
                            result={'status':'blocked','cause':{'code':'ACCESS_DENIED'}}
                        else:result={'status':'empty','evidenceVerified':True}
                        finish_task(task,{**result,'networkRoute':route},task.run)
                        if result['status']=='blocked':break
                    close_old_connections()
                with patch('desk.services.recovery.timezone.now',return_value=clock), \
                        patch('desk.services.execution.source_ready_at',return_value=None), \
                        patch('desk.services.execution.process_source',side_effect=collect):
                    run_collection(run,'fixture-owner-before-retry')
                run.refresh_from_db()
                self.assertEqual(run.status,'retry_wait')
                self.assertEqual(run.tasks.filter(status='empty').count(),135)
                for source in Source.objects.filter(pk__in=slugs):
                    self.assertEqual(source.proxy_route_id,'backup' if source.pk in failures else 'primary')
                with patch('desk.services.recovery.timezone.now',return_value=clock+timedelta(seconds=300)), \
                        patch('desk.services.execution.source_ready_at',return_value=None), \
                        patch('desk.services.execution.process_source',side_effect=collect):
                    run_collection(run,'fixture-owner-after-restart')
                run.refresh_from_db()
                self.assertEqual(run.status,'complete')
                self.assertEqual(set(run.tasks.values_list('pk',flat=True)),ids)
                self.assertEqual(run.tasks.filter(status='empty',evidence_verified=True).count(),225)
                self.assertEqual(len(calls),227)
                self.assertEqual(run.tasks.filter(attempts__status='blocked').count(),2)
                for source in Source.objects.filter(pk__in=slugs):
                    self.assertEqual(source.paused_reason,'')
