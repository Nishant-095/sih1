import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { JobManager, istDate, validatePlan } from '../src/web-jobs.mjs';

test('India day rollover determines the five offered dates', () => {
  const now = new Date('2026-09-26T19:00:00Z'); // 27 September in India
  assert.equal(istDate(1, now), '2026-09-28');
  assert.equal(istDate(45, now), '2026-11-11');
});

test('expands deduplicated route and date pairs within worker limits', () => {
  const plan = validatePlan({ routes: ['del-bom', 'DEL-BOM', 'BLR-HYD'],
    offsets: [7, 1, 7], concurrency: 3 }, new Date('2026-09-26T10:00:00Z'));
  assert.equal(plan.tasks.length, 4);
  assert.deepEqual(plan.tasks.map(task => `${task.origin}-${task.destination}:${task.travelDate}`),
    ['DEL-BOM:2026-09-27', 'DEL-BOM:2026-10-03',
      'BLR-HYD:2026-09-27', 'BLR-HYD:2026-10-03']);
  assert.throws(() => validatePlan({ routes: ['DEL-DEL'], offsets: [1] }), /Invalid route/);
  assert.throws(() => validatePlan({ routes: ['DEL-BOM'], offsets: [2] }), /Choose/);
  assert.throws(() => validatePlan({ routes: ['DEL-BOM'], offsets: [1], concurrency: 4 }), /Agents/);
  assert.equal(validatePlan({ routes: ['DEL-BOM'], offsets: [1], browserMode: 'headless' }).browserMode,
    'headless');
  assert.equal(validatePlan({ routes: ['DEL-BOM'], offsets: [1], browserMode: 'background' }).browserMode,
    'background');
  assert.equal(validatePlan({ routes: ['DEL-BOM'], offsets: [1] }).concurrency, 1);
  assert.equal(validatePlan({ routes: ['DEL-BOM', 'DEL-BLR'], offsets: [1] }).concurrency, 2);
  assert.throws(() => validatePlan({ routes: ['DEL-BOM'], offsets: [1], browserMode: 'unknown' }), /Browser mode/);
});

test('one route with five dates starts one Chrome child with five distinct search arguments', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-route-batch-'));
  const launches = [], children = [];
  const manager = new JobManager({ root, packageRoot: path.resolve('.'), minLaunchGapMs: 0,
    completionGapMs: 0, retryGapMs: 0, spawnWorker: (_command, args) => {
      launches.push(args);
      const child = new EventEmitter(); child.stdout = new PassThrough();
      child.stderr = new PassThrough(); children.push(child);
      setImmediate(() => { child.stdout.end(); child.stderr.end(); child.emit('close', 2, null); });
      return child;
    } });
  try {
    const created = await manager.create({ routes: ['DEL-BOM'], offsets: [1, 7, 15, 30, 45], concurrency: 1 });
    const done = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('route batch did not finish')), 1000);
      manager.on('change', (_, snapshot) => {
        if (snapshot.id === created.id && snapshot.status === 'partial') {
          clearTimeout(timer); resolve(snapshot);
        }
      });
    });
    assert.equal(launches.length, 1);
    const searches = launches[0].flatMap((arg, index) => arg === '--search' ? [launches[0][index + 1]] : []);
    assert.equal(searches.length, 5);
    assert.equal(new Set(searches).size, 5);
    assert.equal(done.tasks.length, 5);
    assert.ok(done.tasks.every(task => task.status === 'failed' &&
      task.cause.code === 'WORKER_DID_NOT_SAVE_RUN'));
    assert.equal(done.browserLifecycle, 'per_route');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('all browser modes use 10-second route date spacing independently of route-launch and retry waits', async () => {
  for (const browserMode of ['headed', 'headless', 'background']) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-date-spacing-'));
    const launches = [];
    const manager = new JobManager({ root, packageRoot: path.resolve('.'), minLaunchGapMs: 75000,
      completionGapMs: 0, spawnWorker: (_command, args) => {
        launches.push(args);
        const child = new EventEmitter();child.stdout = new PassThrough();child.stderr = new PassThrough();
        setImmediate(() => {child.stdout.end();child.stderr.end();child.emit('close',2,null);});
        return child;
      } });
    try {
      const created = await manager.create({ routes: ['DEL-BOM'], offsets: [1,7,15,30,45], concurrency: 1, browserMode });
      const done = await new Promise((resolve,reject) => {
        const timer = setTimeout(() => reject(new Error(`${browserMode} route did not finish`)),2000);
        manager.on('change',(_,snapshot) => {
          if(snapshot.id === created.id && snapshot.status === 'partial') {clearTimeout(timer);resolve(snapshot);}
        });
      });
      assert.equal(launches.length,1);
      const args = launches[0];
      assert.equal(args[args.indexOf('--min-interval-ms')+1],'10000',browserMode);
      assert.equal(args.filter(arg=>arg==='--search').length,5);
      assert.equal(args.includes('--headless'),browserMode==='headless');
      assert.equal(args.includes('--background'),browserMode==='background');
      assert.equal(done.dateSearchIntervalMs,10000);
      assert.equal(manager.pacing.launchGapMs,75000,'The existing route-launch interval remains independent');
      assert.equal(manager.retryGapMs,300000,'Retries still wait five minutes');
    } finally { await fs.rm(root,{recursive:true,force:true}); }
  }
  for (const value of [0,999,NaN,Infinity,30000.5])
    assert.throws(()=>new JobManager({dateSearchIntervalMs:value}),/dateSearchIntervalMs/);
});

test('schedules two independent agents with a launch gap and reports worker failure honestly', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-web-jobs-'));
  const launched = [], children = [];
  let active = 0, peak = 0;
  const fakeSpawn = (command, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    launched.push({ at: Date.now(), args });
    children.push(child);
    peak = Math.max(peak, ++active);
    if (children.length === 2) setTimeout(() => {
      for (const running of children.slice(0, 2)) {
        active--; running.stdout.end(); running.stderr.end(); running.emit('close', 2, null);
      }
    }, 80);
    if (children.length > 2) setTimeout(() => {
      active--; child.stdout.end(); child.stderr.end(); child.emit('close', 2, null);
    }, 20);
    return child;
  };
  const manager = new JobManager({ root, packageRoot: path.resolve('.'), retryGapMs: 0,
    minLaunchGapMs: 30, spawnWorker: fakeSpawn,
    memoryInfo: async () => ({ totalBytes: 16 * 1024 ** 3, availableBytes: 12 * 1024 ** 3 }) });
  try {
    const run = await manager.create({ routes: ['DEL-BOM', 'BLR-HYD', 'MAA-CCU'],
      offsets: [1], concurrency: 2 });
    const finished = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Batch did not finish')), 1000);
      manager.on('change', (id, snapshot) => {
        if (id === run.id && snapshot.status === 'partial') {
          clearTimeout(timeout); resolve(snapshot);
        }
      });
    });
    assert.equal(launched.length, 3);
    assert.equal(peak, 2);
    assert.ok(launched[1].at - launched[0].at >= 30,
      `actual child starts were only ${launched[1].at - launched[0].at}ms apart`);
    assert.equal(launched[0].args[launched[0].args.indexOf('--retries') + 1], '1');
    assert.equal(finished.tasks.every(task => task.status === 'failed'), true);
    assert.equal(finished.tasks.every(task => task.fares.length === 0), true);
    assert.equal(finished.tasks.every(task => task.cause.code === 'WORKER_DID_NOT_SAVE_RUN'), true);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('slow launch-state persistence cannot collapse actual child start spacing', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-slow-pacing-write-'));
  const launched = [], children = [];
  let active = 0, peak = 0;
  const manager = new JobManager({ root, packageRoot: path.resolve('.'), minLaunchGapMs: 70,
    completionGapMs: 0, burstSize: 10, spawnWorker: (_command, args) => {
      launched.push(Date.now());
      const child = new EventEmitter(); child.stdout = new PassThrough();
      child.stderr = new PassThrough(); children.push(child); peak = Math.max(peak, ++active);
      if (children.length === 2) setTimeout(() => {
        for (const running of children.slice(0, 2)) {
          active--; running.stdout.end(); running.stderr.end(); running.emit('close', 2, null);
        }
      }, 120);
      if (children.length > 2) setTimeout(() => {
        active--; child.stdout.end(); child.stderr.end(); child.emit('close', 2, null);
      }, 20);
      return child;
    } });
  const persist = manager.pacing.persist.bind(manager.pacing);
  let firstWrite = true;
  manager.pacing.persist = async () => {
    if (firstWrite) {
      firstWrite = false;
      await new Promise(resolve => setTimeout(resolve, 120));
    }
    return persist();
  };
  try {
    const created = await manager.create({ routes: ['DEL-BOM', 'BLR-HYD', 'MAA-CCU'],
      offsets: [1], concurrency: 2 });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('slow-persistence batch did not finish')), 2000);
      manager.on('change', (_, snapshot) => {
        if (snapshot.id === created.id && snapshot.status === 'partial') {
          clearTimeout(timer); resolve(snapshot);
        }
      });
    });
    assert.equal(launched.length, 3);
    assert.equal(peak, 2);
    assert.ok(launched[1] - launched[0] >= 70,
      `slow prelaunch write reduced actual starts to ${launched[1] - launched[0]}ms apart`);
    const pacingState = JSON.parse(await fs.readFile(path.join(root, '.search-pacing.json'), 'utf8'));
    assert.ok(pacingState.lastLaunchAt >= launched[2]);
    assert.equal(pacingState.burstCount, 3, 'dispatch reanchoring counted a launch twice');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('per-search worker receives the configured retry count and rejects invalid limits', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-search-retries-'));
  const children = [];
  let args;
  const manager = new JobManager({ root, packageRoot: path.resolve('.'), minLaunchGapMs: 0,
    retryGapMs: 0, searchRetries: 0, spawnWorker: (_command, workerArgs) => {
      args = workerArgs;
      const child = new EventEmitter(); child.stdout = new PassThrough();
      child.stderr = new PassThrough(); children.push(child); return child;
    } });
  try {
    const run = await manager.create({ routes: ['DEL-BOM'], offsets: [1], concurrency: 1 });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('worker did not launch')), 500);
      manager.on('change', (_, snapshot) => {
        if (snapshot.id === run.id && snapshot.tasks[0].status === 'running') {
          clearTimeout(timer); resolve();
        }
      });
    });
    assert.equal(args[args.indexOf('--retries') + 1], '0');
    children[0].emit('close', 2, null);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('worker run did not finish')), 500);
      manager.on('change', (_, snapshot) => {
        if (snapshot.id === run.id && snapshot.status === 'partial') {
          clearTimeout(timer); resolve();
        }
      });
    });
  } finally { await fs.rm(root, { recursive: true, force: true }); }
  for (const searchRetries of [-1, 4, 1.5, '0'])
    assert.throws(() => new JobManager({ root: os.tmpdir(), packageRoot: os.tmpdir(), searchRetries }),
      /searchRetries must be an integer between 0 and 3/);
  for (const retryGapMs of [-1, Infinity, NaN, '300000'])
    assert.throws(() => new JobManager({ root: os.tmpdir(), packageRoot: os.tmpdir(), retryGapMs }),
      /retryGapMs must be a finite number greater than or equal to 0/);
});

test('legacy retry without a completion timestamp starts its full retry interval at request time', async () => {
  const manager = new JobManager({ root: os.tmpdir(), packageRoot: os.tmpdir(), retryGapMs: 5000 });
  manager.get = async () => ({ id: 'legacy', status: 'partial', browserMode: 'headless', tasks: [{
    id: '001', origin: 'DEL', destination: 'BOM', travelDate: istDate(5), offset: 5,
    status: 'failed', cause: { code: 'TIMEOUT' }
  }] });
  manager.admitPlan = async plan => plan;
  manager.createPlan = async plan => plan;
  const before = Date.now();
  const plan = await manager.retry('legacy', '001');
  assert.equal(plan.browserMode, 'headless');
  assert.ok(Date.parse(plan.retryNotBefore) >= before + 5000);
});

test('finish preserves only a valid retry-after value from verified saved result data', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-retry-after-finish-'));
  const hash = value => crypto.createHash('sha256').update(value).digest('hex');
  const children = [];
  const manager = new JobManager({ root, packageRoot: path.resolve('.'), minLaunchGapMs: 0,
    retryGapMs: 0, spawnWorker: (_command, args) => {
      const output = args[args.indexOf('--output') + 1];
      const runRoot = path.join(output, 'fixture-run');
      const child = new EventEmitter(); child.stdout = new PassThrough();
      child.stderr = new PassThrough(); children.push(child);
      setImmediate(() => { void (async () => {
        const queryText = args[args.indexOf('--search') + 1];
        const [origin, destination, travelDate] = queryText.split(':');
        const query = { origin, destination, travelDate };
        const resultDir = path.join(runRoot, `01-${origin}-${destination}-${travelDate}`);
        const evidence = 'verified failure evidence';
        await fs.mkdir(resultDir, { recursive: true });
        await fs.writeFile(path.join(resultDir, 'failure.txt'), evidence);
        await fs.writeFile(path.join(resultDir, 'network.json'), '[]\n');
        await fs.writeFile(path.join(resultDir, 'page-errors.json'), '[]\n');
        const cause = { code: 'RATE_LIMITED', detail: 'Retry later', retryAfterSeconds: 42,
          secretField: 'must not be copied' };
        const result = { query, collectedAt: new Date().toISOString(), status: 'failed', cause,
          fares: [], evidence: [{ file: 'failure.txt', sha256: hash(evidence) }],
          attempts: [{ failure: { code: cause.code } }] };
        await fs.writeFile(path.join(resultDir, 'result.json'), JSON.stringify(result));
        await fs.writeFile(path.join(runRoot, 'manifest.json'), JSON.stringify({
          evidenceProtocolVersion: 1, status: 'failed', requestedSearches: [query],
          searches: [{ query, status: 'failed' }]
        }));
        await fs.writeFile(path.join(runRoot, 'events.ndjson'), `${JSON.stringify({
          event: 'search_failure', query, code: cause.code
        })}\n`);
        child.stdout.write(`RUN_DIR=${runRoot}\n`);
        child.emit('close', 2, null);
      })().catch(error => child.emit('error', error)); });
      return child;
    } });
  try {
    const created = await manager.create({ routes: ['DEL-BOM'], offsets: [1], concurrency: 1 });
    const done = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('saved-result worker did not finish')), 1000);
      manager.on('change', (_, snapshot) => {
        if (snapshot.id === created.id && ['partial', 'blocked'].includes(snapshot.status)) {
          clearTimeout(timer); resolve(snapshot);
        }
      });
    });
    assert.equal(done.tasks[0].evidenceVerified, true);
    assert.equal(done.status, 'blocked');
    assert.deepEqual(done.tasks[0].cause, {
      code: 'RATE_LIMITED', detail: 'Retry later', retryAfterSeconds: 42
    });
    const saved = JSON.parse(await fs.readFile(path.join(root, created.id, 'jobs.json'), 'utf8'));
    assert.deepEqual(saved.tasks[0].cause, done.tasks[0].cause);
    assert.equal(children.length, 1);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('single-search retry preserves the saved date and mode without changing original evidence', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-retry-'));
  const sourceId = 'saved-run';
  const sourceRoot = path.join(root, sourceId);
  await fs.mkdir(sourceRoot);
  const source = { id: sourceId, status: 'partial', stopReason: 'REPEATED_SITE_NETWORK_FAILURE',
    browserMode: 'headless', tasks: [{ id: '001', origin: 'BLR', destination: 'CCU',
      travelDate: istDate(20), offset: 45, status: 'failed',
      cause: { code: 'SITE_NETWORK_FAILURE' } }] };
  await fs.writeFile(path.join(sourceRoot, 'jobs.json'), JSON.stringify(source));
  const launched = [];
  const fakeSpawn = (command, args) => {
    launched.push({ command, args });
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    return child;
  };
  const manager = new JobManager({ root, packageRoot: path.resolve('.'), retryGapMs: 0,
    minLaunchGapMs: 0, spawnWorker: fakeSpawn,
    memoryInfo: async () => ({ totalBytes: 16 * 1024 ** 3, availableBytes: 12 * 1024 ** 3 }) });
  try {
    const retried = await manager.retry(sourceId, '001');
    assert.equal(retried.tasks.length, 1);
    assert.equal(retried.tasks[0].travelDate, source.tasks[0].travelDate);
    assert.equal(retried.tasks[0].offset, 45);
    assert.equal(retried.browserMode, 'headless');
    assert.deepEqual(retried.retryOf, { runId: sourceId, taskId: '001' });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(launched[0].args.slice(1, 3),
      ['--search', `BLR:CCU:${source.tasks[0].travelDate}`]);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(sourceRoot, 'jobs.json'))), source);
    await assert.rejects(manager.retry(sourceId, '001'), /already running/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('worker completion and a server restart both preserve the search gap', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-completion-gap-'));
  const launched = [], closed = [];
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    launched.push(Date.now());
    setTimeout(() => { closed.push(Date.now()); child.emit('close', 2, null); }, 60);
    return child;
  };
  const makeManager = () => new JobManager({ root, packageRoot: root,
    minLaunchGapMs: 30, spawnWorker: fakeSpawn });
  async function batch(manager, offsets) {
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Batch did not finish')), 1500);
      manager.on('change', (_, snapshot) => {
        if (snapshot.status === 'partial') { clearTimeout(timer); resolve(snapshot); }
      });
    });
    await manager.create({ routes: ['DEL-BOM', 'BLR-HYD'], offsets: [offsets[0]], concurrency: 1 });
    return done;
  }
  try {
    await batch(makeManager(), [1]);
    assert.ok(launched[1] - closed[0] >= 30, 'completion gap was bypassed');
    await batch(makeManager(), [7]);
    assert.ok(launched[2] - closed[1] >= 30, 'new batch/restart removed the gap');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('burst rest cannot expire while the last browser is still working', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-burst-rest-'));
  const launched = [], closed = [];
  const manager = new JobManager({ root, packageRoot: root,
    minLaunchGapMs: 5, burstSize: 1, burstRestMs: 15,
    spawnWorker: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      launched.push(Date.now());
      setTimeout(() => { closed.push(Date.now()); child.emit('close', 2, null); }, 60);
      return child;
    } });
  try {
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Batch did not finish')), 1500);
      manager.on('change', (_, run) => {
        if (run.status === 'partial') { clearTimeout(timer); resolve(); }
      });
    });
    await manager.create({ routes: ['DEL-BOM', 'BLR-HYD'], offsets: [1], concurrency: 2 });
    await done;
    assert.equal(launched.length, 2);
    assert.ok(launched[1] - closed[0] >= 15, 'a new browser bypassed the burst rest');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('failed headless flight POST retry stays natively headless', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-headless-retry-'));
  const id = 'headless-post-failed';
  await fs.mkdir(path.join(root, id));
  await fs.writeFile(path.join(root, id, 'jobs.json'), JSON.stringify({
    id, status: 'partial', browserMode: 'headless', tasks: [{ id: '001',
      origin: 'DEL', destination: 'BOM', travelDate: istDate(5), offset: 5,
      status: 'failed', cause: { code: 'SITE_NETWORK_FAILURE',
        detail: 'IndiGo flight search request failed: net::ERR_FAILED' } }]
  }));
  const launched = [];
  const manager = new JobManager({ root, packageRoot: path.resolve('.'), minLaunchGapMs: 0, retryGapMs: 0,
    spawnWorker: (command, args) => {
      launched.push(args);
      const child = new EventEmitter(); child.stdout = new PassThrough();
      child.stderr = new PassThrough(); return child;
    } });
  try {
    const retried = await manager.retry(id, '001');
    assert.equal(retried.browserMode, 'headless');
    assert.equal(retried.tasks[0].travelDate, istDate(5));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(launched[0].includes('--headless'), true);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('batch retry of failed headless flight POST stays headless and uses saved dates', async () => {
  const manager = new JobManager({ root: os.tmpdir(), packageRoot: path.resolve('.') });
  const savedDate = istDate(15);
  manager.get = async () => ({ status: 'partial', browserMode: 'headless',
    tasks: [{ id: '001', origin: 'DEL', destination: 'BOM', offset: 5,
      travelDate: savedDate, status: 'failed', cause: { code: 'SITE_NETWORK_FAILURE',
        detail: 'IndiGo flight search request failed: net::ERR_FAILED' } }] });
  manager.admitPlan = async plan => plan;
  manager.createPlan = async plan => plan;
  const plan = await manager.retryFailed('source');
  assert.equal(plan.browserMode, 'headless');
  assert.equal(plan.tasks[0].travelDate, savedDate);
});

test('explicit retry waits only for the remaining five-minute interval after failure', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-retry-delay-'));
  const id = 'retry-delay-source';
  const finishedAt = new Date(Date.now() - 10).toISOString();
  await fs.mkdir(path.join(root, id));
  await fs.writeFile(path.join(root, id, 'jobs.json'), JSON.stringify({
    id, status: 'partial', browserMode: 'headless', tasks: [{ id: '001',
      origin: 'DEL', destination: 'BOM', travelDate: istDate(5), offset: 5,
      status: 'failed', finishedAt, cause: { code: 'TIMEOUT' } }]
  }));
  const launched = [], children = [];
  const manager = new JobManager({ root, packageRoot: path.resolve('.'), minLaunchGapMs: 0,
    retryGapMs: 100, spawnWorker: (command, args) => {
      launched.push(Date.now());
      const child = new EventEmitter(); child.stdout = new PassThrough();
      child.stderr = new PassThrough(); children.push(child); return child;
    } });
  try {
    const retried = await manager.retry(id, '001');
    assert.equal(retried.browserMode, 'headless');
    assert.ok(Date.parse(retried.retryNotBefore) >= Date.parse(finishedAt) + 100);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(launched.length, 0, 'retry launched before the remaining interval elapsed');
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('retry did not launch')), 500);
      manager.on('change', (_, snapshot) => {
        if (snapshot.id === retried.id && snapshot.tasks[0].status === 'running') {
          clearTimeout(timer); resolve();
        }
      });
    });
    assert.equal(launched.length, 1);
    children[0].emit('close', 2, null);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('retry batch did not finish')), 500);
      manager.on('change', (_, snapshot) => {
        if (snapshot.id === retried.id && snapshot.status === 'partial') {
          clearTimeout(timer); resolve();
        }
      });
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('retry refuses an explicit denial and a past travel date', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-retry-denial-'));
  const manager = new JobManager({ root, packageRoot: path.resolve('.') });
  try {
    const sourceRoot = path.join(root, 'denied-run');
    await fs.mkdir(sourceRoot);
    await fs.writeFile(path.join(sourceRoot, 'jobs.json'), JSON.stringify({
      id: 'denied-run', status: 'blocked', stopReason: 'ACCESS_DENIED',
      tasks: [{ id: '001', origin: 'DEL', destination: 'BOM',
        travelDate: istDate(5), offset: 5, status: 'skipped', cause: { code: 'BATCH_STOPPED' } }]
    }));
    await assert.rejects(manager.retry('denied-run', '001'), /denied access/);
    const expiredRoot = path.join(root, 'expired-run');
    await fs.mkdir(expiredRoot);
    await fs.writeFile(path.join(expiredRoot, 'jobs.json'), JSON.stringify({
      id: 'expired-run', status: 'partial', stopReason: null,
      tasks: [{ id: '001', origin: 'DEL', destination: 'BOM',
        travelDate: istDate(-1), offset: 5, status: 'failed', cause: { code: 'TIMEOUT' } }]
    }));
    await assert.rejects(manager.retry('expired-run', '001'), /date has passed/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('deleting a saved run removes its fare evidence and listing', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-run-delete-'));
  const id = 'saved-run';
  const manager = new JobManager({ root, packageRoot: root });
  try {
    await fs.mkdir(path.join(root, id));
    await fs.writeFile(path.join(root, id, 'jobs.json'), JSON.stringify({ id, status: 'complete', tasks: [] }));
    await fs.writeFile(path.join(root, id, 'evidence.html'), 'saved page');
    assert.deepEqual(await manager.deleteRun(id), { id, deleted: true });
    await assert.rejects(fs.access(path.join(root, id)));
    assert.deepEqual(await manager.recent(), []);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
