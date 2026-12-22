# APIx · Airfare Observatory

A Django control room for the five independent airfare collectors. Each package
keeps its own collection and evidence verification. Python owns the database, central worker,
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

`PANEL_NODE` may point to a Node executable not on PATH. The worker discovers a
standalone Chrome, Chromium or Brave installation, or uses the executable set in
`PANEL_BROWSER_EXECUTABLE`. This one setting overrides all five collectors'
browser paths. Agent-managed and Playwright-cache browser binaries are rejected;
there is no fallback to Codex's browser. `start.sh` also detects a user-installed
`~/.local/bin/google-chrome` without requiring a desktop PATH change. On this
computer the official standalone Google Chrome installation is available there;
native headless Air India collection passed with it after failing in Snap Brave.
The IndiGo collector retains its original native headless launcher and browser
lifecycle. Its v3 flight-search and session endpoints are recognized, retries stay
headless and wait five minutes, and saved fare evidence survives interrupted runs.
The original v2 endpoint remains supported.
The original per-airline proxy variables remain supported. Credentials stay in
the environment, never in the collection form.
`PANEL_STATE_DIR` overrides private state storage (default `var/`).

Proxy fallback uses `var/proxy-routes.json`, or the JSON file selected by
`PANEL_PROXY_CONFIG`; see `proxy-routes.example.json`. Each airline has its own
ordered pool and durable selected route. An explicit `server: null` entry starts
with direct access. After a confirmed access block, the next automatic check
uses the next proxy after the five-minute cooldown (or a longer airline
Retry-After). It does not silently return to direct access when proxies fail.
The browser verifies its proxy exit before submitting the airline search and
keeps route profiles separate. Proxy credentials reference environment-variable
names and never enter task evidence. A working IP echo does not establish that
an airline will accept flight searches through that exit.

The browser selector offers **Native headless**, **Visible browser**, and **Virtual display (Linux)** for all five airline collectors. Virtual display runs headed Chrome inside an owned Xvfb display; the selection is saved on runs, retries and schedules. Install Xvfb or set `AIRFARE_XVFB_PATH`. The collector closes Chrome before stopping its display, and missing Xvfb produces an explicit error. Existing schedules keep their saved mode.

A proxy that passes its IP check but repeatedly cannot load the booking application is also eligible for failover: after two consecutive unavailable responses on the same automatic recovery probe and verified route, the next proxy is selected. Ordinary unpaused site outages retain their normal retry policy. Confirmed proxy tunnel failures rotate immediately; every automatic access retry still waits at least five minutes.

## Operation

1. **New collection:** choose sources, airport pairs, booking windows, explicit
   browser mode and recheck policy. Browser agents are sized automatically. The default windows
   match the problem statement: T+1, +7, +15, +30 and +45. Custom windows up to
   330 days are supported through exact-date adapter plans.
2. **Collectors / Run history:** follow actual agent stages and exact query dates.
   Failed searches retain their cause and evidence verification report. Pause,
   resume and pacing controls live on each airline’s collector page. No separate
   source-governance page or manual review form is required. An automatically
   blocked airline waits for its automatic five-minute access check while other collectors run.
3. **Scheduler:** choose daily time, IANA time zone, weekdays or fixed interval.
   Overlap is skipped; exact travel dates are assigned from the India day at
   occurrence creation. Missed occurrences are coalesced rather than replayed.
   After downtime, an interval schedule starts one catch-up run and keeps future
   occurrences on its original cadence; a late restart does not shift the clock.
   Each schedule has its own ID and browser mode. Creating another schedule with
   the same name does not replace the older one; pause or delete unwanted schedules.
   Run history shows its originating schedule ID and keeps the mode actually
   requested for that run. Visible mode is labelled **Visible browser**.
   **Delete** removes the schedule and future occurrences; saved runs and fares
   stay available, and an already running collection continues.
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
  automatic switch to a visible browser.
- Visible mode opens the standalone browser on the collector computer. Desktop
  launch hints inherited from ChatGPT/Codex are removed. Each collector uses its
  own scraper profile; personal browser profiles and tabs are not attached.
- Each central airline turn collects one route's due dates in one owned browser:
  the first date opens the homepage, then later dates use the results-page edit
  form. This applies to all five airlines and all three browser modes. Every
  date needs a fresh exact-date response, matching rendered results and separate
  evidence before its record can be saved. Nine routes with five dates use nine
  normal homepage visits and 45 fare searches per airline; recovery can add visits.
  Dates wait at least 10 seconds between submissions. Source launch spacing and
  five-minute recovery remain separate. Completed dates and retries not yet due
  are excluded from the route group. A denial preserves completed dates and holds
  the untouched tail until the single recovery probe verifies access. Untouched
  dates after a transient service failure can retry without a false submitted
  attempt. Profiles retain cookies; Air India removes its disposable headless
  route profile after shutdown. Different routes do not share a browser session.
- For Air India, Express, Akasa and SpiceJet, session restoration is disabled in each dedicated scraper profile before
  launch, so saved tabs cannot reopen after cleanup. Opening a new search tab
  closes previous and unused tabs, including tabs that appear during cleanup.
  A context watcher also closes late orphan blank tabs after a navigation grace
  period; active search pages and booking popups with an opener are retained.
  The watcher is removed when that dedicated context closes. The current search page keeps the browser
  alive between retry attempts, so blank anchor tabs do not accumulate. Profile
  persistent cookies are preserved. Completed, failed and cancelled jobs close their owned
  browser rather than only disconnecting from it or terminating a launch wrapper.
- All five collectors support headed Chrome on an isolated Xvfb display through
  **Virtual display (Linux)**, in addition to native headless and visible modes.
- Central runs use up to two reusable browser agents, reduced to one by device
  RAM or `PANEL_SOURCE_WORKERS=1`. Shared hardware admission still applies.
- Agents move in pairs: **Air India → SpiceJet → Akasa → Express → IndiGo**,
  skipping unselected, paused or cooling airlines when forming a pair. Agent 1
  starts Air India and agent 2 starts SpiceJet when both are selected and ready.
  Both searches must finish and close their browsers before either agent moves
  to the next pair. A fast worker waits for its peer. Once both are free, the
  agents take the next two ready airlines in order; the rotation wraps around.
- Each airline keeps its configured route/date order. Every planned exact query
  is collected once. Five routes × one date × five airlines means 25 queries;
  nine routes × five dates × five airlines means 225. At most two browsers, and
  one per airline, are active. A single ready airline can run alone; a cooling
  airline does not reserve a browser or prevent other ready work.
- `min_interval` is the minimum time **between starts** for the same airline.
  New sources start at 10 seconds. Collector settings retain saved intervals
  across restarts.
  Search duration counts toward the interval; a 20-second search with a
  10-second interval has no extra post-search wait. The configurable floor is
  10 seconds, subject to any recorded crawl delay. Validate smaller intervals
  against real outcomes; no interval guarantees access.
  IndiGo's saved burst rests still apply. Adapters use one collector attempt per turn, with bounded central
  transient rechecks deferred until the first pass ends. Denials pause the source.
  Plans record `paired_airline_rotation_v5`, `wave_size`, `agent_limit` and
  `airline_rotation_order`; events record each agent/query.
- If the restored IndiGo collector reports `EMPTY_RESULTS` after its flight
  request failed, the panel uses that exact query's saved request evidence to
  classify the failure and apply its normal retry policy. An HTTP denial requires
  a recorded status; a transport error alone is `SITE_NETWORK_FAILURE`. Original
  collector artifacts remain unchanged and no no-flights observation is stored.
- The four updated collectors check current available RAM, keeping 1 GiB for the
  device and reserving 768 MiB per starting browser. Startup reservations
  subtract memory already used by that worker's process tree. A shared atomic
  admission check prevents different airlines from promising the same RAM.
  Low memory queues new browsers; existing searches finish normally. Saved
  sessions and each airline's launch intervals remain in force. The Overview
  displays available RAM and the device's agent limit.
- All five airline collectors enable automatic access recovery by default.
  A temporary access block starts a **five-minute timer**. Other airlines keep
  running. Once due, one exact search checks access; a verified fare/no-flight
  result releases the waiting queue. Another block or an inconclusive result
  schedules the next check 300 seconds later, keeping five-minute waits while access remains blocked. Any supplied longer Retry-After
  hint is respected. The timer, chosen check and failure count survive restarts.
- Manual resume restores unfinished searches to an already-running rotation;
  it does not merely clear a status badge. Successful tasks are never repeated,
  old failed attempts/evidence remain saved, and cancelled runs stay cancelled.
  Legacy access-block skips in the affected latest run are recovered as well.
- An access cooldown occupies no browser agent. Once only blocked sources are
  waiting, the worker yields the run so other queued collections can proceed.
  Disabled collectors and manual pauses are respected. Administrators can turn
  automatic checks off in collector settings. No access is claimed restored
  until an actual search passes independent verification.
- Ordinary transient retries still follow the run's 1–3 attempt limit and
  configured fixed delay. The access timer is a separate source-level policy and
  remains active while future-date work exists, without requiring manual resume.
  CAPTCHA challenges are not solved by the timer.
- An Air India booking page that fails to render is eligible for the configured
  bounded recheck in a fresh collector browser. The first attempt and evidence
  remain saved; access denials are never treated as page-load retries.
- Akasa uses a separate `headless-cdp-v1` profile for the new native-headless
  launcher. The old Playwright profile and its cookies remain on disk.
- Saved dates are never recalculated for a retry. Past travel dates cannot retry.

For a bounded visible-mode run on Linux, the optional runtime observer records
collector-owned Chrome arguments and a real desktop connection (mapped X11
windows or a connection to this GNOME desktop's native Wayland socket):

```sh
.venv/bin/python scripts/audit-visible-run.py --run RUN_UUID \
  --output var/mode-review/runtime.json
```

Attach it before the browsers launch, with the same desktop environment as the
worker and only one central run active. It does not start airline searches.
Its private report distinguishes process evidence from fare verification;
opening a visible browser does not guarantee an airline returns usable fares.

For a native headless run, start the process observer before its browsers launch:

```sh
.venv/bin/python scripts/audit-headless-run.py RUN_UUID var/headless-review/runtime.json
```

After completion, independently recheck every saved query, fare artifact and
stored observation against the actual headless processes:

```sh
.venv/bin/python scripts/audit-headless-results.py RUN_UUID \
  --runtime-report var/headless-review/runtime.json \
  --output var/headless-review/verified-results.json
```

The result check rejects incomplete or failed cohorts, missing native-process
proof, browsers that stayed alive, mixed collector builds, stale or mismatched
fare observations, and artifacts rejected by the original independent verifiers.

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
