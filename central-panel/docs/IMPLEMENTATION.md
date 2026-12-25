# Central panel acceptance ledger

Objective: implement the Django central airfare control panel requested in the
goal attachment, preserving all five independent Node/browser collectors.

The interface uses a nested sidebar, matte black surfaces, white light, angular
geometry, large readable serif typography, responsive controls, and informative
motion that respects reduced-motion settings.

## Agreed phase

The user requested airline integration and storage now, with OTA scrapers and
integration deferred. The panel therefore connects the existing five airline
packages and preserves genuine observations for later backtesting. The original
30-day empirical demonstration needs real daily history and an official fare
reference; it is not represented as completed by this software delivery.

## Implemented

- Five modular adapters; exact route/date tasks; native headless, explicit visible
  Chrome and supported background display; independent source evidence checks.
- Durable run/task/attempt/event storage; live per-worker progress; stop and
  restart recovery; bounded, delayed automatic transient rechecks; denial circuit
  breakers with explicit collector pause/resume controls.
- Admin authentication, audit trail, configurable schedules/time zones/windows,
  route baskets/weight provenance and source compliance configuration.
- Normalized deduplicated verified fares, original component detail, no invented
  breakdowns or sold-out claims, missing/outlier quality states.
- Daily/weekly/monthly weighted APIx with explicit base period, comparable cells,
  coverage and missing data policy; trends, heatmap and lead-time analysis.
- Versioned read API, documented authenticated access and CSV export.
- Optional first-party robots diagnostics, official benchmark
  import and clearly disabled OTA extension slots for the later phase.
- Automated tests and UI checks at desktop/mobile widths; diagnostic test runner.
- Backtest audit, daily history calendar, official comparison workflow and
  coverage gaps. No synthetic dates or placeholder reference values.
- Consistent SQLite online backup, observation CSV, evidence inventory, row/date
  counts and SHA-256 manifest. Live storage uses WAL and short IMMEDIATE writes.
- Setup, operation, methodology, source policy and deployment documentation.

## Verification · 19 November 2026

2026-11-19: read the goal attachment, repository overview and five collector
README files; checked upstream overview through the GitHub connector. Local
repository initially clean on main at 33aa343. Existing collectors remain intact.
User selected public data and configurable weights rather than supplying PSD.
The upstream and local five collector READMEs initially matched. The central
integration preserves collector modules. A later live test required a focused
Express cookie-dialog fix; no collector architecture was replaced. The central bridge calls existing job
managers, shared browser admission, pacing and independent saved-evidence checks.

Verified imports retain **3,544 observations**: Air India 2,275, Express 476,
Akasa 508, SpiceJet 285 and IndiGo 0 (no local IndiGo historical evidence).
There are five actual collection dates: 27, 28 and 29 October, 3 and 4 November
2026. Re-importing all available history added **zero duplicate observations**.
Failed artifacts remain rejected. Native headless claims distinguish recorded
configuration from an observed process argument; unknown historical modes are
labelled unknown rather than assigned the headless default.

- Django system/schema checks and all **54 automated tests** passed. Tests cover planning, bounded
  retries, denial handling, process protocol, schedules, normalization, quality,
  index coverage, authentication, evidence containment and snapshot integrity.
- All five real adapters passed the exact-date failure-path smoke test using
  an intentionally absent Chrome executable. This validates handoff and safe
  failure, **not** successful live airline collection. A large Unicode verifier
  record is checked for complete output before process exit.
- The native headless UI review rendered all 15 sections without JavaScript or
  local HTTP errors, tested the collection composer, and checked mobile sidebar
  and fare-table layouts. Desktop/mobile screenshots were visually inspected.
- A central diagnostic executed the original SpiceJet suite: the first run
  preserved a screenshot-capture failure (19/20); the second passed 20/20.
- A real archive matched all 3,544 CSV rows to its database snapshot, passed
  SQLite integrity checking and matched every recorded file checksum.
- History re-import passed while the central worker heartbeat was active after
  fixing a SQLite deferred-lock upgrade. A separate fix flushes large Node
  verifier records before exit; truncated/invalid protocol now aborts import.

Generated evidence is private under `var/`; it is not committed. A GitHub Actions
workflow is included, but no remote workflow result is claimed for this branch.

## Operational limits and later work

The local server and central worker are available at `http://127.0.0.1:8000/`.
The user creates their own administrator through first-time setup; temporary
visual-review authentication is isolated from that database. No default password
or scheduled live collection was installed. The later user request removed the manual review gate and enabled the five
airline collectors. Pause/resume and launch pacing are controlled directly from
each collector page; existing source metadata is retained for compatibility.

Historical artifact imports establish past observations, not a future live
success rate. A bounded native-headless live batch was started after removing
the gate; its outcomes are retained in Run history. Airline availability, browser installation and source access still affect
new runs. Denials are retained and pause the affected source.

OTA adapters are deferred. Thirty daily collection dates and a matching official
monthly fare dataset have not been obtained. Public traffic/seat-factor reports
cannot substitute for fares; see PUBLIC-DATA.md. The default basket has explicitly
labelled configurable equal weights. Its base period remains unset: current
history does not justify silently lowering the coverage gate to publish APIx.

The local prototype uses one orchestration worker. Multi-host deployment needs a
server database and distributed task ownership, plus production HTTPS/WSGI setup.

## Follow-up · direct collector controls

The user requested removal of Source governance and the manual start gate. The
sidebar entry and review form were removed, old bookmarks redirect to Collection
network, and pause/resume/pacing controls now sit on each airline's page. Plan
creation, worker launch and bounded rechecks no longer depend on a review field
or a central robots preflight. Optional `inspect_sources` diagnostics remain
available independently. Actual collector denials still produce blocked tasks.

All 55 central tests passed after the change. The browser review passed across
14 sections, including the old-URL redirect, collector settings without terms
fields, the composer and mobile navigation/table checks.

A five-airline native-headless live batch was started for DEL–BOM on 20 November
2026. Air India independently verified 22 fares. The live run exposed missing
IndiGo Playwright dependencies (installed from its unchanged lockfile), plus an
Express cookie overlay whose buttons had changed. Express now dismisses it via
its ordinary Reject All/Accept All controls; all 41 Express tests passed,
including a real native-headless consent-dialog regression. Focused follow-up
runs retain the initial failures and verify the repairs without rewriting history.
Detailed current outcomes are in Run history; enabling a collector does not
claim every airline accepts every headless request.

The Express live retry independently verified 17 fares. Its flattened job summary
omitted route fields, exposing a central ingestion bug: live ingestion now reads
the exact original verified result (including query and collection timestamp),
not that display summary. A regression covers the distinction. The 17 saved
fares were reverified and recovered in a separate evidence-recovery run without
another airline request; original failed attempts remain intact.

Live observations from this check: Air India 22 and Express 17, both with an
observed native `--headless` process argument. IndiGo now launches but returned
EMPTY_RESULTS; Akasa exhausted two network-failure attempts; SpiceJet returned
ACCESS_DENIED. These are recorded as failures, not successful collections.
One automatically paused airline no longer prevents the other selected airlines
from starting: its own task is blocked before browser launch. The central worker
and server remain online for new collections.
