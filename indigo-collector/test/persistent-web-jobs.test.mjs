import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { JobManager } from '../src/web-jobs.mjs';

async function makeRun({ deny = false, hold = false, browserMode = 'headless', fakePid = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-route-batch-'));
  const launches = [], children = [];
  const signals = [];
  const manager = new JobManager({ root, packageRoot: root, minLaunchGapMs: 0,
    completionGapMs: 0, retryGapMs: 0, persistentWorkers: true, spawnWorker: (_, args) => {
      launches.push(args);
      const child = new EventEmitter(); child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      if (fakePid) child.pid = 2147483000;
      child.kill = signal => {
        signals.push(signal);
        if (fakePid) setImmediate(() => {
          child.stdout.end(); child.stderr.end(); child.emit('close', null, signal);
        });
      };
      children.push(child);
      if (deny) {
        setImmediate(() => { void (async () => {
          const searches = args.flatMap((arg, index) => arg === '--search' ? [args[index + 1]] : [])
            .map(value => { const [origin, destination, travelDate] = value.split(':');
              return { origin, destination, travelDate }; });
          const runRoot = path.join(args[args.indexOf('--output') + 1], 'fixture-run');
          await fs.mkdir(runRoot, { recursive: true });
          const summaries = [];
          for (const [index, query] of searches.entries()) {
            const dir = path.join(runRoot,
              `${String(index + 1).padStart(2, '0')}-${query.origin}-${query.destination}-${query.travelDate}`);
            await fs.mkdir(dir);
            let result;
            if (index < 2) {
              const hash = value => crypto.createHash('sha256').update(value).digest('hex');
              const page = 'results.html', screenshot = 'results.png', responseFile = 'response.json';
              const response = { data: { currencyCode: 'INR', trips: [{ origin: query.origin,
                destination: query.destination, journeysAvailable: [{ journeyKey: `journey-${index}`,
                  designator: { origin: query.origin, destination: query.destination,
                    departure: `${query.travelDate}T03:00:00` },
                  segments: [{ identifier: { carrierCode: '6E', identifier: '353' } }],
                  passengerFares: [{ isActive: true, totalPublishFare: 4700,
                    totalTax: 1447, totalFareAmount: 6147 }] }] }] } };
              const responseText = JSON.stringify(response);
              await fs.writeFile(path.join(dir, page), '<html>results</html>');
              await fs.writeFile(path.join(dir, screenshot), Buffer.from('image'));
              await fs.writeFile(path.join(dir, responseFile), responseText);
              await fs.writeFile(path.join(dir, 'row.html'), `<div data-journey-key="journey-${index}">6E 353</div>`);
              await fs.writeFile(path.join(dir, 'details.html'), '<div>4,700 1,447 6,147</div>');
              await fs.writeFile(path.join(dir, 'detail.png'), Buffer.from('detail'));
              const collectedAt = new Date().toISOString();
              const fare = { ...query, journeyKey: `journey-${index}`, flights: ['6E 353'], collectedAt,
                price: { currency: 'INR', base: 4700, taxesAndFees: 1447, total: 6147 },
                sourceOffer: { responseFile, responseSha256: hash(responseText) },
                evidence: { resultPage: page, resultScreenshot: screenshot,
                  rowHtml: 'row.html', rowSha256: hash(`<div data-journey-key="journey-${index}">6E 353</div>`),
                  detailHtml: 'details.html', detailSha256: hash('<div>4,700 1,447 6,147</div>'),
                  detailScreenshot: 'detail.png', detailScreenshotSha256: hash(Buffer.from('detail')) } };
              result = { query, status: 'ok', collectedAt, cause: null, fares: [fare],
                evidence: [{ html: page, screenshot }], attempts: [{ stage: 'complete' }] };
            } else if (index === 2) result = { query, status: 'blocked', collectedAt: new Date().toISOString(),
              cause: { code: 'ACCESS_DENIED', detail: 'HTTP 403' }, fares: [], evidence: [],
              attempts: [{ failure: { code: 'ACCESS_DENIED' } }] };
            else result = { query, status: 'skipped', collectedAt: new Date().toISOString(),
              cause: { code: 'BATCH_STOPPED' }, fares: [], evidence: [], attempts: [] };
            await fs.writeFile(path.join(dir, 'result.json'), JSON.stringify(result));
            summaries.push({ query, status: result.status });
          }
          const eventRecords = searches.slice(0, 2).map(query => ({ event: 'search_complete', query }));
          eventRecords.push({ event: 'search_failure', code: 'ACCESS_DENIED', query: searches[2] });
          await fs.writeFile(path.join(runRoot, 'manifest.json'), JSON.stringify({
            runId: 'route-batch-denial', requestedSearches: searches, status: 'blocked', searches: summaries
          }));
          await fs.writeFile(path.join(runRoot, 'events.ndjson'), eventRecords.map(record => JSON.stringify(record)).join('\n') + '\n');
          child.stdout.write(`RUN_DIR=${runRoot}\n`);
          for (const record of eventRecords) child.stdout.write(`${JSON.stringify(record)}\n`);
          child.stdout.end(); child.stderr.end(); child.emit('close', 2, null);
        })().catch(error => child.emit('error', error)); });
      } else if (!hold) setImmediate(() => {
        child.stdout.end(); child.stderr.end(); child.emit('close', 2, null);
      });
      return child;
    } });
  const run = await manager.create({ routes: ['DEL-BOM'], offsets: [1, 7, 15, 30, 45],
    concurrency: 1, browserMode });
  return { root, manager, run, launches, children, signals };
}

test('route batch sends five dates in one Chrome launch and preserves per-date failure states', async () => {
  const f = await makeRun();
  try {
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('route batch did not finish')), 1000);
      f.manager.on('change', (_, snapshot) => {
        if (snapshot.id === f.run.id && snapshot.status === 'partial') {
          clearTimeout(timer); resolve(snapshot);
        }
      });
    });
    const result = await done;
    assert.equal(f.launches.length, 1);
    assert.match(f.launches[0][0], /collect-with-chrome\.mjs$/);
    assert.equal(f.launches[0].filter(arg => arg === '--search').length, 5);
    assert.equal(result.browserLifecycle, 'per_route');
    assert.deepEqual(result.tasks.map(task => task.status), Array(5).fill('failed'));
    assert.deepEqual(result.tasks.map(task => task.travelDate).length, 5);
    assert.ok(result.tasks.every(task => task.cause.code === 'WORKER_DID_NOT_SAVE_RUN'));
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('a date denial stops submission and records later dates as skipped', async () => {
  const f = await makeRun({ deny: true });
  try {
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`denied route batch did not stop: ${JSON.stringify(f.manager.snapshot(f.manager.jobs.get(f.run.id)))}`)), 1000);
      f.manager.on('change', (_, snapshot) => {
        if (snapshot.id === f.run.id && snapshot.status === 'blocked') {
          clearTimeout(timer); resolve(snapshot);
        }
      });
    });
    assert.equal(f.launches.length, 1);
    assert.equal(f.launches[0].filter(arg => arg === '--search').length, 5);
    assert.equal(result.stopReason, 'ACCESS_DENIED');
    assert.deepEqual(result.tasks.slice(0, 2).map(task => [task.status, task.evidenceVerified]),
      [['ok', true], ['ok', true]]);
    assert.deepEqual(result.tasks[2].status, 'blocked');
    assert.equal(result.tasks[2].cause.code, 'ACCESS_DENIED');
    assert.deepEqual(result.tasks.slice(3).map(task => task.status), ['skipped', 'skipped']);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('cancelling a one-shot route child signals it in all browser modes despite persistentWorkers=true', async () => {
  for (const browserMode of ['headed', 'headless', 'background']) {
    const f = await makeRun({ hold: true, fakePid: true, browserMode });
    try {
      const running = new Promise(resolve => f.manager.on('change', (_, snapshot) => {
        if (snapshot.id === f.run.id && snapshot.tasks.some(task => task.status === 'running')) resolve();
      }));
      await running;
      const cancelled = new Promise(resolve => f.manager.on('change', (_, snapshot) => {
        if (snapshot.id === f.run.id && snapshot.status === 'cancelled') resolve(snapshot);
      }));
      await f.manager.cancel(f.run.id);
      const result = await cancelled;
      assert.equal(f.launches.length, 1);
      assert.deepEqual(f.signals, ['SIGTERM']);
      assert.ok(result.tasks.every(task => ['interrupted', 'skipped'].includes(task.status)));
      assert.equal(result.browserMode, browserMode);
    } finally { await fs.rm(f.root, { recursive: true, force: true }); }
  }
});
