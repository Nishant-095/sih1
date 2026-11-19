# Longitudinal data storage

This phase connects the five airline collectors. OTA collection is deferred at
the user's request. Every independently verified observation is stored as it is
collected; the system does not need a completed backtest before saving data.

## What is retained

The private SQLite database is `var/panel.sqlite3` by default. Set
`PANEL_STATE_DIR` before starting both the server and worker to use another
private location. Each quote keeps its stable fingerprint, source, route,
flight/cabin, actual collection timestamp, exact travel date, actual lead time,
currency, displayed fare, known fee components, quality flags and original raw
fare. Unknown components remain null. Run, task, attempt, event, schedule,
verification and basket-version records are stored alongside observations.

Re-importing the same observation does not create a duplicate. A new collection
time produces a new observation. Outliers remain stored even though analytics
exclude them. Failed and empty searches remain task outcomes and never become
invented price quotes. Stopping the server does not erase saved records.

Browser artifacts remain in each original collector's private run directory or
`var/collector-runs/`. Database evidence references point to those directories.
Historical imports re-run the original independent verifiers. They do not trust
a saved success flag. Incomplete verifier output aborts before database writes.

SQLite uses WAL, FULL synchronous writes and short IMMEDIATE write transactions
to support the local web process, heartbeat and single orchestration worker.
This is a local prototype, not a multi-host distributed queue. These settings
follow [Django's SQLite configuration](https://docs.djangoproject.com/en/5.2/ref/databases/#transactions-behavior).

## Export and archive

Use **Fare observations → Export CSV**, or **Backtest & validation → Export
stored fares**, to download normalized records with observation fingerprints,
run/task identifiers, collection dates, components and quality flags. A filtered
fare view exports the same filters. CSV is a research export; the database and
original artifacts preserve the complete record.

Create a consistent backup while the local worker is running:

```sh
cd central-panel
.venv/bin/python manage.py archive_data
# Or select a new private directory:
.venv/bin/python manage.py archive_data --output /private/backups/apix-2026-11-19
```

An archive contains:

- `panel.sqlite3`: a consistent SQLite online-backup snapshot, integrity checked.
- `observations.csv`: all quote rows, including outliers and verification flags.
- `evidence-index.jsonl`: task outcomes, verifier reports and artifact locations.
- `manifest.json`: row counts, real India collection dates, source counts and
  SHA-256 checksums of the other files.

All exports are derived from the same snapshot. The command refuses to overwrite
an existing directory. Archive directories are private (0700), files private
(0600). The database also contains accounts, sessions and settings; keep the
archive private. Generated archives and collected data are excluded from Git.

Copy the referenced artifact directories to backup storage as well. The archive
does not duplicate large browser evidence or browser profiles. Preserve paths or
update references when moving evidence. Verify the manifest checksums after
copying. Use SQLite's online backup or this command, rather than copying only a
live `.sqlite3` file while its WAL contains pending changes.

Restore into a separate state directory with the worker stopped. Before starting
a restored worker, disable schedules and live sources and review interrupted
tasks, so an old queued plan is not submitted inadvertently. Use a local-only
server for the initial review. Keep the live database and backup separate.

## Accumulating a backtest

Configure a permitted airline's daily schedule with consistent routes, Economy
fares and T+1, T+7, T+15, T+30 and T+45 windows. The default is native headless;
visible Chrome is an explicit option. Source denials pause that source and
transient failures receive bounded delayed rechecks. The collection calendar
shows accepted, verified Economy observations by their actual India day, airline
and route count. Its default audit period is the 30 days ending today.

The imported local history currently contains five collection dates, not thirty.
Thirty travel dates, duplicate imports or a new file modification time do not
create thirty observed days. Future backtests need genuine daily observations
and a matching official monthly fare reference. The import and comparison
workflow is ready; a completed 30-day empirical validation is deferred until
those inputs exist. See [methodology](METHODOLOGY.md) and
[public data research](PUBLIC-DATA.md).
