"""Lossless zstd snapshot archiving, transparent reading, and safe session cache pruning."""
import hashlib
import json
import os
import shutil
import subprocess
import tarfile
import tempfile
import uuid
from contextlib import contextmanager
from pathlib import Path

SNAPSHOT_ARCHIVE = 'snapshots.tar.zst'
METADATA_FILES = frozenset({
    'result.json', 'manifest.json', 'events.ndjson', 'jobs.json', 'virtual-display.json',
})
BROWSER_CACHE_DIRS = frozenset({
    'Cache', 'Code Cache', 'GPUCache', 'GrShaderCache', 'GraphiteDawnCache',
    'ShaderCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'Service Worker',
    'component_crx_cache', 'extensions_crx_cache', 'MediaCache', 'GPUPersistentCache',
})
BROWSER_MODEL_DIRS = frozenset({
    'optimization_guide_model_store', 'WasmTtsEngine', 'SODA', 'SODALanguagePacks',
    'OnDeviceHeadSuggestModel', 'ScreenAI', 'OptGuidePredictionModels',
})


def _zstd_binary():
    binary = shutil.which('zstd')
    if not binary:
        raise RuntimeError('zstd binary is required for snapshot compression and decompression.')
    return binary


def _sha256_file(path):
    digest = hashlib.sha256()
    with path.open('rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def _safe_member_name(name):
    if not isinstance(name, str):
        return None
    normalized = name[2:] if name.startswith('./') else name
    if (not normalized or normalized in {'.', '..'} or normalized.startswith('/')
            or '/' in normalized or '\\' in normalized or '\x00' in normalized):
        return None
    if Path(normalized).name != normalized:
        return None
    return normalized


def _assert_contained(candidate, base):
    base_resolved = Path(base).resolve()
    resolved = Path(candidate).resolve()
    if not resolved.is_relative_to(base_resolved):
        raise ValueError('Evidence path escaped its directory.')
    return resolved


def _decompress_zst_bytes(path, *, max_bytes=None):
    process = subprocess.Popen(
        [_zstd_binary(), '-dc', '-q', '--', str(path)],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    chunks = []
    total = 0
    try:
        while chunk := process.stdout.read(256 * 1024):
            total += len(chunk)
            if max_bytes is not None and total > max_bytes:
                process.kill()
                process.wait()
                return None
            chunks.append(chunk)
        stderr = process.stderr.read()
        returncode = process.wait()
    except Exception:
        process.kill()
        process.wait()
        raise
    if returncode != 0:
        raise ValueError(f'Failed to decompress {path.name}: {stderr.decode(errors="replace").strip()}')
    return b''.join(chunks)


def _read_archive_member(archive_path, filename, *, max_bytes=None):
    target = _safe_member_name(filename)
    if not target:
        return None
    process = subprocess.Popen(
        [_zstd_binary(), '-dc', '-q', '--', str(archive_path)],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    data = None
    try:
        with tarfile.open(fileobj=process.stdout, mode='r|') as tar:
            for member in tar:
                if not member.isfile():
                    continue
                member_name = _safe_member_name(member.name)
                if member_name != target:
                    continue
                if max_bytes is not None and member.size > max_bytes:
                    break
                extracted = tar.extractfile(member)
                if extracted is not None:
                    data = extracted.read()
                break
        # Terminate early if we found the member before EOF so zstd exits cleanly.
        if data is not None and process.poll() is None:
            process.stdout.close()
            process.wait()
            return data
        stderr = process.stderr.read()
        returncode = process.wait()
    except (tarfile.TarError, OSError):
        process.kill()
        process.wait()
        return None
    if data is None and returncode not in (0, None):
        raise ValueError(f'Failed to read {archive_path.name}: {stderr.decode(errors="replace").strip()}')
    return data


def read_artifact_bytes(directory, base, filename, *, max_bytes=None):
    """Read an evidence file from disk, standalone .zst, or snapshots.tar.zst."""
    target = _safe_member_name(filename)
    if not target:
        return None
    directory = Path(directory)
    base = Path(base)

    plain = directory / target
    if plain.exists() or plain.is_symlink():
        resolved = _assert_contained(plain, base)
        if resolved.is_file():
            if max_bytes is not None and resolved.stat().st_size > max_bytes:
                return None
            return resolved.read_bytes()

    zst_file = directory / f'{target}.zst'
    if zst_file.exists() or zst_file.is_symlink():
        resolved = _assert_contained(zst_file, base)
        if resolved.is_file():
            return _decompress_zst_bytes(resolved, max_bytes=max_bytes)

    archive = directory / SNAPSHOT_ARCHIVE
    if archive.exists() or archive.is_symlink():
        resolved = _assert_contained(archive, base)
        if resolved.is_file():
            return _read_archive_member(resolved, target, max_bytes=max_bytes)

    return None


def read_artifact_json(directory, base, filename):
    """Parse JSON from a plain, .zst, or archived evidence file."""
    raw = read_artifact_bytes(directory, base, filename)
    if raw is None:
        return None
    return json.loads(raw.decode('utf-8'))


def has_result_artifact(directory, base):
    """Return True if a directory contains result.json or result.json.zst safely inside base."""
    directory = Path(directory)
    base = Path(base)
    for name in ('result.json', 'result.json.zst'):
        candidate = directory / name
        if candidate.exists() or candidate.is_symlink():
            resolved = _assert_contained(candidate, base)
            if resolved.is_file():
                return True
    return False


def _verify_single_zst(tmp_path, expected_sha256):
    subprocess.run([_zstd_binary(), '-t', '-q', '--', str(tmp_path)], check=True)
    process = subprocess.Popen(
        [_zstd_binary(), '-dc', '-q', '--', str(tmp_path)],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    digest = hashlib.sha256()
    try:
        while chunk := process.stdout.read(1024 * 1024):
            digest.update(chunk)
        stderr = process.stderr.read()
        returncode = process.wait()
    except Exception:
        process.kill()
        process.wait()
        raise
    if returncode != 0 or digest.hexdigest() != expected_sha256:
        raise ValueError(f'Zstd verification mismatch for {tmp_path.name}: {stderr.decode(errors="replace")}')


def compress_single_file(path, *, level=9):
    """Atomically compress one metadata file to <name>.zst and verify its SHA-256 before unlinking."""
    path = Path(path)
    if path.is_symlink() or not path.is_file() or path.name.endswith(('.zst', '.tmp')):
        return 0, 0
    before = path.stat().st_size
    expected_sha256 = _sha256_file(path)
    target = path.with_name(f'{path.name}.zst')
    tmp = path.with_name(f'.{path.name}.zst.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp')
    try:
        subprocess.run(
            [_zstd_binary(), '-T0', f'-{level}', '-q', '-f', '-o', str(tmp), '--', str(path)],
            check=True)
        _verify_single_zst(tmp, expected_sha256)
        os.chmod(tmp, 0o600)
        os.replace(tmp, target)
        os.chmod(target, 0o600)
        after = target.stat().st_size
        path.unlink()
        return before, after
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def _verify_archive(tmp_archive, expected_hashes):
    subprocess.run([_zstd_binary(), '-t', '-q', '--', str(tmp_archive)], check=True)
    process = subprocess.Popen(
        [_zstd_binary(), '-dc', '-q', '--', str(tmp_archive)],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    actual_hashes = {}
    try:
        with tarfile.open(fileobj=process.stdout, mode='r|') as tar:
            for member in tar:
                if not member.isfile():
                    raise ValueError(f'Unexpected non-file tar member: {member.name}')
                name = _safe_member_name(member.name)
                if not name:
                    raise ValueError(f'Invalid tar member name: {member.name}')
                extracted = tar.extractfile(member)
                if extracted is None:
                    raise ValueError(f'Unable to read member {name}')
                digest = hashlib.sha256()
                while chunk := extracted.read(1024 * 1024):
                    digest.update(chunk)
                actual_hashes[name] = digest.hexdigest()
        stderr = process.stderr.read()
        returncode = process.wait()
    except Exception:
        process.kill()
        process.wait()
        raise
    if returncode != 0:
        raise ValueError(f'Archive read check failed: {stderr.decode(errors="replace")}')
    if actual_hashes != expected_hashes:
        raise ValueError('Compressed snapshot archive failed SHA-256 verification.')


def _extract_archive_to_dir(archive_path, target_dir):
    process = subprocess.Popen(
        [_zstd_binary(), '-dc', '-q', '--', str(archive_path)],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        with tarfile.open(fileobj=process.stdout, mode='r|') as tar:
            for member in tar:
                if not member.isfile():
                    continue
                name = _safe_member_name(member.name)
                if not name:
                    raise ValueError(f'Unsafe member name in {archive_path}: {member.name}')
                extracted = tar.extractfile(member)
                if extracted is None:
                    continue
                dest = target_dir / name
                with dest.open('wb') as handle:
                    shutil.copyfileobj(extracted, handle)
                os.chmod(dest, 0o600)
        stderr = process.stderr.read()
        returncode = process.wait()
    except Exception:
        process.kill()
        process.wait()
        raise
    if returncode != 0:
        raise ValueError(f'Failed to extract {archive_path}: {stderr.decode(errors="replace")}')


def compress_snapshots_dir(directory, *, level=9, compress_meta=True):
    """Pack raw snapshot/network files in directory into snapshots.tar.zst and compress metadata files."""
    directory = Path(directory)
    if not directory.is_dir() or directory.is_symlink():
        return {'before_bytes': 0, 'after_bytes': 0, 'packed_files': 0, 'compressed_meta': 0}

    before_total = 0
    after_total = 0
    compressed_meta = 0

    if compress_meta:
        for name in sorted(METADATA_FILES):
            candidate = directory / name
            if candidate.is_file() and not candidate.is_symlink():
                b, a = compress_single_file(candidate, level=level)
                before_total += b
                after_total += a
                if b:
                    compressed_meta += 1

    snapshot_files = sorted(
        entry for entry in directory.iterdir()
        if entry.is_file() and not entry.is_symlink()
        and not entry.name.startswith('.')
        and entry.name not in METADATA_FILES
        and entry.name != SNAPSHOT_ARCHIVE
        and not entry.name.endswith(('.zst', '.tmp'))
    )
    if not snapshot_files:
        return {
            'before_bytes': before_total,
            'after_bytes': after_total,
            'packed_files': 0,
            'compressed_meta': compressed_meta,
        }

    archive_path = directory / SNAPSHOT_ARCHIVE
    tmp_archive = directory / f'.{SNAPSHOT_ARCHIVE}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp'
    with tempfile.TemporaryDirectory() as staging_str:
        staging = Path(staging_str)
        # Preserve any already-archived members when appending newly generated files.
        if archive_path.is_file() and not archive_path.is_symlink():
            _extract_archive_to_dir(archive_path, staging)

        packed_sources = {}
        for src in snapshot_files:
            before_total += src.stat().st_size
            staged = staging / src.name
            shutil.copy2(src, staged)
            packed_sources[src.name] = staged

        for existing in staging.iterdir():
            if existing.is_file() and existing.name not in packed_sources:
                packed_sources[existing.name] = existing

        expected_hashes = {name: _sha256_file(p) for name, p in sorted(packed_sources.items())}

        try:
            process = subprocess.Popen(
                [_zstd_binary(), '-T0', f'-{level}', '-q', '-f', '-o', str(tmp_archive)],
                stdin=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                with tarfile.open(fileobj=process.stdin, mode='w|') as tar:
                    for name in sorted(packed_sources):
                        tar.add(packed_sources[name], arcname=name, recursive=False)
                process.stdin.close()
                stderr = process.stderr.read()
                returncode = process.wait()
            except Exception:
                process.kill()
                process.wait()
                raise
            if returncode != 0:
                raise RuntimeError(f'zstd failed creating {archive_path}: {stderr.decode(errors="replace")}')

            _verify_archive(tmp_archive, expected_hashes)
            os.chmod(tmp_archive, 0o600)
            os.replace(tmp_archive, archive_path)
            os.chmod(archive_path, 0o600)
            after_total += archive_path.stat().st_size
            for src in snapshot_files:
                src.unlink()
        except Exception:
            tmp_archive.unlink(missing_ok=True)
            raise

    return {
        'before_bytes': before_total,
        'after_bytes': after_total,
        'packed_files': len(snapshot_files),
        'compressed_meta': compressed_meta,
    }


def compress_evidence_tree(root, *, include_meta=True, level=9):
    """Compress all uncompressed run/search directories under root."""
    root = Path(root)
    summary = {'dirs': 0, 'packed_files': 0, 'compressed_meta': 0, 'before_bytes': 0, 'after_bytes': 0}
    if not root.exists():
        return summary

    # Walk bottom-up so child search dirs compress cleanly before parent metadata dirs.
    candidates = [root] if root.is_dir() else []
    for current_root, dirs, _files in os.walk(root, topdown=True):
        dirs[:] = sorted(d for d in dirs if not d.startswith('.'))
        for name in dirs:
            candidates.append(Path(current_root) / name)

    for directory in reversed(candidates):
        if directory.name == 'route-evidence' or directory.name.startswith('.'):
            continue
        res = compress_snapshots_dir(directory, level=level, compress_meta=include_meta)
        if res['packed_files'] or res['compressed_meta']:
            summary['dirs'] += 1
            summary['packed_files'] += res['packed_files']
            summary['compressed_meta'] += res['compressed_meta']
            summary['before_bytes'] += res['before_bytes']
            summary['after_bytes'] += res['after_bytes']
    return summary


def compress_task_evidence_paths(evidence_paths, *, include_parent_meta=True, level=9):
    """Compress finished task evidence directories and optionally their parent batch/job metadata."""
    seen_paths = set()
    parent_batches = set()
    for raw in evidence_paths:
        if not raw:
            continue
        target = Path(raw)
        if not target.is_dir() or str(target) in seen_paths:
            continue
        seen_paths.add(str(target))
        if any((target / name).is_file() for name in ('manifest.json', 'manifest.json.zst')):
            compress_evidence_tree(target, include_meta=include_parent_meta, level=level)
            parent_batches.add(target)
        else:
            compress_snapshots_dir(target, level=level, compress_meta=True)
            parent_batches.add(target.parent)

    if not include_parent_meta:
        return
    seen_jobs = set()
    for batch_dir in sorted(parent_batches):
        if not batch_dir.is_dir():
            continue
        if any((batch_dir / name).is_file() for name in ('manifest.json', 'events.ndjson', 'virtual-display.json')):
            compress_snapshots_dir(batch_dir, level=level, compress_meta=True)
        # JobManager stores jobs.json two levels above agent-N/<batchId>.
        for ancestor in (batch_dir.parent, batch_dir.parent.parent):
            jobs_file = ancestor / 'jobs.json'
            if jobs_file.is_file() and str(jobs_file) not in seen_jobs:
                seen_jobs.add(str(jobs_file))
                compress_single_file(jobs_file, level=level)


@contextmanager
def unpacked_evidence_dir(directory):
    """Temporarily unpack compressed run/search evidence for external Node verifiers."""
    directory = Path(directory)
    parent = directory.parent
    needs_unpack = any(
        (d / name).is_file()
        for d in (directory, parent)
        for name in (SNAPSHOT_ARCHIVE, 'result.json.zst', 'manifest.json.zst', 'events.ndjson.zst')
    )
    if not needs_unpack:
        yield directory
        return

    with tempfile.TemporaryDirectory(prefix='apix-unpacked-') as tmp:
        tmp_root = Path(tmp)
        has_parent_batch = any(
            (parent / name).is_file()
            for name in ('manifest.json', 'manifest.json.zst', 'events.ndjson', 'events.ndjson.zst')
        )
        if has_parent_batch:
            target_search = tmp_root / directory.name
            target_search.mkdir(parents=True, exist_ok=True)
            _unpack_dir_into(parent, tmp_root, copy_plain_meta=True)
        else:
            target_search = tmp_root
        _unpack_dir_into(directory, target_search, copy_plain_meta=True)
        yield target_search


def _unpack_dir_into(source_dir, dest_dir, *, copy_plain_meta=False):
    if not source_dir.is_dir():
        return
    archive = source_dir / SNAPSHOT_ARCHIVE
    if archive.is_file() and not archive.is_symlink():
        _extract_archive_to_dir(archive, dest_dir)
    for entry in source_dir.iterdir():
        if not entry.is_file() or entry.is_symlink():
            continue
        if entry.name.endswith('.zst') and entry.name != SNAPSHOT_ARCHIVE:
            out_name = entry.name[:-4]
            if _safe_member_name(out_name):
                (dest_dir / out_name).write_bytes(_decompress_zst_bytes(entry))
        elif copy_plain_meta and not entry.name.endswith('.tmp'):
            shutil.copy2(entry, dest_dir / entry.name)


def _session_in_use(session_dir):
    if os.name != 'posix' or not Path('/proc').is_dir():
        return False
    target = str(session_dir.resolve())
    for entry in Path('/proc').iterdir():
        if not entry.name.isdigit():
            continue
        try:
            cmdline = (entry / 'cmdline').read_bytes().decode('utf-8', errors='ignore')
        except OSError:
            continue
        if target in cmdline:
            return True
    return False


def prune_session_caches(repo_root, adapters):
    """Remove regenerable Chrome caches, telemetry, and optional ML/TTS models from .session."""
    freed = 0
    removed = []
    for adapter in adapters:
        session_dir = Path(repo_root) / adapter / '.session'
        if not session_dir.is_dir() or _session_in_use(session_dir):
            continue
        for current_root, dirs, files in os.walk(session_dir, topdown=True):
            prune_dirs = [d for d in dirs if d in BROWSER_CACHE_DIRS or d in BROWSER_MODEL_DIRS]
            for d in prune_dirs:
                target = Path(current_root) / d
                sz = sum(
                    p.stat().st_size for p in target.rglob('*')
                    if p.is_file() and not p.is_symlink()
                )
                shutil.rmtree(target, ignore_errors=True)
                freed += sz
                removed.append(str(target))
            dirs[:] = [d for d in dirs if d not in BROWSER_CACHE_DIRS and d not in BROWSER_MODEL_DIRS]
            for filename in files:
                if filename.startswith('BrowserMetrics') and filename.endswith('.pma'):
                    target = Path(current_root) / filename
                    try:
                        sz = target.stat().st_size
                        target.unlink(missing_ok=True)
                        freed += sz
                        removed.append(str(target))
                    except OSError:
                        pass
    return {'freed_bytes': freed, 'removed_count': len(removed)}
