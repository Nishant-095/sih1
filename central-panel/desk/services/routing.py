"""Source-specific proxy selection. Secrets are resolved only for child processes."""
import json
import ipaddress
import os
import re
from pathlib import Path
from urllib.parse import urlsplit
from django.conf import settings
from desk.models import Source, Event

PREFIXES = {'airindia':'AIRINDIA', 'express':'AIX', 'akasa':'AKASA',
    'indigo':'INDIGO', 'spicejet':'SPICEJET'}
ROUTE_FAILURES = {'ACCESS_DENIED', 'RATE_LIMITED', 'SESSION_EXPIRED', 'SESSION_INVALID',
    'CAPTCHA', 'VERIFICATION_SERVICE_UNAVAILABLE', 'PROXY_CONNECTION_FAILED',
    'PROXY_EGRESS_UNVERIFIED', 'PROXY_EXIT_CHANGED'}
DEGRADED_PROXY_FAILURES = {'SITE_NETWORK_FAILURE', 'SITE_UNAVAILABLE', 'SITE_INCOMPLETE',
    'BOOKING_WIDGET_UNAVAILABLE', 'MARKETS_UNAVAILABLE', 'NAVIGATION_TIMEOUT', 'TIMEOUT'}


class ProxyConfigurationError(ValueError):
    pass


def _configuration():
    explicit = settings.PANEL_PROXY_CONFIG
    filename = Path(explicit) if explicit else settings.STATE_DIR / 'proxy-routes.json'
    try:
        if filename.stat().st_size > 65536:
            raise ProxyConfigurationError('Proxy configuration exceeds 64 KiB.')
        data = json.loads(filename.read_text())
    except FileNotFoundError:
        if not explicit:
            return {'sources': {}}
        raise ProxyConfigurationError('The configured proxy file is missing.') from None
    except (OSError, ValueError):
        raise ProxyConfigurationError('Cannot read the proxy configuration; check its JSON and permissions.') from None
    if not isinstance(data, dict) or not isinstance(data.get('sources'), dict):
        raise ProxyConfigurationError('Proxy configuration needs a sources object.')
    return data


def routes_for(slug, data=None):
    data = _configuration() if data is None else data
    routes = data['sources'].get(slug, [])
    if not isinstance(routes, list) or len(routes) > 20:
        raise ProxyConfigurationError('Each airline proxy pool must be a list of at most 20 routes.')
    ids = set()
    for entry in routes:
        if not isinstance(entry, dict) or not re.fullmatch(r'[A-Za-z0-9_-]{1,32}', str(entry.get('id', ''))):
            raise ProxyConfigurationError('Each proxy route needs an id containing letters, digits, _ or -.')
        if entry['id'] in ids:
            raise ProxyConfigurationError('Proxy route ids must be unique within each airline.')
        ids.add(entry['id'])
        if entry.get('server', '') is None:
            if set(entry) != {'id','server'}:
                raise ProxyConfigurationError('A direct route accepts id and server: null only.')
            continue
        try:
            url = urlsplit(entry['server'])
            valid = (url.scheme in {'http','https'} and url.hostname and url.port
                and not url.username and not url.password and url.path in {'','/'}
                and not url.query and not url.fragment)
        except (ValueError, KeyError, TypeError, AttributeError):
            valid = False
        if not valid:
            raise ProxyConfigurationError('Proxy servers must be HTTP(S) URLs with a port and no credentials or path.')
        if set(entry) - {'id','server','username_env','password_env','expected_exit_ip'}:
            raise ProxyConfigurationError('Proxy entries accept id, server, credential variable names and expected_exit_ip only.')
        if 'expected_exit_ip' in entry:
            try:
                entry['expected_exit_ip'] = str(ipaddress.ip_address(entry['expected_exit_ip']))
            except (ValueError, TypeError):
                raise ProxyConfigurationError('expected_exit_ip must be a valid IP address.') from None
        for key in ('username_env','password_env'):
            if key in entry and not (isinstance(entry[key], str) and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', entry[key])):
                raise ProxyConfigurationError('Proxy credentials must reference valid environment-variable names.')
        if bool(entry.get('username_env')) != bool(entry.get('password_env')):
            raise ProxyConfigurationError('Proxy authentication needs both username_env and password_env.')
    if sum(entry['server'] is None for entry in routes) > 1:
        raise ProxyConfigurationError('Each airline pool may contain only one direct route.')
    expected_ips = [entry['expected_exit_ip'] for entry in routes if entry.get('expected_exit_ip')]
    if len(set(expected_ips)) != len(expected_ips):
        raise ProxyConfigurationError('Proxy routes in an airline pool must not claim duplicate expected exit IPs.')
    return routes


def selected_route(source, routes):
    selected = next((r for r in routes if r['id'] == source.proxy_route_id), routes[0])
    # A removed/stale route id must not send a denied source back to direct.
    if source.paused_reason in ROUTE_FAILURES and selected['server'] is None:
        selected = next((r for r in routes if r['server'] is not None), selected)
    return selected


def routing_status(source):
    try:
        routes = routes_for(source.pk)
    except ProxyConfigurationError as error:
        return {'mode':'configuration_error', 'pool_size':0, 'can_rotate':False, 'detail':str(error)}
    if routes:
        selected = selected_route(source, routes)
        return {'mode':'direct' if selected['server'] is None else 'proxy',
            'pool_size':sum(r['server'] is not None for r in routes), 'can_rotate':len(routes)>1,
            'route_id':selected['id']}
    legacy = bool(os.environ.get(PREFIXES.get(source.pk,'')+'_PROXY_SERVER'))
    return {'mode':'fixed_proxy' if legacy else 'direct', 'pool_size':1 if legacy else 0,
        'can_rotate':False, 'route_id':'configured' if legacy else None}


def routed_environment(source, env):
    original = env
    env = dict(env)
    # Child-only route variables must not leak from a launcher into another source.
    for key in list(env):
        if key.startswith('AIRFARE_ROUTE_') or key in {'AIRFARE_UPSTREAM_PROXY','AIRFARE_CHROME_PROXY_SERVER'}:
            env.pop(key)
    data = _configuration()
    routes = routes_for(source.pk, data)
    # Resolve selected credentials from the parent copy, then keep every other
    # airline's credentials (including custom names) out of collector children.
    references = set()
    for pool in data['sources'].values():
        if isinstance(pool, list):
            for entry in pool:
                if isinstance(entry, dict):
                    references.update(entry[key] for key in ('username_env','password_env')
                        if isinstance(entry.get(key), str))
    for key in list(env):
        other_prefix = any(key.startswith(prefix+'_PROXY_') for slug, prefix in PREFIXES.items()
            if routes or slug != source.pk)
        if other_prefix or key in references:
            env.pop(key)
    if not routes:
        return env, None
    route = selected_route(source, routes)
    if route['server'] is None:
        Source.objects.filter(pk=source.pk).update(proxy_route_id=route['id'])
        return env, {'route_id':route['id'], 'mode':'direct',
            'pool_size':sum(r['server'] is not None for r in routes)}
    upstream = {'server':route['server']}
    for field, ref in [('username','username_env'), ('password','password_env')]:
        if ref in route:
            value = original.get(route[ref])
            if not value:
                raise ProxyConfigurationError(f'Missing proxy credential environment variable {route[ref]}.')
            upstream[field] = value
    env['AIRFARE_UPSTREAM_PROXY'] = json.dumps(upstream)
    env['AIRFARE_ROUTE_ID'] = route['id']
    if route.get('expected_exit_ip'):
        env['AIRFARE_ROUTE_EXPECTED_IP'] = route['expected_exit_ip']
    Source.objects.filter(pk=source.pk).update(proxy_route_id=route['id'])
    return env, {'route_id':route['id'], 'mode':'proxy',
        'pool_size':sum(r['server'] is not None for r in routes)}


def rotate_failed_route(task, item):
    """Advance only the airline whose recorded route actually failed."""
    network = item.get('networkRoute') or {}
    used = network.get('route_id')
    if not used:
        return
    if task.cause_code not in ROUTE_FAILURES:
        # An IP echo can work while the booking app never loads. Keep the
        # first inconclusive failure on its route, but do not pin a blocked
        # source's recovery probe there indefinitely. Ordinary unpaused site
        # outages and direct connections retain their existing retry policy.
        if (task.status != 'failed' or task.cause_code not in DEGRADED_PROXY_FAILURES
                or network.get('mode') != 'proxy' or network.get('egress_verified') is not True):
            return
        source = Source.objects.get(pk=task.source_id)
        if (not source.auto_recover or not source.live_enabled or not source.enabled
                or source.paused_reason not in ROUTE_FAILURES
                or source.recovery_probe_task_id != task.pk):
            return
        previous = task.attempts.exclude(number=task.attempt_count).order_by('-number').first()
        prior_route = (previous.verification.get('network_route') or {}) if previous else {}
        if (not previous or previous.status != 'failed'
                or previous.cause_code not in DEGRADED_PROXY_FAILURES
                or prior_route.get('route_id') != used or prior_route.get('mode') != 'proxy'
                or prior_route.get('egress_verified') is not True):
            return
    try:
        routes = routes_for(task.source_id)
    except ProxyConfigurationError:
        return
    ids = [entry['id'] for entry in routes]
    if used not in ids:
        return
    if task.cause_code not in ROUTE_FAILURES and routes[ids.index(used)]['server'] is None:
        return
    following=routes[ids.index(used)+1:]+routes[:ids.index(used)+1]
    next_id=next((entry['id'] for entry in following if entry['server'] is not None),used)
    if next_id == used:
        return
    changed = Source.objects.filter(pk=task.source_id, proxy_route_id=used).update(proxy_route_id=next_id)
    if changed:
        Event.objects.create(run_id=task.run_id, task=task, stage='proxy_route_changed',
            message=f'{task.source.name} connection changed from {used} to {next_id}; the next search respects the access cooldown.')
