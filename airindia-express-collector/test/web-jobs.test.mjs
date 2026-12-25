import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { JobManager, istDate, validatePlan } from '../src/web-jobs.mjs';
import { extractCardsFromHtml, parseSearchResponse } from '../src/parse.mjs';

async function writeVerifiedResult(directory, query) {
  await fs.mkdir(directory, { recursive: true });
  const row = `<div class="flight-details-wrapper" id="journey-${query.travelDate}">` +
    '<span class="source-dest-det">DEL</span><span class="source-arr-det">BOM</span>' +
    '<span class="flight-det-number">IX101</span><span class="inner-flight-time">10:00</span>' +
    '<span class="inner-flight-time">12:00</span><span class="current-fare">₹110</span></div>';
  const response = { passengers: { totalCount: 1, types: [{ type: 'ADT', count: 1 }] }, data: {
    currencyCode: 'INR', includeTaxesAndFees: true,
    results: [{ trips: [{ date: query.travelDate, journeysAvailableByMarket: { 'DEL|BOM': [{
      journeyKey: `journey-${query.travelDate}`,
      designator: { origin: 'DEL', destination: 'BOM', departure: `${query.travelDate}T10:00:00`,
        arrival: `${query.travelDate}T12:00:00` },
      segments: [{ identifier: { carrierCode: 'IX', identifier: '101' } }],
      fares: [{ fareAvailabilityKey: 'fare' }]
    }] } }] }],
    faresAvailable: { fare: { totals: { fareTotal: 110 }, fares: [{ productClass: 'LT',
      passengerFares: [{ passengerType: 'ADT', multiplier: 1, fareAmount: 110,
        serviceCharges: [{ type: 0, amount: 100, currencyCode: 'INR' },
          { type: 4, amount: 10, currencyCode: 'INR' }] }] }] } }
  } };
  const collectedAt = '2026-11-01T10:00:02.000Z';
  const submittedAt = '2026-11-01T10:00:00.000Z';
  const responseAt = '2026-11-01T10:00:01.000Z';
  const evidence = {};
  const save = async (key, file, value) => {
    await fs.writeFile(path.join(directory, file), value);
    evidence[key] = { file, sha256: crypto.createHash('sha256').update(value).digest('hex') };
  };
  const responseText = JSON.stringify(response);
  const responseHash = crypto.createHash('sha256').update(responseText).digest('hex');
  await save('formPage', 'form.html', `DEL BOM ${query.travelDate}`);
  await save('airlineResponse', 'response.json', responseText);
  await save('resultPage', 'page.html', row);
  await save('resultScreenshot', 'page.png', Buffer.from('fixture screenshot'));
  await save('responseMetadata', 'metadata.json', JSON.stringify({ host: 'api.airindiaexpress.com',
    path: '/b2c-flightsearch/v4/fsa', method: 'POST', status: 200, contentType: 'application/json',
    bodySha256: responseHash, bodyFile: 'response.json', at: responseAt }));
  await save('row1', 'row.html', row);
  const parsed = parseSearchResponse(response, query, { cards: extractCardsFromHtml(row) });
  const fares = parsed.fares.map(fare => ({ ...fare, collectedAt, evidence: { rowHtml: 'row.html' } }));
  await fs.writeFile(path.join(directory, 'result.json'), JSON.stringify({ status: 'ok', query,
    submittedAt, collectedAt, fares, evidence }));
}

test('the route/date plan deduplicates inputs and caps work and agents', () => {
  const plan = validatePlan({ routes: ['DEL-BOM', 'del-bom', 'DEL-BLR'],
    offsets: [7, 1, 7], concurrency: 1, browserMode: 'headed' },
  new Date('2026-09-27T06:00:00Z'));
  assert.equal(plan.tasks.length, 4);
  assert.equal(validatePlan({ routes: ['DEL-BOM'], offsets: [1] }).browserMode, 'headless');
  assert.equal(validatePlan({ routes: ['DEL-BOM'], offsets: [1], browserMode: 'background' }).browserMode, 'background');
  assert.equal(plan.tasks[0].travelDate, '2026-09-28');
  assert.equal(plan.tasks[1].travelDate, '2026-10-04');
  assert.throws(() => validatePlan({ routes: ['DEL-DEL'], offsets: [1] }), /Invalid route/);
  assert.throws(() => validatePlan({ routes: ['DEL-BOM'], offsets: [1], concurrency: 2 }), /Agents/);
  assert.throws(() => validatePlan({ routes: Array.from({ length: 11 }, (_, i) =>
    `DEL-${String.fromCharCode(65 + i)}AA`), offsets: [1, 7, 15, 30, 45] }), /54/);
});

test('one worker runs searches sequentially with a paced launch interval', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aix-web-jobs-'));
  const starts = [];
  const children = [];
  const spawnWorker = (_command, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit('close', null, 'SIGTERM');
    starts.push({ at: Date.now(), args });
    children.push(child);
    return child;
  };
  const manager = new JobManager({ root, packageRoot: root, minLaunchGapMs: 35, spawnWorker,
    memoryInfo: async () => ({ totalBytes: 16 * 1024 ** 3, availableBytes: 12 * 1024 ** 3 }) });
  try {
    const job = await manager.create({ routes: ['DEL-BOM', 'DEL-BLR'], offsets: [1],
      concurrency: 1 });
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('First search did not launch')), 1000);
      const poll = setInterval(() => {
        if (children.length === 1) { clearTimeout(timeout); clearInterval(poll); resolve(); }
      }, 5);
    });
    assert.equal(starts.length, 1);
    assert.ok(starts[0].args.includes('--headless'));
    assert.ok(!starts[0].args.includes('--headed'));
    if (!process.env.AIX_PROXY_SERVER) assert.match(starts[0].args[starts[0].args.indexOf('--profile') + 1], /headless[/\\]chrome-compatible[/\\]agent-1$/);
    assert.equal((await manager.get(job.id)).tasks.filter(task => task.status === 'running').length, 1);
    children[0].emit('close', 2, null);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Second sequential search did not launch')), 1000);
      const poll = setInterval(() => {
        if (children.length === 2) { clearTimeout(timeout); clearInterval(poll); resolve(); }
      }, 5);
    });
    assert.ok(starts[1].at - starts[0].at >= 25);
    assert.equal((await manager.get(job.id)).tasks.filter(task => task.status === 'running').length, 1);
    const snapshot = await manager.get(job.id);
    assert.deepEqual(snapshot.tasks.map(task => task.worker), [1, 1]);
    children[1].emit('close', 2, null);
    await new Promise(resolve => setTimeout(resolve, 30));
  } finally {
    await manager.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('one route launches one date-sorted child and records each child result directory', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aix-route-batch-'));
  let child;
  let launchArgs;
  const manager = new JobManager({ root, packageRoot: root, minLaunchGapMs: 0,
    spawnWorker: (_command, args) => {
      launchArgs = args;
      child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = signal => child.emit('close', null, signal);
      return child;
    } });
  try {
    const job = await manager.create({ routes: ['DEL-BOM'], offsets: [7, 1], concurrency: 1 });
    assert.equal(job.browserLifecycle, 'per_route');
    assert.equal(job.dateSearchIntervalMs, 10000);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Route batch did not launch')), 1000);
      const poll = setInterval(() => { if (child) { clearTimeout(timeout); clearInterval(poll); resolve(); } }, 5);
    });
    const searches = launchArgs.flatMap((arg, index) => arg === '--search' ? [launchArgs[index + 1]] : []);
    assert.deepEqual(searches, [`DEL:BOM:${istDate(1)}`, `DEL:BOM:${istDate(7)}`]);
    const output = launchArgs[launchArgs.indexOf('--output') + 1];
    const runRoot = path.join(output, 'fixture-run');
    await fs.mkdir(runRoot, { recursive: true });
    const queries = [
      { origin: 'DEL', destination: 'BOM', travelDate: istDate(1) },
      { origin: 'DEL', destination: 'BOM', travelDate: istDate(7) }
    ];
    for (const [index, query] of queries.entries()) {
      const dir = path.join(runRoot, `${String(index + 1).padStart(2, '0')}-DEL-BOM-${query.travelDate}`);
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, 'result.json'), JSON.stringify({ query, status: 'failed', fares: [],
        cause: { code: 'SITE_NETWORK_FAILURE', detail: 'fixture failure' } }));
    }
    child.stdout.write(`RUN_DIR=${runRoot}\n`);
    child.emit('close', 2, null);
    const finished = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Route batch did not finish')), 1000);
      manager.on('change', (_id, snapshot) => {
        if (snapshot.finishedAt) { clearTimeout(timeout); resolve(snapshot); }
      });
    });
    assert.equal(finished.id, job.id);
    assert.deepEqual(finished.tasks.map(task => task.batchIndex), [1, 2]);
    assert.ok(finished.tasks.every(task => task.runRoot === runRoot));
    assert.ok(finished.tasks.every(task => task.cause.code === 'SITE_NETWORK_FAILURE'));
  } finally { await manager.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test('cancellation preserves verified completed dates and leaves the unsubmitted batch tail skipped', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aix-cancel-route-batch-'));
  let child;
  const terminalSnapshots = [];
  const manager = new JobManager({ root, packageRoot: root, minLaunchGapMs: 0,
    spawnWorker: () => {
      child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      let closed = false;
      child.kill = signal => { if (!closed) { closed = true; child.emit('close', null, signal); } };
      return child;
    } });
  manager.on('change', (_id, snapshot) => { if (snapshot.finishedAt) terminalSnapshots.push(snapshot); });
  try {
    const created = await manager.create({ routes: ['DEL-BOM'], offsets: [1, 7, 15, 30, 45], concurrency: 1 });
    const job = manager.jobs.get(created.id);
    const deadline = Date.now() + 1000;
    while (!child && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(child, 'one route child launched');
    const runRoot = path.join(root, created.id, 'agent-1', 'fixture-run');
    child.stdout.write(`RUN_DIR=${runRoot}\n`);
    const started = job.tasks.slice(0, 3);
    for (const task of started) manager.consumeLine(job, job.tasks, JSON.stringify({
      at: new Date().toISOString(), event: 'search_start', attempt: 1,
      query: { origin: task.origin, destination: task.destination, travelDate: task.travelDate }
    }));
    await Promise.all(started.map(task => task.eventChain));
    for (const task of job.tasks.slice(0, 2))
      await writeVerifiedResult(path.join(runRoot,
        `${String(task.batchIndex).padStart(2, '0')}-${task.origin}-${task.destination}-${task.travelDate}`), task);
    for (const task of job.tasks.slice(3)) {
      const dir = path.join(runRoot,
        `${String(task.batchIndex).padStart(2, '0')}-${task.origin}-${task.destination}-${task.travelDate}`);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'result.json'), JSON.stringify({ query: {
        origin: task.origin, destination: task.destination, travelDate: task.travelDate },
        status: 'skipped', stage: null, attempt: null, fares: [],
        cause: { code: 'BATCH_STOPPED', detail: 'Not submitted after USER_CANCELLED' } }));
    }
    await manager.cancel(created.id);
    const doneBy = Date.now() + 3000;
    while (Date.now() < doneBy && manager.jobs.get(created.id).status === 'stopping')
      await new Promise(resolve => setTimeout(resolve, 5));
    await Promise.all([...manager.pendingFinishes]);
    const finished = await manager.get(created.id);
    assert.equal(finished.status, 'cancelled');
    assert.equal(terminalSnapshots.length, 1);
    assert.ok(terminalSnapshots.every(snapshot => snapshot.tasks.slice(0, 2).every(task =>
      task.status === 'ok' && task.evidenceVerified && task.fareCount === 1),
    'no terminal snapshot interrupts either saved, valid date'));
    for (const task of finished.tasks.slice(0, 2)) {
      assert.equal(task.status, 'ok');
      assert.equal(task.evidenceVerified, true);
      assert.equal(task.observedFareCount, 1);
      assert.equal(task.cause, null);
    }
    assert.equal(finished.tasks[2].status, 'interrupted');
    for (const task of finished.tasks.slice(3)) {
      assert.equal(task.status, 'skipped');
      assert.equal(task.attempt, 0);
      assert.equal(task.stage, null);
      assert.equal(task.runRoot, null);
      assert.equal(task.cause.detail, 'Not submitted after USER_CANCELLED');
    }
  } finally { await manager.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test('a stopped server records interrupted work on disk', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aix-recovery-'));
  const id = 'saved-batch';
  try {
    await fs.mkdir(path.join(root, id));
    await fs.writeFile(path.join(root, id, 'jobs.json'), JSON.stringify({ id,
      status: 'running', startedAt: '2026-09-27T10:00:00Z', tasks: [
        { id: '001', status: 'running', stage: 'markets_ready', events: [], fares: [] } ] }));
    const manager = new JobManager({ root, packageRoot: root });
    const recovered = await manager.get(id);
    assert.equal(recovered.status, 'interrupted');
    assert.equal(recovered.tasks[0].cause.code, 'SERVER_INTERRUPTED');
    const stored = JSON.parse(await fs.readFile(path.join(root, id, 'jobs.json'), 'utf8'));
    assert.equal(stored.status, 'interrupted');
    assert.ok(stored.finishedAt);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

for (const denial of ['CAPTCHA', 'RATE_LIMITED', 'VERIFICATION_SERVICE_UNAVAILABLE']) test(`${denial} stops queued searches before another airline request starts`, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aix-denial-'));
  let child;
  const manager = new JobManager({ root, packageRoot: root, minLaunchGapMs: 1000,
    memoryInfo: async () => ({ totalBytes: 16 * 1024 ** 3, availableBytes: 12 * 1024 ** 3 }),
    spawnWorker: () => {
      child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => child.emit('close', null, 'SIGTERM');
      return child;
    } });
  try {
    const created = await manager.create({ routes: ['DEL-BOM', 'DEL-BLR'],
      offsets: [1], concurrency: 1, browserMode: 'headless' });
    while (!child) await new Promise(resolve => setTimeout(resolve, 5));
    const job = manager.jobs.get(created.id);
    await manager.event(job, job.tasks[0], { event: 'failure',
      cause: { code: denial, detail: 'Airline requested stop' } });
    assert.equal(job.stopReason, denial);
    assert.equal(job.tasks[1].status, 'skipped');
    assert.equal(job.tasks[1].worker, null);
    child.emit('close', 2, null);
    await new Promise(resolve => setTimeout(resolve, 20));
  } finally { await manager.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test('batch retry selects only eligible failed dates and deletion removes run evidence', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aix-run-actions-'));
  const id = 'saved-run';
  const manager = new JobManager({ root, packageRoot: root });
  try {
    await fs.mkdir(path.join(root, id));
    const saved = { id, status: 'partial', browserMode: 'headless', concurrency: 1,
      tasks: [
        { id: '001', origin: 'DEL', destination: 'BOM', travelDate: istDate(5), offset: 5, status: 'failed', cause: { code: 'TIMEOUT' } },
        { id: '002', origin: 'DEL', destination: 'BLR', travelDate: istDate(15), offset: 15, status: 'skipped', cause: { code: 'BATCH_STOPPED' } },
        { id: '003', origin: 'BOM', destination: 'MAA', travelDate: istDate(5), offset: 5, status: 'blocked', cause: { code: 'CAPTCHA' } }
      ] };
    await fs.writeFile(path.join(root, id, 'jobs.json'), JSON.stringify(saved));
    await fs.writeFile(path.join(root, id, 'evidence.html'), 'saved page');
    manager.createPlan = async (plan, retryOf) => ({ plan, retryOf });
    const retry = await manager.retryFailed(id);
    assert.deepEqual(retry.retryOf, { runId: id, taskIds: ['001', '002'] });
    assert.deepEqual(retry.plan.tasks.map(task => task.travelDate), [istDate(5), istDate(15)]);
    assert.equal(retry.plan.browserMode, 'headless');
    assert.deepEqual(await manager.deleteRun(id), { id, deleted: true });
    await assert.rejects(fs.access(path.join(root, id)));
    assert.equal(await manager.get(id), null);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('a hung worker terminates with its last stage and never publishes fares', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aix-timeout-'));
  let killed;
  const manager = new JobManager({ root, packageRoot: root, workerTimeoutMs: 30,
    spawnWorker: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = signal => { killed = signal; child.emit('close', null, signal); };
      return child;
    } });
  try {
    const run = await manager.create({ routes: ['DEL-BOM'], offsets: [7], concurrency: 1 });
    const finished = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Worker deadline did not finish the run')), 1000);
      manager.on('change', (_id, snapshot) => {
        if (snapshot.finishedAt) { clearTimeout(timeout); resolve(snapshot); }
      });
    });
    assert.equal(killed, 'SIGTERM');
    assert.equal(finished.id, run.id);
    assert.equal(finished.tasks[0].status, 'failed');
    assert.equal(finished.tasks[0].cause.code, 'WORKER_TIMEOUT');
    assert.equal(finished.tasks[0].fareCount, 0);
    assert.equal(finished.tasks[0].evidenceVerified, false);
  } finally { await manager.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test('a mid-batch denial lets the shared route worker finish writing its result and skipped tail', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aix-batch-denial-'));
  let child;
  let killCount = 0;
  const manager = new JobManager({ root, packageRoot: root, minLaunchGapMs: 0,
    spawnWorker: () => {
      child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { killCount++; child.emit('close', null, 'SIGTERM'); };
      return child;
    } });
  try {
    const created = await manager.create({ routes: ['DEL-BOM'], offsets: [1, 7, 15], concurrency: 1 });
    const job = manager.jobs.get(created.id);
    while (!child) await new Promise(resolve => setTimeout(resolve, 5));
    const runRoot = path.join(root, created.id, 'agent-1', 'fixture-denial');
    child.stdout.write(`RUN_DIR=${runRoot}\n`);
    await writeVerifiedResult(path.join(runRoot, `01-DEL-BOM-${job.tasks[0].travelDate}`), job.tasks[0]);
    for (const [index, task] of job.tasks.slice(0, 2).entries()) {
      manager.consumeLine(job, job.tasks, JSON.stringify({
        at: new Date().toISOString(), event: 'search_start', attempt: 1, batchIndex: index + 1,
        query: { origin: task.origin, destination: task.destination, travelDate: task.travelDate },
      }));
    }
    await job.tasks[0].eventChain;
    await job.tasks[1].eventChain;

    // Simulate collect.mjs emitting failure before finishing savePage + writeJson('result.json').
    manager.consumeLine(job, job.tasks, JSON.stringify({
      at: new Date().toISOString(), event: 'failure', attempt: 1, stage: 'results_ready',
      query: { origin: job.tasks[1].origin, destination: job.tasks[1].destination, travelDate: job.tasks[1].travelDate },
      cause: { code: 'RATE_LIMITED', detail: 'Air India Express showed an access pause' },
    }));
    await job.tasks[1].eventChain;
    assert.equal(killCount, 0, 'must not kill the shared route child before result.json is written');

    const deniedDir = path.join(runRoot, `02-DEL-BOM-${job.tasks[1].travelDate}`);
    await fs.mkdir(deniedDir, { recursive: true });
    await fs.writeFile(path.join(deniedDir, 'result.json'), JSON.stringify({
      status: 'blocked', stage: 'results_ready',
      query: { origin: job.tasks[1].origin, destination: job.tasks[1].destination, travelDate: job.tasks[1].travelDate },
      cause: { code: 'RATE_LIMITED', detail: 'Air India Express showed an access pause' }, fares: [],
    }));
    const skippedDir = path.join(runRoot, `03-DEL-BOM-${job.tasks[2].travelDate}`);
    await fs.mkdir(skippedDir, { recursive: true });
    await fs.writeFile(path.join(skippedDir, 'result.json'), JSON.stringify({
      status: 'skipped', stage: null, attempt: null,
      query: { origin: job.tasks[2].origin, destination: job.tasks[2].destination, travelDate: job.tasks[2].travelDate },
      fares: [], cause: { code: 'BATCH_STOPPED', detail: 'Not submitted after RATE_LIMITED' },
    }));
    child.emit('close', 2, null);
    await Promise.all([...manager.pendingFinishes]);
    const finished = await manager.get(created.id);
    assert.equal(finished.status, 'blocked');
    assert.equal(finished.tasks[0].status, 'ok');
    assert.equal(finished.tasks[1].status, 'blocked');
    assert.equal(finished.tasks[1].cause.code, 'RATE_LIMITED');
    assert.equal(finished.tasks[2].status, 'skipped');
    assert.equal(finished.tasks[2].cause.detail, 'Not submitted after RATE_LIMITED');
  } finally { await manager.close(); await fs.rm(root, { recursive: true, force: true }); }
});
