# API v1

Base: `/api/v1/`. A signed-in session or a read-only bearer key is required for
GETs. Admin mutation requests require an administrator session and CSRF token.
Keys cannot change schedules, runs, sources or baskets.

| Endpoint | Purpose |
|---|---|
| `GET state/` | Sources, routes, live tasks, worker health, RAM/agent capacity and aggregate counts |
| `GET runs/{uuid}/` | Plan, tasks, outcomes and recent stages |
| `GET runs/{uuid}/events/?after=ID` | Replayable event cursor (up to 200) |
| `GET quotes/?source=akasa&route=DEL-BOM&window=30&page=1` | Paginated normalized quotes |
| `GET quotes/export/` | Filtered CSV |
| `GET analytics/index/?frequency=daily&start=YYYY-MM-DD&end=YYYY-MM-DD` | APIx, provenance and coverage |
| `GET analytics/index/?frequency=weekly` | Weekly mean of published daily points |
| `GET analytics/index/?frequency=monthly` | Monthly mean and published-day count |
| `GET analytics/heatmap/` | Route/window matrix and lead-time/elasticity data |
| `GET analytics/backtest/` | 30 days ending today, daily source/route coverage and official-reference comparisons; optional start/end dates |
| `GET tasks/{id}/evidence/` | Verifier report, attempts and event timeline |
| `GET tasks/{id}/screenshot/` | Saved artifact PNG, administrator session only; not a live browser stream |
| `POST runs/` | Queue a collection plan |
| `POST runs/{uuid}/stop/` | Cancel unsent tasks; stop active workers gracefully |
| `POST runs/{uuid}/retry/` | New run containing only eligible exact-date tasks |
| `GET/POST schedules/` | List or create schedules (admin) |
| `POST schedules/{id}/` | Enable/pause a schedule |
| `DELETE schedules/{id}/` | Remove future scheduling; preserve runs, tasks and fares (admin, CSRF required) |
| `POST sources/{slug}/` | Configure interval, pause, enable or resume a collector |
| `POST sources/{slug}/policy/` | Inspect first-party robots rules and record the result (admin) |
| `GET/POST basket/` | Read active basket or create a new version (admin) |
| `GET/POST diagnostics/` | Inspect or queue allowlisted collector tests (admin) |
| `POST benchmarks/import/` | Multipart official reference CSV (`file`) |
| `GET audit/` | Administrator action trail |

Collection example:

```json
{
  "name": "Morning domestic basket",
  "sources": ["airindia", "express", "akasa", "indigo", "spicejet"],
  "routes": ["DEL-BOM", "DEL-BLR"],
  "windows": [1, 7, 15, 30, 45],
  "browser_mode": "headless",
  "concurrency": 1,
  "auto_retry": true,
  "max_attempts": 2,
  "retry_delay": 300
}
```

Deleting `/schedules/{id}/` returns `{ "id": 123, "deleted": true }`; a missing or
already deleted schedule returns JSON with HTTP 404. Deletion is recorded in the
audit trail. An occurrence already claimed by the scheduler keeps its queued or
running collection, attempts and saved fare evidence; only future occurrences
are removed. There is no bulk-delete operation.

Central runs use up to two reusable agents, reduced to one by memory limits.
Agents start with Air India and SpiceJet, then take the next ready pair in the
order Air India, SpiceJet, Akasa, Express, IndiGo. Both searches in a pair must
finish before the next pair starts. Unselected, cooling or paused airlines are
skipped when forming a pair. Each airline keeps its configured query order and
never has two simultaneous searches. `min_interval` (10 seconds or more, subject
to recorded crawl delay) spaces starts. IndiGo retains its original collector
pacing, browser lifecycle and internal retries; other adapters defer retries to
the central queue. `concurrency` remains accepted for compatibility. Plans record
`dispatch_policy: paired_airline_rotation_v5`, `wave_size`, `agent_limit` and
`airline_rotation_order`. Events identify the route/date and reusable agent.
Rotation does not override a denial.
Recheck plans also include `exact_queries` with their original task IDs; their
route/window summaries do not request additional Cartesian combinations.

The schedule shape adds `frequency: daily|interval`, `local_time: HH:MM`,
`timezone_name: Asia/Kolkata`, `weekdays: [0,1,2,3,4,5,6]` and/or
`interval_minutes` (minimum 15).

Queries use ISO dates and timestamps. Monetary values serialize as decimal
strings; analysis values are numeric. `null` means unavailable, not zero.
Index points include `status`, `coverage`, `quotes` and `value`. Only `published`
points carry an index number. Source warnings and the active basket provenance
must accompany downstream presentations of the index.

CSV exports include stable observation fingerprints, run/task IDs, actual India
collection day, collection timestamp, exact travel date, actual advance days,
known components and quality flags. They retain unknown components as blanks.
Full private backup/export manifests are available through `archive_data`; see
[storage](STORAGE.md).


Sources expose `auto_recover`, `recovery_next_at`, `recovery_failures`,
`recovery_probe_task_id` and `recovery_check_running`. All five airline adapters
start with `auto_recover: true`. `POST sources/{slug}/` accepts a boolean
`auto_recover`; `resume: true` clears the pause and requeues unfinished access
failures/skips in the affected run, including work removed from a live queue.
A temporary access block schedules one check after 300 seconds. Only a verified
successful/empty result clears the block; failed checks also wait 300 seconds before retrying.
Any longer Retry-After hint supplied by the airline is respected.
Current and future work continue automatically, but stopped runs, disabled
collectors and past travel dates are never restarted by this mechanism.
`access_cooldown`, `access_restored` and `access_work_resumed` events make these
transitions inspectable; previous failed attempts remain immutable.
