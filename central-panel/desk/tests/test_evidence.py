import json
import tempfile
from datetime import timedelta
from pathlib import Path
from django.contrib.auth import get_user_model
from django.test import TransactionTestCase, override_settings
from django.utils import timezone
from desk.models import Source, Run, Task, Route
from desk.services.catalog import bootstrap
from desk.services.evidence import runtime_evidence, screenshot_path, indigo_network_failure, search_directory
from desk.services.execution import begin_attempt, finish_task


# Closing a streamed response sends request_finished and may close its real
# database connection; do not wrap these HTTP lifecycle checks in TestCase's
# class-wide transaction (in-memory SQLite used to mask that distinction).
class RuntimeEvidenceTests(TransactionTestCase):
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

    def test_indigo_transport_mode_is_normalized_without_inventing_process_evidence(self):
        source=Source.objects.get(pk='indigo')
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            root=Path(directory)
            for recorded, expected in [('headless-cdp','headless'),('headed-cdp','headed'),
                    ('virtual-display-cdp','background'),('headless-unknown',None)]:
                (root/'manifest.json').write_text(json.dumps({'browserMode':recorded}))
                report=runtime_evidence(source,root)
                self.assertEqual(report['recorded_mode'],expected)
                self.assertIsNone(report['observed_headless_argument'])
                self.assertEqual(report['mode_evidence'],'recorded_configuration' if expected else 'unavailable')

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

    def test_virtual_display_requires_its_own_display_evidence_and_no_headless_flag(self):
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            root=Path(directory)
            valid={'browserMode':'background','browserDisplay':'virtual','nativeHeadless':False,
                'virtualDisplay':{'kind':'virtual','driver':'Xvfb','pid':123,'display':':42','owned':True},
                'processEvidence':{'pid':124,'evidenceSource':'linux-proc-cmdline','observedHeadlessArgument':None}}
            for change,expected in [({},True),({'virtualDisplay':None},False),
                    ({'browserDisplay':'desktop'},False),
                    ({'processEvidence':{'pid':124,'evidenceSource':'linux-proc-cmdline','observedHeadlessArgument':'--headless=new'}},False)]:
                with self.subTest(change=change):
                    (root/'manifest.json').write_text(json.dumps({**valid,**change}))
                    task=self.task(root); task.run.browser_mode='background'; task.run.save()
                    begin_attempt(task)
                    finish_task(task,{'status':'empty','evidenceVerified':True,'runRoot':str(root)},task.run)
                    self.assertEqual(task.evidence_verified,expected)
                    self.assertEqual(task.status,'empty' if expected else 'failed')
                    if not expected:self.assertEqual(task.cause_code,'BROWSER_MODE_MISMATCH')

    def test_missing_virtual_display_startup_error_is_preserved(self):
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            root=Path(directory);(root/'manifest.json').write_text(json.dumps({'browserMode':'background'}))
            task=self.task(root);task.run.browser_mode='background';task.run.save()
            begin_attempt(task)
            finish_task(task,{'status':'failed','runRoot':str(root),
                'cause':{'code':'VIRTUAL_DISPLAY_UNAVAILABLE','detail':'Install Xvfb'}},task.run)
            self.assertEqual(task.cause_code,'VIRTUAL_DISPLAY_UNAVAILABLE')
            self.assertEqual(task.status,'failed')

    def test_indigo_later_date_directory_keeps_its_own_query_fares_and_parent_mode(self):
        self.source=Source.objects.get(pk='indigo')
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            root=Path(directory)
            (root/'manifest.json').write_text(json.dumps({'browserMode':'virtual-display-cdp',
                'browserDisplay':'virtual','nativeHeadless':False,
                'virtualDisplay':{'kind':'virtual','driver':'Xvfb','pid':123,'display':':42','owned':True},
                'browserProcess':{'pid':124,'evidenceSource':'linux-proc-cmdline','observedHeadlessArgument':None}}))
            task=self.task(root);task.run.browser_mode='background';task.run.save()
            query={'origin':task.route.origin,'destination':task.route.destination,'travelDate':str(task.travel_date)}
            search=root/f'02-{query["origin"]}-{query["destination"]}-{query["travelDate"]}'
            search.mkdir()
            (search/'result.json').write_text(json.dumps({'query':query,'status':'ok',
                'collectedAt':timezone.now().isoformat(),'fares':[{**query,'flight':'6E 1234',
                'price':{'currency':'INR','base':800,'taxesAndFees':200,'displayedTotal':1000}}]}))
            begin_attempt(task)
            finish_task(task,{'status':'ok','evidenceVerified':True,'runRoot':str(search)},task.run)
            self.assertEqual(task.status,'ok',task.cause_detail)
            self.assertTrue(task.verification['runtime']['virtual_display_recorded'])
            self.assertEqual(task.quotes.get().travel_date,task.travel_date)
            self.assertEqual(task.quotes.get().total,1000)

    def test_all_airlines_ingest_each_numbered_route_date_and_show_its_screenshot(self):
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            for source in Source.objects.filter(kind='airline'):
                root=Path(directory)/source.pk;root.mkdir()
                (root/'manifest.json').write_text(json.dumps({'browserMode':'headless'}))
                run=Run.objects.create(browser_mode='headless')
                route=Route.objects.get(origin='DEL',destination='BOM')
                for index,window in enumerate([1,7,15,30,45],1):
                    task=Task.objects.create(run=run,source=source,route=route,window=window,
                        travel_date=timezone.localdate()+timedelta(days=window))
                    query={'origin':'DEL','destination':'BOM','travelDate':str(task.travel_date)}
                    search=root/f'{index:02d}-DEL-BOM-{task.travel_date}';search.mkdir()
                    result={'query':query,'status':'ok','collectedAt':timezone.now().isoformat(),
                        'fares':[{**query,'flight':'AI 123','price':{'currency':'INR',
                            'base':800,'taxesAndFees':200,'displayedTotal':1000+index}}]}
                    # Keep each date's components consistent with its distinct total.
                    result['fares'][0]['price']['base']=800+index
                    (search/'result.json').write_text(json.dumps(result))
                    image=search/'results.png';image.write_bytes(b'\x89PNG\r\n\x1a\npng fixture')
                    begin_attempt(task)
                    finish_task(task,{'status':'ok','evidenceVerified':True,'runRoot':str(root)},run)
                    self.assertEqual(task.status,'ok',task.cause_detail)
                    self.assertEqual(task.evidence_path,str(search))
                    self.assertEqual(task.quotes.get().total,1000+index)
                    self.assertEqual(screenshot_path(task),image)
                    task.evidence_path=str(root)
                    self.assertEqual(screenshot_path(task),image)

    def test_route_result_lookup_rejects_ambiguous_dates_and_symlink_escapes(self):
        with tempfile.TemporaryDirectory() as directory, tempfile.TemporaryDirectory() as outside, \
                override_settings(STATE_DIR=Path(directory)):
            root=Path(directory);task=self.task(root)
            suffix=f'{task.route.origin}-{task.route.destination}-{task.travel_date}'
            for index in [1,2]:
                search=root/f'{index:02d}-{suffix}';search.mkdir()
                (search/'result.json').write_text('{}')
            with self.assertRaisesMessage(ValueError,'found 2'):
                search_directory(task)
            (root/f'02-{suffix}'/'result.json').unlink();(root/f'02-{suffix}').rmdir()
            file=root/f'01-{suffix}'/'result.json';file.unlink()
            target=Path(outside)/'result.json';target.write_text('{}')
            file.symlink_to(target)
            with self.assertRaisesMessage(ValueError,'escaped'):
                search_directory(task)
            self.assertIsNone(screenshot_path(task))

    def test_unsubmitted_route_date_has_no_screenshot_without_breaking_task_details(self):
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            task=self.task(Path(directory))
            self.assertIsNone(screenshot_path(task))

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

    def test_screenshots_support_all_collector_evidence_shapes_and_prefer_results(self):
        shapes = [
            {'evidence': {'resultScreenshot': {'file':'result.png'}}},
            {'evidence': [{'screenshot':'home.png'}, {'screenshot':'result.png'}]},
            {'emptyEvidence': {'resultScreenshot':'result.png'}},
            {'failureEvidence': {'screenshot':'result.png'}},
            {'fares':[{'evidence':{'resultScreenshot':'result.png'}}]},
        ]
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            root=Path(directory)
            for name in ['home.png','result.png']:
                (root/name).write_bytes(b'\x89PNG\r\n\x1a\npng fixture')
            task=self.task(root)
            for shape in shapes:
                with self.subTest(shape=shape):
                    (root/'result.json').write_text(json.dumps(shape))
                    self.assertEqual(screenshot_path(task),root/'result.png')
            for malformed in [None,42,'invalid',[None,42,'invalid']]:
                (root/'result.json').write_text(json.dumps({'evidence':malformed}))
                self.assertIsNone(screenshot_path(task))

    def indigo_request_fixture(self, root):
        self.source = Source.objects.get(pk='indigo')
        task = self.task(root)
        query = {'origin':task.route.origin, 'destination':task.route.destination,
            'travelDate':str(task.travel_date)}
        saved = {'query':query, 'status':'failed', 'fares':[],
            'cause':{'code':'EMPTY_RESULTS'},
            'attempts':[{'number':1, 'startedAt':'2026-11-27T14:15:00.000Z'}]}
        (root/'result.json').write_text(json.dumps(saved))
        item = {'status':'failed', 'cause':saved['cause'], 'runRoot':str(root)}
        event = {'at':'2026-11-27T14:16:03.614Z', 'failed':'net::ERR_FAILED',
            'url':'https://api-prod-skyplus.goindigo.in/flightsearch/v3/flight/search'}
        (root/'network.json').write_text(json.dumps([event]))
        return task, saved, item, event

    def test_failed_indigo_request_retries_in_five_minutes_without_changing_original_evidence(self):
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            root=Path(directory)
            task,saved,item,event=self.indigo_request_fixture(root)
            original=(root/'result.json').read_bytes()
            task.run.auto_retry=True; task.run.max_attempts=2; task.run.retry_delay=300; task.run.save()
            begin_attempt(task); before=timezone.now()
            finish_task(task,item,task.run)
            self.assertEqual(task.status,'retry_wait')
            self.assertEqual(task.cause_code,'SITE_NETWORK_FAILURE')
            self.assertGreaterEqual(task.next_retry_at,before+timedelta(seconds=300))
            self.assertLess(task.next_retry_at,timezone.now()+timedelta(seconds=301))
            self.assertFalse(task.evidence_verified); self.assertFalse(task.quotes.exists())
            self.assertEqual((root/'result.json').read_bytes(),original)
            self.assertEqual(task.verification['failure_classification']['original_code'],'EMPTY_RESULTS')

    def test_indigo_explicit_http_rejection_takes_precedence_over_empty_ui_and_transport_error(self):
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            root=Path(directory); task,saved,item,event=self.indigo_request_fixture(root)
            for status,code in [(403,'ACCESS_DENIED'),(401,'ACCESS_DENIED'),(429,'RATE_LIMITED')]:
                (root/'network-diagnostics-attempt-1.json').write_text(json.dumps({'events':[
                    {**event,'method':'POST','kind':'response_status','status':status}]}))
                self.assertEqual(indigo_network_failure(task,item)['code'],code)

    def test_indigo_network_classification_requires_matching_current_flight_request(self):
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            root=Path(directory); task,saved,item,event=self.indigo_request_fixture(root)
            unrelated=[{**event,'at':'2026-11-27T14:14:00.000Z'},
                {**event,'url':'https://example.com/flightsearch/v3/flight/search'},
                {**event,'url':'https://api-prod-skyplus.goindigo.in/analytics'},
                {**event,'method':'OPTIONS','status':403},
                {**event,'failed':None,'status':200}]
            (root/'network.json').write_text(json.dumps(unrelated))
            self.assertIsNone(indigo_network_failure(task,item))
            (root/'network.json').write_text(json.dumps([event]))
            saved['query']['destination']='BLR'
            (root/'result.json').write_text(json.dumps(saved))
            self.assertIsNone(indigo_network_failure(task,item))
            self.assertIsNone(indigo_network_failure(task,{**item,'status':'ok'}))

    def test_indigo_request_evidence_cannot_escape_run_or_override_other_airlines(self):
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            root=Path(directory); run=root/'run'; run.mkdir()
            task,saved,item,event=self.indigo_request_fixture(run)
            outside=root/'outside.json'; outside.write_text((run/'network.json').read_text())
            (run/'network.json').unlink(); (run/'network.json').symlink_to(outside)
            self.assertIsNone(indigo_network_failure(task,item))
            task.source=Source.objects.get(pk='airindia')
            self.assertIsNone(indigo_network_failure(task,item))
