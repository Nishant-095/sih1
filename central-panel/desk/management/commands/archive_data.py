import uuid
import sqlite3
from pathlib import Path
from django.conf import settings
from django.core.management.base import BaseCommand, CommandError
from django.utils import timezone
from desk.services.storage import archive_database


class Command(BaseCommand):
    help = 'Create a consistent private SQLite backup, observation CSV and evidence manifest for future backtesting.'

    def add_arguments(self, parser):
        parser.add_argument('--output', type=Path, help='New directory; existing directories are never overwritten.')

    def handle(self, *args, **options):
        database = settings.DATABASES['default']
        if database['ENGINE'] != 'django.db.backends.sqlite3':
            raise CommandError('This archive command supports SQLite; use the database-native backup tool for other engines.')
        output = options['output'] or settings.STATE_DIR / 'archives' / (
            timezone.now().strftime('%Y%m%dT%H%M%SZ') + '-' + uuid.uuid4().hex[:8])
        try:
            manifest = archive_database(database['NAME'], output)
        except (OSError, ValueError, sqlite3.DatabaseError) as error:
            raise CommandError(str(error)) from error
        self.stdout.write(self.style.SUCCESS(
            f"Archived {manifest['counts']['quote']} observations across "
            f"{manifest['observed_collection_days']} real collection days to {output.resolve()}"))
