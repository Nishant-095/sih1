import io
import signal
import tempfile
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch
from django.db import ProgrammingError
from django.test import TransactionTestCase, override_settings
from desk.management.commands.runworker import Command
from desk.models import Run, WorkerHeartbeat


class WorkerShutdownTests(TransactionTestCase):
    def run_worker(self, collect=None):
        handlers = {}

        def register(value, handler):
            if callable(handler):
                handlers[value] = handler
            return signal.SIG_DFL

        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            stack.enter_context(override_settings(STATE_DIR=Path(directory)))
            prefix = 'desk.management.commands.runworker.'
            for name in ['recover_workers', 'schedule_due', 'prepare_access_recoveries']:
                stack.enter_context(patch(prefix + name))
            stack.enter_context(patch(prefix + 'collection_capacity', return_value={
                'source_workers': 1, 'max_agents': 1,
                'total_bytes': 8 * 1024**3, 'available_bytes': 4 * 1024**3}))
            registered = stack.enter_context(patch(prefix + 'signal.signal', side_effect=register))
            if collect:
                stack.enter_context(patch(prefix + 'run_collection', side_effect=lambda run, worker:
                    collect(run, worker, handlers[signal.SIGTERM])))
            Command(stdout=io.StringIO()).handle(once=True)
            self.assertEqual(registered.call_args_list[-2].args, (signal.SIGTERM, signal.SIG_DFL))
            self.assertEqual(registered.call_args_list[-1].args, (signal.SIGINT, signal.SIG_DFL))
        return handlers[signal.SIGTERM]

    def test_late_repeated_stop_cannot_access_a_closed_database(self):
        handler = self.run_worker()
        self.assertEqual(WorkerHeartbeat.objects.get().status, 'stopped')
        with patch('desk.management.commands.runworker.Run.objects.filter',
                side_effect=ProgrammingError('Cannot operate on a closed database.')) as database:
            handler(signal.SIGTERM, None)
            handler(signal.SIGTERM, None)
            database.assert_not_called()

    def test_active_stop_requests_cancellation_once_and_restores_handlers(self):
        run = Run.objects.create(status='queued')

        def collect(current, worker, handler):
            current.status = 'running'; current.worker_id = worker; current.save()
            handler(signal.SIGTERM, None)
            with self.assertNumQueries(0):
                handler(signal.SIGTERM, None)
            current.refresh_from_db()
            self.assertTrue(current.stop_requested)
            current.status = 'cancelled'; current.save()

        self.run_worker(collect)
        run.refresh_from_db()
        self.assertTrue(run.stop_requested)
        self.assertEqual(run.status, 'cancelled')
        self.assertEqual(WorkerHeartbeat.objects.get().status, 'stopped')
