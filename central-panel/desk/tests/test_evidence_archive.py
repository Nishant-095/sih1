import hashlib
import io
import json
import subprocess
import tempfile
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

from django.conf import settings
from django.contrib.auth import get_user_model
from django.test import TransactionTestCase, override_settings
from django.utils import timezone

from desk.models import Quote, Route, Run, Source, Task
from desk.services.catalog import bootstrap
from desk.services.evidence import (
    has_screenshot, indigo_network_failure, runtime_evidence, screenshot_bytes, screenshot_path, search_directory,
)
from desk.services.evidence_archive import (
    SNAPSHOT_ARCHIVE, compress_evidence_tree, compress_snapshots_dir, prune_session_caches,
    read_artifact_bytes, read_artifact_json, unpacked_evidence_dir,
)
from desk.services.execution import process_source


PNG_BYTES = b'\x89PNG\r\n\x1a\n' + b'fake-png-payload-for-archive-tests' * 20


class FakeCollectorProcess:
    """Minimal collector process writing real files before emitting a verified snapshot."""

    def __init__(self, query, search_dir, fares):
        self.pid = 99999
        self._query = query
        self._search_dir = Path(search_dir)
        self._fares = fares
        self.stdin = io.StringIO()
        self.stdout = self._build_stdout()

    def _build_stdout(self):
        self._search_dir.parent.mkdir(parents=True, exist_ok=True)
        self._search_dir.mkdir(parents=True, exist_ok=True)
        (self._search_dir.parent / 'manifest.json').write_text(json.dumps({
            'browserMode': 'headless',
            'processEvidence': {'pid': 123, 'evidenceSource': 'linux-proc-cmdline', 'observedHeadlessArgument': '--headless=new'},
        }))
        (self._search_dir.parent / 'events.ndjson').write_text('{"event":"done"}\n')
        (self._search_dir.parent.parent.parent / 'jobs.json').write_text(json.dumps({'id': 'job-1'}))
        (self._search_dir / 'results-attempt-1.png').write_bytes(PNG_BYTES)
        (self._search_dir / 'results-attempt-1.html').write_text('<html><body><div>DEL BOM</div></body></html>' * 100)
        (self._search_dir / 'result.json').write_text(json.dumps({
            'query': self._query,
            'status': 'ok',
            'collectedAt': timezone.now().isoformat(),
            'evidence': {'resultScreenshot': {'file': 'results-attempt-1.png'}},
            'fares': self._fares,
        }))
        snapshot = {
            'type': 'snapshot',
            'id': 'job-1',
            'tasks': [{
                **self._query,
                'id': 'query-1',
                'status': 'ok',
                'evidenceVerified': True,
                'stage': 'complete',
                'runRoot': str(self._search_dir),
                'collectedAt': timezone.now().isoformat(),
                'fares': self._fares,
            }],
        }
        return io.StringIO(json.dumps(snapshot) + '\n')

    def poll(self):
        return 0

    def wait(self, timeout=None):
        return 0

    def send_signal(self, sig):
        pass


class EvidenceArchiveTests(TransactionTestCase):
    def setUp(self):
        bootstrap()
        self.source = Source.objects.get(pk='airindia')
        self.route = Route.objects.get(origin='DEL', destination='BOM')

    def test_compress_snapshots_dir_preserves_hashes_and_ui_screenshot_access(self):
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            root = Path(directory)
            batch = root / 'batch'
            search = batch / f'01-DEL-BOM-{timezone.localdate() + timedelta(days=7)}'
            search.mkdir(parents=True)
            (batch / 'manifest.json').write_text(json.dumps({'browserMode': 'headless'}))
            html_bytes = b'<html><body><h1>Fare 5400</h1></body></html>' * 200
            (search / 'results-attempt-1.html').write_bytes(html_bytes)
            (search / 'results-attempt-1.png').write_bytes(PNG_BYTES)
            result_payload = {
                'query': {'origin': 'DEL', 'destination': 'BOM', 'travelDate': str(timezone.localdate() + timedelta(days=7))},
                'status': 'ok',
                'evidence': {'resultScreenshot': {'file': 'results-attempt-1.png'}},
            }
            (search / 'result.json').write_text(json.dumps(result_payload))

            expected_html_sha = hashlib.sha256(html_bytes).hexdigest()
            expected_png_sha = hashlib.sha256(PNG_BYTES).hexdigest()

            summary = compress_evidence_tree(batch, include_meta=True)
            self.assertGreater(summary['before_bytes'], summary['after_bytes'])
            self.assertTrue((search / SNAPSHOT_ARCHIVE).is_file())
            self.assertTrue((search / 'result.json.zst').is_file())
            self.assertTrue((batch / 'manifest.json.zst').is_file())
            self.assertFalse((search / 'results-attempt-1.html').exists())
            self.assertFalse((search / 'results-attempt-1.png').exists())
            self.assertFalse((search / 'result.json').exists())

            # Bit-for-bit reading from archive works and preserves SHA-256.
            self.assertEqual(hashlib.sha256(read_artifact_bytes(search, search, 'results-attempt-1.html')).hexdigest(), expected_html_sha)
            self.assertEqual(hashlib.sha256(read_artifact_bytes(search, search, 'results-attempt-1.png')).hexdigest(), expected_png_sha)
            self.assertEqual(read_artifact_json(search, search, 'result.json'), result_payload)

            run = Run.objects.create(browser_mode='headless')
            task = Task.objects.create(
                run=run, source=self.source, route=self.route, window=7,
                travel_date=timezone.localdate() + timedelta(days=7),
                status='ok', evidence_verified=True, evidence_path=str(search),
            )
            self.assertEqual(search_directory(task), search.resolve())
            self.assertEqual(runtime_evidence(self.source, search)['recorded_mode'], 'headless')
            self.assertIsNone(screenshot_path(task))
            self.assertTrue(has_screenshot(task))
            self.assertEqual(screenshot_bytes(task), PNG_BYTES)

            # UI endpoints serve compressed PNGs cleanly to staff users.
            staff = get_user_model().objects.create_user('staff', is_staff=True)
            self.client.force_login(staff)
            ev_resp = self.client.get(f'/api/v1/tasks/{task.pk}/evidence/')
            self.assertEqual(ev_resp.status_code, 200)
            self.assertEqual(ev_resp.json()['screenshot_url'], f'/api/v1/tasks/{task.pk}/screenshot/')
            img_resp = self.client.get(ev_resp.json()['screenshot_url'])
            self.assertEqual(img_resp.status_code, 200)
            self.assertEqual(img_resp.content, PNG_BYTES)
            self.assertEqual(img_resp['Content-Type'], 'image/png')

            # Temporary unpacking restores exact directory for Node scripts.
            with unpacked_evidence_dir(search) as unpacked:
                self.assertEqual((unpacked / 'results-attempt-1.png').read_bytes(), PNG_BYTES)
                self.assertEqual((unpacked / 'results-attempt-1.html').read_bytes(), html_bytes)
                self.assertTrue((unpacked.parent / 'manifest.json').is_file())

    def test_compressed_symlink_escape_is_still_rejected(self):
        with tempfile.TemporaryDirectory() as directory, tempfile.TemporaryDirectory() as outside, \
                override_settings(STATE_DIR=Path(directory)):
            root = Path(directory)
            search = root / 'search'
            search.mkdir()
            target = Path(outside) / 'secret.json.zst'
            target.write_bytes(b'dummy')
            (search / 'result.json.zst').symlink_to(target)
            with self.assertRaisesMessage(ValueError, 'escaped'):
                read_artifact_json(search, search, 'result.json')

    def test_indigo_network_failure_reads_compressed_evidence(self):
        indigo = Source.objects.get(pk='indigo')
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            root = Path(directory)
            travel = timezone.localdate() + timedelta(days=7)
            query = {'origin': 'DEL', 'destination': 'BOM', 'travelDate': str(travel)}
            saved = {
                'query': query, 'status': 'failed', 'fares': [],
                'cause': {'code': 'EMPTY_RESULTS'},
                'attempts': [{'number': 1, 'startedAt': '2026-11-27T14:15:00.000Z'}],
            }
            (root / 'manifest.json').write_text(json.dumps({'browserMode': 'headless'}))
            (root / 'result.json').write_text(json.dumps(saved))
            (root / 'network.json').write_text(json.dumps([{
                'at': '2026-11-27T14:16:03.614Z', 'failed': 'net::ERR_FAILED',
                'url': 'https://api-prod-skyplus.goindigo.in/flightsearch/v3/flight/search',
            }]))
            compress_snapshots_dir(root)
            task = Task.objects.create(
                run=Run.objects.create(), source=indigo, route=self.route, window=7,
                travel_date=travel, evidence_path=str(root),
            )
            failure = indigo_network_failure(task, {'status': 'failed', 'cause': saved['cause'], 'runRoot': str(root)})
            self.assertEqual(failure['code'], 'SITE_NETWORK_FAILURE')

    def test_process_source_automatically_compresses_after_verification(self):
        with tempfile.TemporaryDirectory() as directory, override_settings(STATE_DIR=Path(directory)):
            root = Path(directory)
            run = Run.objects.create(browser_mode='headless', auto_retry=False)
            travel = timezone.localdate() + timedelta(days=7)
            task = Task.objects.create(run=run, source=self.source, route=self.route, window=7, travel_date=travel)
            query = {'origin': 'DEL', 'destination': 'BOM', 'travelDate': str(travel)}
            fares = [{**query, 'flight': 'AI 101', 'price': {'currency': 'INR', 'base': 2000, 'taxesAndFees': 500, 'displayedTotal': 2500}}]
            search_dir = root / 'collector-runs' / 'airindia' / 'job-1' / 'agent-1' / 'batch-1' / f'01-DEL-BOM-{travel}'
            fake_proc = FakeCollectorProcess(query, search_dir, fares)

            real_popen = subprocess.Popen

            def popen_dispatch(cmd, *args, **kwargs):
                if any('collector.mjs' in str(part) for part in cmd):
                    return fake_proc
                return real_popen(cmd, *args, **kwargs)

            with patch('desk.services.execution.subprocess.Popen', side_effect=popen_dispatch), \
                    patch('desk.services.execution.prune_session_caches') as prune_mock:
                process_source(run.pk, 'airindia', [task.pk], agent_id=1)

            task.refresh_from_db()
            self.assertEqual(task.status, 'ok')
            self.assertTrue(task.evidence_verified)
            self.assertEqual(Quote.objects.filter(task=task).count(), 1)
            self.assertTrue((search_dir / SNAPSHOT_ARCHIVE).is_file())
            self.assertTrue((search_dir / 'result.json.zst').is_file())
            self.assertFalse((search_dir / 'results-attempt-1.png').exists())
            self.assertFalse((search_dir / 'results-attempt-1.html').exists())
            self.assertTrue((search_dir.parent / 'manifest.json.zst').is_file())
            self.assertTrue((search_dir.parent.parent.parent / 'jobs.json.zst').is_file())
            self.assertTrue(has_screenshot(task))
            self.assertEqual(screenshot_bytes(task), PNG_BYTES)
            prune_mock.assert_called_once()

    def test_bridge_verify_reads_compressed_run_and_preserves_sha256_integrity(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            travel = timezone.localdate() + timedelta(days=7)
            html = b'<html><body><div>SG 123</div></body></html>'
            (root / 'results.html').write_bytes(html)
            (root / 'results.png').write_bytes(b'\x89PNG\r\n\x1a\n' + b'x' * 1200)
            (root / 'cards.json').write_text('[]')
            (root / 'availability.json').write_text('{}')
            (root / 'result.json').write_text(json.dumps({
                'query': {'origin': 'DEL', 'destination': 'BOM', 'travelDate': str(travel)},
                'status': 'failed',
                'evidence': {},
            }))
            compress_snapshots_dir(root)
            verifier_input = json.dumps({'action': 'verify', 'source': 'spicejet', 'directories': [str(root)]}) + '\n'
            proc = subprocess.run(
                [settings.NODE_BINARY, str(settings.BASE_DIR / 'bridge/collector.mjs')],
                input=verifier_input, capture_output=True, text=True, check=True,
            )
            record = json.loads(proc.stdout.strip())
            self.assertEqual(record['type'], 'verified')
            self.assertEqual(record['directory'], str(root))
            self.assertFalse(record['report']['ok'])
            self.assertIn('verified success', record['report']['errors'][0])

    def test_prune_session_caches_removes_only_caches_and_models(self):
        with tempfile.TemporaryDirectory() as repo:
            session = Path(repo) / 'indigo-collector' / '.session' / 'web-agents' / 'headed' / 'agent-1'
            (session / 'Default' / 'Network').mkdir(parents=True)
            cookies = session / 'Default' / 'Network' / 'Cookies'
            cookies.write_bytes(b'keep-my-cookies')
            cache_file = session / 'Default' / 'Cache' / 'f_0001'
            cache_file.parent.mkdir(parents=True)
            cache_file.write_bytes(b'x' * 4096)
            model_file = session / 'optimization_guide_model_store' / 'model.tflite'
            model_file.parent.mkdir(parents=True)
            model_file.write_bytes(b'm' * 8192)
            metrics = session / 'BrowserMetrics-spare.pma'
            metrics.write_bytes(b't' * 1024)

            res = prune_session_caches(Path(repo), ['indigo-collector'])
            self.assertGreater(res['freed_bytes'], 13000)
            self.assertTrue(cookies.is_file())
            self.assertFalse(cache_file.exists())
            self.assertFalse(model_file.exists())
            self.assertFalse(metrics.exists())
