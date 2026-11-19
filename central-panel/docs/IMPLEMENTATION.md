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
  breakers that require an operator to review access.
- Admin authentication, audit trail, configurable schedules/time zones/windows,
  route baskets/weight provenance and source compliance configuration.
- Normalized deduplicated verified fares, original component detail, no invented
  breakdowns or sold-out claims, missing/outlier quality states.
- Daily/weekly/monthly weighted APIx with explicit base period, comparable cells,
  coverage and missing data policy; trends, heatmap and lead-time analysis.
- Versioned read API, documented authenticated access and CSV export.
- First-party robots inspection, operator source review, official benchmark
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
The upstream and local five collector READMEs matched. Collector source files
were not edited for this integration. The central bridge calls existing job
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
or scheduled live collection was installed. Source access starts unreviewed and
live adapters stay disabled until permitted usage is recorded in the panel.

No new successful live search through the central panel is claimed. Existing
verified artifact imports establish historical data, not a future live success
rate. Airline availability, browser installation and source access still affect
new runs. Denials are retained and pause the affected source.

OTA adapters are deferred. Thirty daily collection dates and a matching official
monthly fare dataset have not been obtained. Public traffic/seat-factor reports
cannot substitute for fares; see PUBLIC-DATA.md. The default basket has explicitly
labelled configurable equal weights. Its base period remains unset: current
history does not justify silently lowering the coverage gate to publish APIx.

The local prototype uses one orchestration worker. Multi-host deployment needs a
server database and distributed task ownership, plus production HTTPS/WSGI setup.
