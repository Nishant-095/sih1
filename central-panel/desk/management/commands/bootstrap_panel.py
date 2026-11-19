from django.core.management.base import BaseCommand
from desk.services.catalog import bootstrap


class Command(BaseCommand):
    help = 'Create the source registry and editable reference basket without sample fares.'

    def handle(self, *args, **options):
        bootstrap()
        self.stdout.write(self.style.SUCCESS('Sources and reference basket ready. No fabricated fares were added.'))
