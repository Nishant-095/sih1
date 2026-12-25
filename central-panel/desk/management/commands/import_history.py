from django.core.management.base import BaseCommand
from desk.models import Source
from desk.services.importing import import_saved


class Command(BaseCommand):
    help = 'Reverify and import local collector history. Never trust the saved success flag alone.'

    def add_arguments(self, parser):
        parser.add_argument('--source')
        parser.add_argument('--limit', type=int)

    def handle(self, *args, **options):
        sources = Source.objects.filter(kind='airline')
        if options['source']:
            sources = sources.filter(slug=options['source'])
        for source in sources:
            report = import_saved(source, options['limit'])
            self.stdout.write(f'{source.name}: {report}')
