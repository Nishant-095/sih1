"""Schedule removal must stop future occurrences without erasing observations."""
from datetime import timedelta
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import IntegrityError
from django.test import Client, TestCase
from django.utils import timezone

from desk.models import ApiKey, Attempt, Audit, Event, Quote, Run, Schedule, Task
from desk.services.catalog import bootstrap
from desk.services.execution import schedule_due
from desk.services.planning import create_run


class ScheduleDeletionTests(TestCase):
    def setUp(self):
        bootstrap()
        self.admin = get_user_model().objects.create_user(
            'schedule-admin', is_staff=True, is_superuser=True)
        self.client.force_login(self.admin)
        self.schedule = Schedule.objects.create(
            name='Old domestic collection', created_by=self.admin,
            sources=['airindia'], routes=['DEL-BOM'], windows=[7],
            frequency='interval', interval_minutes=60,
            next_run_at=timezone.now() - timedelta(minutes=1))
        self.schedule_id = self.schedule.pk
        self.url = f'/api/v1/schedules/{self.schedule_id}/'

    def scheduled_run(self):
        return create_run({
            'sources': ['airindia'], 'routes': ['DEL-BOM'], 'windows': [7],
            'browser_mode': 'headless',
        }, actor=self.admin, schedule=self.schedule)

    def test_missing_schedule_and_repeated_delete_return_json_404(self):
        self.assertEqual(self.client.delete(self.url).status_code, 200)
        response = self.client.delete(self.url)
        self.assertEqual(response.status_code, 404)
        self.assertEqual(response.json(), {'error': 'Schedule not found.'})
        self.assertEqual(Audit.objects.filter(action='schedule.deleted').count(), 1)

    def test_collection_delete_and_unsupported_methods_do_not_remove_schedules(self):
        for method, url in [('delete', '/api/v1/schedules/'), ('put', self.url),
                            ('patch', self.url)]:
            with self.subTest(method=method, url=url):
                response = getattr(self.client, method)(url)
                self.assertEqual(response.status_code, 405)
                self.assertTrue(Schedule.objects.filter(pk=self.schedule_id).exists())

    def test_real_csrf_token_allows_deletion(self):
        client = Client(enforce_csrf_checks=True)
        client.force_login(self.admin)
        self.assertEqual(client.get('/workspace/scheduler/').status_code, 200)
        token = client.cookies['csrftoken'].value
        response = client.delete(self.url, HTTP_X_CSRFTOKEN=token)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {'id': self.schedule_id, 'deleted': True})

    def test_read_only_bearer_key_cannot_delete_schedule(self):
        import hashlib
        ApiKey.objects.create(name='Observer', digest=hashlib.sha256(b'read-only').hexdigest())
        self.client.logout()
        response = self.client.delete(self.url, HTTP_AUTHORIZATION='Bearer read-only')
        self.assertEqual(response.status_code, 401)
        self.assertTrue(Schedule.objects.filter(pk=self.schedule_id).exists())

    def test_delete_keeps_runs_tasks_attempts_events_quotes_and_browser_state(self):
        run = self.scheduled_run()
        run.status = 'running'
        run.worker_id = 'live-worker'
        run.save()
        task = run.tasks.get()
        task.status = 'running'
        task.worker = 'airindia-agent-1'
        task.external_id = 'saved-source-job'
        task.evidence_path = '/saved-evidence/task'
        task.save()
        attempt = Attempt.objects.create(task=task, number=1,
            evidence_path='/saved-evidence/attempt')
        event = Event.objects.create(run=run, task=task, stage='waiting_for_fares')
        quote = Quote.objects.create(task=task, source=task.source, route=task.route,
            fingerprint='a' * 64, collected_at=timezone.now(),
            travel_date=task.travel_date, window=task.window,
            carrier='AI', flight='AI 123', total='3500.00')
        before = {
            'task': Task.objects.filter(pk=task.pk).values().get(),
            'attempt': Attempt.objects.filter(pk=attempt.pk).values().get(),
            'event': Event.objects.filter(pk=event.pk).values().get(),
            'quote': Quote.objects.filter(pk=quote.pk).values().get(),
        }

        self.assertEqual(self.client.delete(self.url).status_code, 200)
        run.refresh_from_db()
        self.assertIsNone(run.schedule_id)
        self.assertEqual((run.status, run.worker_id, run.stop_requested),
            ('running', 'live-worker', False))
        self.assertEqual(Task.objects.filter(pk=task.pk).values().get(), before['task'])
        self.assertEqual(Attempt.objects.filter(pk=attempt.pk).values().get(), before['attempt'])
        self.assertEqual(Event.objects.filter(pk=event.pk).values().get(), before['event'])
        self.assertEqual(Quote.objects.filter(pk=quote.pk).values().get(), before['quote'])
        audit = Audit.objects.get(action='schedule.deleted', target=str(self.schedule_id))
        self.assertEqual(audit.detail['preserved_runs'], [str(run.pk)])
        self.assertEqual(audit.actor, self.admin)
        schedule_due(timezone.now() + timedelta(days=2))
        self.assertEqual(Run.objects.count(), 1)

    def test_scheduler_stale_candidate_does_not_recreate_deleted_schedule(self):
        # Reproduce deletion after the worker reads due rows but before its claim.
        def delete_before_claim(schedule, now):
            self.assertEqual(self.client.delete(self.url).status_code, 200)
            return now + timedelta(hours=1)

        with patch('desk.services.execution.next_occurrence', side_effect=delete_before_claim):
            schedule_due(timezone.now())
        self.assertFalse(Schedule.objects.filter(pk=self.schedule_id).exists())
        self.assertFalse(Run.objects.exists())

    def test_scheduler_claim_before_delete_preserves_queued_occurrence(self):
        # If the occurrence commits first, removing its schedule must keep it.
        def claim_then_delete(*args):
            run = create_run(*args)
            self.assertEqual(self.client.delete(self.url).status_code, 200)
            return run

        with patch('desk.services.execution.create_run', side_effect=claim_then_delete):
            schedule_due(timezone.now())
        run = Run.objects.get()
        self.assertIsNone(run.schedule_id)
        self.assertEqual(run.status, 'queued')
        self.assertEqual(run.tasks.count(), 1)
        schedule_due(timezone.now() + timedelta(days=2))
        self.assertEqual(Run.objects.count(), 1)

    def test_failed_delete_rolls_back_its_audit_entry(self):
        with patch.object(Schedule, 'delete', side_effect=IntegrityError('Cannot remove schedule')):
            response = self.client.delete(self.url)
        self.assertEqual(response.status_code, 400)
        self.assertTrue(Schedule.objects.filter(pk=self.schedule_id).exists())
        self.assertFalse(Audit.objects.filter(action='schedule.deleted').exists())
