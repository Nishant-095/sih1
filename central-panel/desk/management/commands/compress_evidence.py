from pathlib import Path
from django.conf import settings
from django.core.management.base import BaseCommand
from desk.services.catalog import SOURCES
from desk.services.evidence_archive import compress_evidence_tree, prune_session_caches


class Command(BaseCommand):
    help = 'Compress raw collector evidence snapshots with zstd and prune regenerable browser caches.'

    def add_arguments(self, parser):
        parser.add_argument('--include-collectors', action='store_true',
            help='Also compress historical runs/web-runs folders inside each collector package.')
        parser.add_argument('--prune-sessions', action='store_true',
            help='Also clear regenerable Chrome caches and optional ML/TTS models from .session profiles.')
        parser.add_argument('--level', type=int, default=9, help='Zstd compression level (default 9).')

    def handle(self, *args, **options):
        level = options['level']
        roots = [settings.STATE_DIR / 'collector-runs']
        adapters = [row[2] for row in SOURCES if row[2]]
        if options['include_collectors']:
            for adapter in adapters:
                for sub in ('runs', 'web-runs'):
                    roots.append(settings.REPO_ROOT / adapter / sub)

        totals = {'dirs': 0, 'packed_files': 0, 'compressed_meta': 0, 'before_bytes': 0, 'after_bytes': 0}
        for root in roots:
            if not Path(root).is_dir():
                continue
            res = compress_evidence_tree(root, include_meta=True, level=level)
            for key in totals:
                totals[key] += res[key]

        saved_mb = (totals['before_bytes'] - totals['after_bytes']) / (1024 * 1024)
        self.stdout.write(self.style.SUCCESS(
            f"Compressed {totals['dirs']} dirs ({totals['packed_files']} snapshot files, "
            f"{totals['compressed_meta']} metadata files): "
            f"{totals['before_bytes'] / (1024 ** 2):.1f} MB -> {totals['after_bytes'] / (1024 ** 2):.1f} MB "
            f"(saved {saved_mb:.1f} MB)."))

        if options['prune_sessions']:
            pruned = prune_session_caches(settings.REPO_ROOT, adapters)
            self.stdout.write(self.style.SUCCESS(
                f"Pruned {pruned['removed_count']} Chrome cache/model entries "
                f"({pruned['freed_bytes'] / (1024 ** 2):.1f} MB freed)."))
