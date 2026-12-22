"""Size the airline pool to this device; collectors enforce live RAM admission."""
import os
from pathlib import Path

MIB = 1024 ** 2
GIB = 1024 ** 3
BROWSER_MEMORY_BYTES = 768 * MIB
MEMORY_RESERVE_BYTES = GIB


def device_resources():
    try:
        page = os.sysconf('SC_PAGE_SIZE')
        total = os.sysconf('SC_PHYS_PAGES') * page
        available = os.sysconf('SC_AVPHYS_PAGES') * page
    except (AttributeError, OSError, ValueError):
        total = available = 0
    try:
        memory = {line.split(':')[0]: int(line.split()[1]) * 1024
            for line in Path('/proc/meminfo').read_text().splitlines() if ':' in line}
        total, available = memory['MemTotal'], memory['MemAvailable']
    except (OSError, ValueError, KeyError):
        pass
    try:
        group = next(line[3:] for line in Path('/proc/self/cgroup').read_text().splitlines() if line.startswith('0::'))
    except (OSError, StopIteration):
        group = ''
    controller_root = Path('/sys/fs/cgroup')
    directory = controller_root / group.lstrip('/')
    directories = []
    while directory.is_relative_to(controller_root):
        directories.append(directory)
        if directory == controller_root:
            break
        directory = directory.parent
    for directory in directories:
        try:
            limit = int((directory / 'memory.max').read_text())
            used = int((directory / 'memory.current').read_text())
            if limit > 0:
                total, available = min(total, limit), min(available, max(0, limit - used))
        except (OSError, ValueError):
            pass
    try:
        cpu_count = len(os.sched_getaffinity(0))
    except (AttributeError, OSError):
        cpu_count = os.cpu_count() or 1
    return {'total_bytes': total, 'available_bytes': available, 'cpu_count': cpu_count}


def collection_capacity(source_workers='auto', *, resources=None, maximum=None):
    resources = device_resources() if resources is None else resources
    total = resources['total_bytes']
    hardware = min(max(1, resources['cpu_count']), 3 if total >= 12 * GIB else 2 if total >= 6 * GIB else 1)
    maximum = os.environ.get('AIRFARE_MAX_BROWSERS', 'auto') if maximum is None else maximum
    if str(maximum) not in ('auto', '', '1', '2', '3'):
        raise ValueError('AIRFARE_MAX_BROWSERS must be auto, 1, 2 or 3.')
    limit = hardware if str(maximum) in ('auto', '') else min(hardware, int(maximum))
    if str(source_workers) not in ('auto', '', '1', '2', '3', '4', '5'):
        raise ValueError('PANEL_SOURCE_WORKERS must be auto or between 1 and 5.')
    # Airline coordinators mostly wait on pacing/admission. Those waits must
    # not occupy browser capacity or prevent another airline from starting.
    workers = min(5, limit * 2 + 1) if str(source_workers) in ('auto', '') else int(source_workers)
    return {**resources, 'max_agents': limit, 'source_workers': workers,
        'memory_reserve_bytes': MEMORY_RESERVE_BYTES, 'browser_memory_bytes': BROWSER_MEMORY_BYTES,
        'launchable_now': min(limit, max(0, (resources['available_bytes'] - MEMORY_RESERVE_BYTES) // BROWSER_MEMORY_BYTES)),
        'automatic': str(source_workers) in ('auto', '')}
