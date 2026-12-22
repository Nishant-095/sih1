# SpiceJet Fare Desk

A local browser-driven collector for SpiceJet's public booking website. It
supports one adult, one-way searches in INR, records each flight's lowest
available starting fare and itemized charges, and verifies the response against
the displayed flight card. Failed searches remain failures; no-flight results
require both an empty airline response and the website's visible no-flight notice.

## Setup and start

Install Node.js 20+, Google Chrome and Xvfb on Linux (`sudo apt install xvfb`), then run:

```sh
cd spicejet-collector
npm ci
npm run web
```

Open http://127.0.0.1:8790/. Choose routes, day offsets and Background Chrome, then
select **Collect fares**. **Use all nine routes** fills the same route set used
by the sibling collectors. Exact saved dates can also be entered individually.
The dashboard shows progress, verified fares, fare breakdowns, screenshots,
airline responses, saved-run history and a Stop control. It runs one search at
a time, grouping its dates in one browser with a 10-second minimum between
date submissions. The standalone dashboard does not automatically retry a failed
route session; the central scheduler owns configured retries and recovery. Browser admission is shared with
the sibling collectors to avoid excessive simultaneous browser use.

Background Chrome uses a separate virtual display, so no windows open on your
desktop. It is the default dashboard mode on Linux. Native headless Chrome is
also available but returned HTTP 403 during initial tests. HTTP
401, 403, 429 or a detected block stops queued searches; access is never retried
automatically. A zero-failure test batch measures that batch only and cannot
guarantee future website access or inventory.

If Chrome is installed elsewhere, set `SPICEJET_CHROME_PATH` to its executable
before starting. The launcher checks standard Chrome installation locations on
Linux, Windows and macOS. The background dashboard requires Linux and Xvfb;
set `SPICEJET_XVFB_PATH` for a custom Xvfb installation. The launcher can also
reuse the virtual-display runtime already installed by the sibling collector.
Windows and macOS are not live-tested here. `start.sh`
is a Bash shortcut; on Windows use `npm run web` from PowerShell.

## Terminal use and verification

Use a current or future travel date:

```sh
npm run collect -- --search DEL:BOM:YYYY-MM-DD --background
npm run verify -- runs/RUN_ID
npm run verify:batch -- web-runs/RUN_ID
npm test
```

A successful search stores `result.json`, the availability response, rendered
page, flight card HTML, screenshot, evidence hashes, progress events, browser
mode/version and source fingerprint in `runs/`. Dashboard batches are saved in
`web-runs/`. These private local artifacts and browser dependencies are excluded
from Git.

The verifier binds the requested route/date to the response, checks every
flight card and fare, and verifies evidence hashes. A rescheduled flight records
both the revised displayed times and the response's original times; a mismatch
is accepted only when the original times are explicitly crossed out in that
same card. Connecting flights preserve all flight numbers and their actual
origin/destination, including when a stopover airport appears later in the text.

See `LIVE-TEST-2026-11-04.md` for recorded test outcomes. The original failed runs
are preserved even when a later fixed run succeeds.

## Virtual display (Linux)

Choose **Virtual display (Linux)** in the collector web panel, or pass `--background` to the collector command:

```sh
npm run collect -- --background --search DEL:BOM:2026-12-18
```

Use a future travel date. This mode runs a headed browser on its own Xvfb display and closes the browser before closing that display. It does not use your desktop display. Install Xvfb or set `AIRFARE_XVFB_PATH` to its executable; the mode reports an error when Xvfb is unavailable or the host is not Linux. Native headless (`--headless`) and visible headed modes remain available. A virtual display does not guarantee airline acceptance or hardware GPU acceleration.

Route date collection keeps one browser and results page for each airport pair. The first date opens the homepage; later dates use **Modify Search** and change only the departure date. The dashboard and central scheduler group the route’s exact dates automatically, in date order, and close its browser before the next route. This works in native headless, visible, and virtual display modes.

The default minimum between date submissions is 10 seconds (`--min-interval-ms` for the CLI). Each date saves its own response, page, screenshot and independently verified result. A failed or blocked date preserves earlier results and leaves later dates unsubmitted; the central scheduler retains eligible work for its configured five-minute recovery/retry. Reuse reduces page/browser startup work, while the airline still receives one fare search per date.
