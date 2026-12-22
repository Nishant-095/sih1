import json

from django.core.management.base import BaseCommand, CommandError

from desk.services.cabin_repair import repair_indigo_cabins


class Command(BaseCommand):
    help = 'Classify saved generic Indigo fares from evidence. Defaults to a read-only dry run.'

    def add_arguments(self, parser):
        parser.add_argument('--apply', action='store_true', help='Persist evidence-backed cabin labels.')
        parser.add_argument('--limit', type=int, help='Inspect at most this many quotes.')
        parser.add_argument('--json', action='store_true', help='Print the full audit report as JSON.')

    def handle(self, *args, **options):
        try:
            report = repair_indigo_cabins(apply=options['apply'], limit=options['limit'])
        except (ValueError, OSError) as error:
            raise CommandError(str(error)) from error
        if options['json']:
            self.stdout.write(json.dumps(report, ensure_ascii=False, indent=2))
            return
        self.stdout.write(self.style.SUCCESS(('Applied' if options['apply'] else 'Dry run')
            + f": examined={report['examined']} classified={report['classified']} "
            + f"skipped={report['skipped']} updated={report['updated']}"))
