import hashlib
import secrets
from django.core.management.base import BaseCommand
from desk.models import ApiKey


class Command(BaseCommand):
    help = 'Create a read-only consumer key. The full secret is shown only once.'

    def add_arguments(self, parser):
        parser.add_argument('name')

    def handle(self, *args, **options):
        token = 'apix_' + secrets.token_urlsafe(32)
        ApiKey.objects.create(name=options['name'], prefix=token[:12], digest=hashlib.sha256(token.encode()).hexdigest())
        self.stdout.write(token)
