from concurrent.futures import ThreadPoolExecutor
from django.core.management.base import BaseCommand
from django.utils import timezone
from desk.models import Source
from desk.services.policy import inspect_robots


class Command(BaseCommand):
    help = 'Inspect first-party robots files without starting any airfare searches.'

    def add_arguments(self, parser):
        parser.add_argument('--all', action='store_true', help='Also inspect registered OTA extension slots.')

    def handle(self, *args, **options):
        sources = list(Source.objects.all() if options['all'] else Source.objects.filter(kind='airline'))
        with ThreadPoolExecutor(max_workers=3) as pool:
            reports = list(pool.map(inspect_robots, sources))
        for source, report in zip(sources, reports):
            Source.objects.filter(pk=source.pk).update(robots_report=report, robots_checked_at=timezone.now())
            self.stdout.write(f'{source.name}: HTTP {report.get("status")}; navigation allowed={report.get("allowed")}; {report.get("reason", "")}')
