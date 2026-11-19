"""Bounded, first-party robots inspection. Terms review remains an administrator task."""
import math
import re
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import Request, build_opener, HTTPRedirectHandler


def robots_rules(text, agent='APIxResearch'):
    """Select the most specific user-agent groups and retain RFC wildcard rules."""
    groups = []
    current = {'agents': [], 'rules': [], 'delays': []}
    has_directives = False
    for line in text.splitlines():
        line = line.split('#', 1)[0].strip()
        if ':' not in line:
            continue
        field, value = [s.strip() for s in line.split(':', 1)]
        field = field.lower()
        if field == 'user-agent':
            if has_directives:
                groups.append(current); current = {'agents': [], 'rules': [], 'delays': []}; has_directives = False
            current['agents'].append(value.lower())
        elif current['agents']:
            has_directives = True
            if field in {'allow', 'disallow'} and value:
                current['rules'].append((field == 'allow', value))
            elif field == 'crawl-delay':
                try:
                    delay = float(value)
                    if math.isfinite(delay) and delay >= 0:
                        current['delays'].append(math.ceil(delay))
                except ValueError:
                    pass
    if current['agents']:
        groups.append(current)
    ranked = []
    for group in groups:
        matches = [len(a) for a in group['agents'] if a != '*' and a in agent.lower()]
        score = max(matches, default=0 if '*' in group['agents'] else -1)
        ranked.append((score, group))
    best = max((s for s, g in ranked), default=-1)
    chosen = [g for s, g in ranked if s == best and s >= 0]
    return [r for g in chosen for r in g['rules']], max([d for g in chosen for d in g['delays']], default=0)


def robots_allows(rules, url):
    parsed = urlparse(url)
    target = parsed.path or '/'
    if parsed.query:
        target += '?' + parsed.query
    matches = []
    for allow, pattern in rules:
        end = pattern.endswith('$')
        literal = pattern[:-1] if end else pattern
        expression = '^' + re.escape(literal).replace(r'\*', '.*') + ('$' if end else '')
        if re.search(expression, target):
            specificity = len(literal.replace('*', '').encode('utf-8'))
            matches.append((specificity, allow))
    # Longest path wins, with Allow preferred when equally specific.
    return max(matches)[1] if matches else True


class SameHostRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        original, target = urlparse(req.full_url), urlparse(newurl)
        if target.scheme != 'https' or target.hostname != original.hostname:
            raise ValueError('Robots redirect left the configured first-party host.')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def inspect_robots(source, fetch=None):
    homepage = urlparse(source.homepage)
    robots_url = source.homepage.rstrip('/') + '/robots.txt'
    if homepage.scheme != 'https' or not homepage.hostname or homepage.username or homepage.password:
        raise ValueError('Source homepage must be a first-party HTTPS URL.')
    # Only the built-in source catalog may cause server-side HTTP requests.
    from .catalog import SOURCES, OTAS
    allowed = {urlparse(s[-1]).hostname for s in SOURCES + OTAS}
    if homepage.hostname not in allowed:
        raise ValueError('This source host is not in the configured first-party catalog.')
    if fetch is None:
        def fetch(url):
            request = Request(url, headers={'User-Agent': 'APIxResearch/1.0 (source-policy-check)'})
            with build_opener(SameHostRedirect()).open(request, timeout=12) as response:
                content = response.read(256001)
                if len(content) > 256000:
                    raise ValueError('Robots file exceeds the inspection limit.')
                return response.status, content.decode('utf-8', errors='replace')
    try:
        status, text = fetch(robots_url)
    except HTTPError as error:
        if error.code == 404:
            status, text = 404, ''
        else:
            return {'url': robots_url, 'status': error.code, 'allowed': False, 'reason': 'Robots inspection was denied.'}
    except (URLError, TimeoutError, OSError, ValueError) as error:
        return {'url': robots_url, 'status': None, 'allowed': False, 'reason': str(error)}
    if status not in {200, 404}:
        return {'url': robots_url, 'status': status, 'allowed': False, 'reason': 'Robots inspection did not complete.'}
    rules, delay = robots_rules(text)
    targets = [source.homepage]
    paths = {'indigo': '/', 'express': '/en/book-flights/',
        'airindia': '/', 'akasa': '/flight-booking', 'spicejet': '/',
        'cleartrip': '/flights/search', 'easemytrip': '/flight-search/listing',
        'goibibo': '/flights/air-DEL-BOM/', 'ixigo': '/search/result/flight',
        'makemytrip': '/flight/search', 'yatra': '/air-search/dom2/flight/search'}
    if source.slug in paths:
        targets.append(f'{homepage.scheme}://{homepage.netloc}{paths[source.slug]}')
    checks = [{'url': url, 'allowed': True if status == 404 else robots_allows(rules, url)} for url in targets]
    return {'url': robots_url, 'status': status, 'allowed': all(c['allowed'] for c in checks),
        'checks': checks, 'crawl_delay': delay, 'rules': text[:24000],
        'reason': 'First-party robots directives checked. This is not a terms-of-service permission grant.'}
