# APIx · Airfare Observatory

A Django control room for the five independent airfare collectors. The existing
collector packages remain unchanged. Python owns the database, central worker,
scheduler, retry policy, analytics, authentication, administration and API.
A small Node adapter calls each collector's existing job manager and verifier.

## Start

Python 3.12+ and Node 20+ are required. Install the five collectors' Node/Chrome
dependencies using their existing README files first.

```sh
cd central-panel
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python manage.py migrate
.venv/bin/python manage.py bootstrap_panel
.venv/bin/python manage.py runserver 127.0.0.1:8000 --noreload
```

Open **http://127.0.0.1:8000/**. First-time setup creates your administrator;
there are no default credentials. Setup is restricted to this computer.
In another terminal, start the durable worker:

```sh
cd central-panel
.venv/bin/python manage.py runworker
```

The web process never starts browser jobs in request threads. Without the worker,
queued runs, schedules and tests stay queued; the dashboard displays the worker
state. Stop the worker with Ctrl+C; active collection receives a stop request.

`PANEL_NODE` may point to a Node executable not on PATH. The original per-airline
Chrome/proxy environment variables remain supported. Set them in the worker's
terminal. Credentials stay in the environment, never in the collection form.
`PANEL_STATE_DIR` overrides private state storage (default `var/`).

## Operation

1. **New collection:** choose sources, airport pairs, booking windows, explicit
   Chrome mode, per-source concurrency, and recheck policy. The default windows
   match the problem statement: T+1, +7, +15, +30 and +45. Custom windows up to
   330 days are supported through exact-date adapter plans.
2. **Collectors / Run history:** follow actual agent stages and exact query dates.
   Failed searches retain their cause and evidence verification report. Pause,
   resume and pacing controls live on each airline’s collector page. No separate
   source-governance page or manual review form is required. An automatically
   paused airline is recorded as blocked while other selected collectors run.
3. **Scheduler:** choose daily time, IANA time zone, weekdays or fixed interval.
   Overlap is skipped; exact travel dates are assigned from the India day at
   occurrence creation. Missed occurrences are coalesced rather than replayed.
4. **Basket & weights:** save a version with explicit base dates, routes, positive
   relative weights, window set and minimum weighted coverage. The bootstrap's
   equal weights are labelled as prototype assumptions, never official DGCA/PSD.
5. **Tests & diagnostics:** queue an original collector's regression suite.
   Diagnostic execution removes desktop display variables.

All central mutations require a signed-in staff administrator and CSRF token.
Read-only observers can inspect data. Django administration is available at
`/admin/`. Configuration changes and collection controls produce audit records.

## Modes and safety

- Native headless is the default and remains native headless. There is no central
  automatic switch to visible Chrome.
- Explicit visible Chrome opens on the collector computer, requiring a desktop.
- SpiceJet additionally supports its existing Xvfb background-display mode.
- Original shared browser admission, persistent profiles and source pacing remain
  in force. The central worker defaults to one source at a time. Set
  `PANEL_SOURCE_WORKERS=2` or `3` only when the computer can support it.
- Source launch intervals have a 20-second minimum. IndiGo's original longer
  completion/burst rests remain in force in its job manager.
- Only allowlisted transient errors receive delayed central rechecks (1–3 central
  attempts, configurable rest, exponential backoff). A collector may itself make
  its existing bounded internal transport retry; central and internal attempts
  are separate levels. Original evidence preserves those internal attempts.
- CAPTCHA, 401/403, rate limiting, expired/invalid sessions and verification
  service denial pause the affected source. There is no IP rotation, browser
  profile clearing or challenge circumvention in the central panel. An operator
  can resume the collector explicitly from its page.
- Saved dates are never recalculated for a retry. Past travel dates cannot retry.

## Historical evidence and references

```sh
.venv/bin/python manage.py import_history
# Or one collector:
.venv/bin/python manage.py import_history --source spicejet
```

This invokes the original verifiers before ingestion. Run success flags alone
are insufficient. The importer is idempotent by evidence path and quote identity.
Private evidence stays in its original collector directory; normalized records
stay in the private database. No sample fares are inserted by bootstrap.

Every future verified collection is saved automatically. For a consistent private
database backup, CSV and evidence/checksum manifest, run:

```sh
.venv/bin/python manage.py archive_data
```

See [data storage and backtesting preparation](docs/STORAGE.md) for archive
contents, retention, export and restore guidance.

Official benchmark CSV columns:

```csv
month,origin,destination,average_fare,source_url,publisher,methodology
```

Upload through **Backtest & validation**. Dates must be month-start dates. Each
row requires a government/DGCA document URL, publisher and method/comparability
description. There are no placeholder benchmark rows. The 30-day audit cannot
pass without 30 genuinely observed collection days and a matching official
monthly fare reference. Missing days are not interpolated or relabelled.

The OTA registry includes MakeMyTrip, Yatra, EaseMyTrip, Cleartrip, Ixigo and
Goibibo. OTA integration is deferred to a later phase at the user's request.
These entries are extension slots; they do **not** provide live collection or
verified quote import yet. Future live OTA support requires a source-specific
approved adapter and independent rendered-page/fare verification.

## Analysis and API

See [methodology](docs/METHODOLOGY.md) and [API](docs/API.md). Data sources,
coverage, baseline, outlier exclusions and missing components remain visible.

```sh
.venv/bin/python manage.py create_api_key nso-research
```

The generated secret is shown once. Only its hash is stored. Use
`Authorization: Bearer YOUR_KEY` for read-only `/api/v1/` access. Revoke keys in
Django administration. Export normalized observations as CSV from the fare page.

## Verification and deployment

```sh
.venv/bin/python manage.py check
.venv/bin/python manage.py test desk.tests
```

Use a production WSGI server and reverse proxy for shared deployment. Set
`DJANGO_DEBUG=0`, a fixed `DJANGO_SECRET_KEY`, and `DJANGO_ALLOWED_HOSTS`.
Terminate HTTPS, serve `collectstatic` output, and set secure cookie/SSL settings
for that deployment. SQLite is intended for the local prototype and its single
orchestration worker; PostgreSQL and a distributed task lease are required before
multi-host worker deployment. Do not expose the original collector servers to the
internet. Back up `var/` and the collectors' private evidence together.

See [the acceptance ledger](docs/IMPLEMENTATION.md) for unfinished work and the
evidence needed to establish the full problem statement.
