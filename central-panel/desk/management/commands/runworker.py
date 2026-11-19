import os
import signal
import socket
import threading
import time
import uuid
from django.core.management.base import BaseCommand
from django.core.management.base import CommandError
from django.conf import settings
from django.db import close_old_connections
from django.db.models import Q
from django.utils import timezone
from desk.models import Run, WorkerHeartbeat, Diagnostic
from desk.services.execution import recover_workers, schedule_due, run_collection, run_diagnostic


class Command(BaseCommand):
    help = 'Durable central collection worker and scheduler. Run separately from the web server.'

    def add_arguments(self, parser):
        parser.add_argument('--once', action='store_true')

    def handle(self, *args, **options):
        # SQLite prototype: one orchestration owner, including across restarts.
        lock = open(settings.STATE_DIR / 'worker.lock', 'a+')
        try:
            if os.name == 'posix':
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            else:
                import msvcrt
                lock.seek(0); lock.write('0'); lock.flush(); lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            lock.close()
            raise CommandError('A central worker already owns this state directory.')
        recover_workers()
        worker_id = uuid.uuid4().hex
        worker = WorkerHeartbeat.objects.create(id=worker_id, pid=os.getpid(), host=socket.gethostname())
        stopping = threading.Event()
        def stop(*_):
            stopping.set()
            Run.objects.filter(worker_id=worker_id, status='running').update(stop_requested=True)
        signal.signal(signal.SIGTERM, stop); signal.signal(signal.SIGINT, stop)
        def heartbeat():
            while not stopping.wait(3):
                close_old_connections()
                WorkerHeartbeat.objects.filter(pk=worker_id).update(last_seen=timezone.now())
        thread = threading.Thread(target=heartbeat, daemon=True); thread.start()
        self.stdout.write(f'Central worker {worker_id[:8]} ready.')
        try:
            while not stopping.is_set():
                schedule_due()
                run = Run.objects.filter(Q(status='queued') | Q(status='retry_wait', tasks__status='retry_wait', tasks__next_retry_at__lte=timezone.now())
                    | Q(status='retry_wait', tasks__status='queued')).distinct().order_by('created_at').first()
                if run:
                    WorkerHeartbeat.objects.filter(pk=worker_id).update(status='collecting')
                    run_collection(run, worker_id)
                else:
                    diagnostic = Diagnostic.objects.filter(status='queued').select_related('source').first()
                    if diagnostic:
                        WorkerHeartbeat.objects.filter(pk=worker_id).update(status='testing')
                        run_diagnostic(diagnostic)
                WorkerHeartbeat.objects.filter(pk=worker_id).update(status='idle', last_seen=timezone.now())
                if options['once']:
                    break
                stopping.wait(1)
        finally:
            stopping.set()
            WorkerHeartbeat.objects.filter(pk=worker_id).update(status='stopped', last_seen=timezone.now())
            lock.close()
