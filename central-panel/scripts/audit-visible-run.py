"""Observe a real run: Chrome arguments and native desktop connections/windows.

This does not start searches, alter browser modes, or inspect unrelated window
titles. Run it alongside a bounded visible-mode collection on this Linux host.
"""
import argparse
import json
import os
import re
import shlex
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

PANEL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PANEL))
os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'controlroom.settings')
import django
django.setup()
from desk.models import Run
from desk.services.catalog import SOURCES


def browser_command(arguments):
    """Exclude Chromium children and its short-lived version-report helpers."""
    return bool(arguments and Path(arguments[0]).name in {
        'chrome', 'chromium', 'google-chrome', 'brave', 'brave-browser'
    } and not any(arg.startswith('--type=') for arg in arguments)
        and not any(arg in {'--version', '--product-version'} for arg in arguments))


def browser_processes():
    processes = {}
    for folder in Path('/proc').iterdir():
        if not folder.name.isdecimal():
            continue
        try:
            arguments = (folder / 'cmdline').read_bytes().decode(errors='replace').rstrip('\0').split('\0')
            # Chromium can replace its argv area with a space-separated title.
            if len(arguments) == 1 and ' ' in arguments[0]:
                arguments = shlex.split(arguments[0])
            parent = int((folder / 'stat').read_text().rsplit(')', 1)[1].split()[1])
            processes[int(folder.name)] = (parent, arguments)
        except (OSError, ValueError, IndexError):
            pass
    found = []
    for pid, (parent, arguments) in processes.items():
        if not browser_command(arguments):
            continue
        ancestor, source, bridge_pid, query = parent, None, None, None
        for _ in range(8):
            if ancestor not in processes:
                break
            owner = ancestor
            ancestor, argv = processes[owner]
            if '--search' in argv:
                index = argv.index('--search')
                if index + 1 < len(argv):
                    query = argv[index + 1]
            if any(arg.endswith('/central-panel/bridge/collector.mjs') for arg in argv):
                bridge_pid = owner
            for slug, name, adapter, homepage in SOURCES:
                if any('/' + adapter + '/' in arg for arg in argv):
                    source = slug; break
        if not source or not bridge_pid:
            continue
        try:
            env = dict(value.split('=', 1) for value in (Path('/proc') / str(pid) / 'environ').read_bytes()
                .decode(errors='replace').split('\0') if '=' in value)
            executable = os.readlink(Path('/proc') / str(pid) / 'exe')
        except OSError:
            continue
        if Path(executable).name not in {'chrome', 'chromium', 'google-chrome', 'brave', 'brave-browser'}:
            continue  # A snap shell launcher is not the actual browser process.
        found.append({'pid': pid, 'bridge_pid': bridge_pid, 'source': source, 'query': query, 'executable': executable,
            'profile_directory': next((arg.split('=', 1)[1] for arg in arguments if arg.startswith('--user-data-dir=')), None),
            'headless_argument': next((arg for arg in arguments if arg.startswith('--headless')), None),
            'display': env.get('DISPLAY'), 'wayland_display': env.get('WAYLAND_DISPLAY'),
            'native_display': bool(os.environ.get('DISPLAY')) and env.get('DISPLAY') == os.environ.get('DISPLAY')})
    return found


def mapped_windows(pids):
    windows = {pid: [] for pid in pids}
    try:
        root = subprocess.run(['xprop', '-root', '_NET_CLIENT_LIST'], capture_output=True,
            text=True, timeout=3, check=True).stdout
        for identifier in re.findall(r'0x[0-9a-f]+', root):
            prop = subprocess.run(['xprop', '-id', identifier, '_NET_WM_PID'],
                capture_output=True, text=True, timeout=2).stdout
            match = re.search(r'=\s*(\d+)', prop)
            if not match or int(match[1]) not in windows:
                continue
            info = subprocess.run(['xwininfo', '-id', identifier, '-stats'],
                capture_output=True, text=True, timeout=2).stdout
            if re.search(r'Map State:\s*IsViewable', info):
                windows[int(match[1])].append(identifier)
    except (OSError, subprocess.SubprocessError):
        pass
    return windows


def native_wayland_connections(pids):
    """Confirm a live connection to this desktop's compositor, without titles.

    Native Wayland windows do not appear in X11's window list. Chromium also
    zeros its original /proc/environ, so environment values alone cannot prove
    which display it actually connected to.
    """
    confirmed = set()
    display = os.environ.get('WAYLAND_DISPLAY')
    runtime = os.environ.get('XDG_RUNTIME_DIR')
    if not display or not runtime:
        return confirmed
    expected = str(Path(runtime) / display)
    try:
        output = subprocess.run(['ss', '-xnp'], capture_output=True, text=True,
            timeout=3, check=True).stdout
        rows = [line.split() for line in output.splitlines()[1:]]
        by_inode = {row[5]: row for row in rows if len(row) >= 8}
        for row in rows:
            if len(row) < 9:
                continue
            peer = by_inode.get(row[7], [])
            if len(peer) < 9 or peer[4] != expected or 'gnome-shell' not in ' '.join(peer[8:]):
                continue
            owners = ' '.join(row[8:])
            for pid in pids:
                if f'pid={pid},' in owners:
                    confirmed.add(pid)
    except (OSError, subprocess.SubprocessError):
        pass
    return confirmed


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--run', required=True)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--timeout', type=int, default=1500)
    args = parser.parse_args()
    run = Run.objects.get(pk=args.run)
    if run.browser_mode != 'headed':
        raise ValueError('Select a run explicitly configured for visible Chrome.')
    expected = sorted(set(run.tasks.values_list('source_id', flat=True)))
    observations, announced = {}, set()
    started = datetime.now(timezone.utc).isoformat()
    args.output.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    deadline = time.monotonic() + args.timeout
    while True:
        if Run.objects.filter(status__in=['running', 'stopping']).exclude(pk=run.pk).exists():
            raise RuntimeError('Observe one active central run at a time to keep process attribution unambiguous.')
        # Include a browser that opened just before the observer attached.
        # Only source-owned processes are inspected; unrelated desktop browsers
        # cannot be attributed to a collector by browser_processes().
        processes = [p for p in browser_processes() if p['source'] in expected]
        windows = mapped_windows({p['pid'] for p in processes})
        wayland = native_wayland_connections({p['pid'] for p in processes})
        for process in processes:
            key = str(process['pid'])
            previous = observations.get(key, {})
            ids = sorted(set(previous.get('mapped_window_ids', [])) | set(windows.get(process['pid'], [])))
            process['mapped_window_ids'] = ids
            process['first_seen_at'] = previous.get('first_seen_at') or datetime.now(timezone.utc).isoformat()
            process['native_wayland_connection'] = previous.get('native_wayland_connection', False) or process['pid'] in wayland
            process['confirmed_desktop_mode'] = not process['headless_argument'] and bool(ids or process['native_wayland_connection'])
            process['confirmed_visible'] = not process['headless_argument'] and bool(ids)
            process['observed_at'] = datetime.now(timezone.utc).isoformat()
            observations[key] = process
            if process['confirmed_desktop_mode'] and process['source'] not in announced:
                announced.add(process['source'])
                print(process['source'] + ': Chrome connected to native desktop; no --headless argument', flush=True)
        for process in observations.values():
            if process.get('closed_at'):
                continue
            try:
                state = (Path('/proc') / str(process['pid']) / 'stat').read_text().rsplit(')', 1)[1].split()[0]
            except OSError:
                state = 'exited'
            if state in {'Z', 'exited'}:
                process['closed_at'] = datetime.now(timezone.utc).isoformat()
        run.refresh_from_db(fields=['status'])
        confirmed = sorted({p['source'] for p in observations.values() if p['confirmed_desktop_mode']})
        report = {'run_id': str(run.pk), 'requested_mode': 'headed', 'run_status': run.status,
            'started_at': started, 'expected_sources': expected, 'confirmed_desktop_mode_sources': confirmed,
            'mapped_x11_window_sources': sorted({p['source'] for p in observations.values() if p['confirmed_visible']}),
            'window_mapping_note': 'X11 window mapping is supplemental; native Wayland windows are not listed by xprop.',
            'missing_sources': sorted(set(expected) - set(confirmed)), 'processes': list(observations.values())}
        report['remaining_browser_pids'] = [p['pid'] for p in observations.values() if not p.get('closed_at')]
        report['all_observed_windows_closed'] = not report['remaining_browser_pids']
        args.output.write_text(json.dumps(report, indent=2) + '\n'); args.output.chmod(0o600)
        if run.status not in {'queued', 'running', 'retry_wait', 'stopping'}:
            print(json.dumps({'run_status': run.status, 'visible_sources': confirmed,
                'missing_sources': report['missing_sources'], 'evidence': str(args.output)}), flush=True)
            return 1 if report['missing_sources'] or report['remaining_browser_pids'] else 0
        if time.monotonic() > deadline:
            print('Observation deadline reached; run status remains ' + run.status, flush=True)
            return 2
        time.sleep(0.35)


if __name__ == '__main__':
    sys.exit(main())
