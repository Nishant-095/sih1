import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { JobManager, istDate, validatePlan } from '../src/web-jobs.mjs';
import { writeEmptyFixture, query as emptyQuery } from '../test-support/empty-fixture.mjs';

async function writeVerifiedFlightResult(directory, query) {
  await fs.mkdir(directory, { recursive: true });
  const date = new Date(`${query.travelDate}T12:00:00Z`);
  const dateLabel = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: '2-digit',
    month: 'short', year: 'numeric', timeZone: 'UTC' }).format(date);
  const row = `<div><span>${query.origin}</span><span>${query.destination}</span>` +
    '<h2>10:00</h2><h2>12:00</h2>QP1234 Starting ₹1,100</div>';
  const response = { data: { currencyCode: 'INR', results: [{ trips: [{ date: query.travelDate,
    journeysAvailableByMarket: [{ key: `${query.origin}|${query.destination}`, value: [{
      journeyKey: `journey-${query.travelDate}`,
      designator: { origin: query.origin, destination: query.destination,
        departure: `${query.travelDate}T10:00:00`, arrival: `${query.travelDate}T12:00:00` },
      segments: [{ identifier: { carrierCode: 'QP', identifier: '1234' } }],
      fares: [{ fareAvailabilityKey: 'fare-1' }]
    }] }] }] }],
    faresAvailable: [{ key: 'fare-1', value: { totals: { fareTotal: 1150 }, fares: [{ passengerFares: [{
      passengerType: 'ADT', multiplier: 1, serviceCharges: [
        { type: 'FarePrice', code: null, amount: 1000, currencyCode: 'INR' },
        { type: 'Tax', code: null, amount: 100, currencyCode: 'INR' },
        { type: 'TravelFee', code: 'WFE', amount: 50, currencyCode: 'INR' }
      ] }] }] } }]
  } };
  const responseText = JSON.stringify(response);
  const submittedRequest = JSON.stringify({ criteria: [{ stations: {
    originStationCodes: [query.origin], destinationStationCodes: [query.destination] },
    dates: { beginDate: `${query.travelDate}T00:00:00` }, filters: { compressionType: 1 } }],
    passengers: { types: [{ type: 'ADT', count: 1 }], residentCountry: 'IN' },
    codes: { currencyCode: 'INR', promotionCode: '' } });
  const form = `<html><body><input type="radio" name="booking-trip-type" value="ONE_WAY" checked>` +
    `<input name="From" value="Origin (${query.origin})"><input name="To" value="Destination (${query.destination})">` +
    `<input name="DepartureDate" value="${dateLabel}"></body></html>`;
  const page = `<main aria-label="flight card">${row}</main>`;
  const png = Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=', 'base64'), Buffer.alloc(1024)]);
  const hash = value => crypto.createHash('sha256').update(value).digest('hex');
  const files = { response: responseText, request: submittedRequest, form, page, row };
  for (const [name, value] of Object.entries(files)) await fs.writeFile(path.join(directory,
    { response: 'response.json', request: 'request.json', form: 'form.html', page: 'results.html', row: 'row.html' }[name]), value);
  await fs.writeFile(path.join(directory, 'results.png'), png);
  const collectedAt = '2026-11-01T10:00:02.000Z';
  const evidence = { resultPage: 'results.html', resultPageSha256: hash(page),
    resultScreenshot: 'results.png', resultScreenshotSha256: hash(png),
    rowHtml: 'row.html', rowHtmlSha256: hash(row), airlineResponse: 'response.json',
    airlineResponseSha256: hash(responseText), submittedRequest: 'request.json',
    submittedRequestSha256: hash(submittedRequest), formPage: 'form.html', formPageSha256: hash(form) };
  const fare = { ...query, collectedAt, flight: 'QP1234', flights: ['QP1234'], departureTime: '10:00',
    arrivalTime: '12:00', airlineDepartureTime: '10:00', airlineArrivalTime: '12:00',
    scheduleDifference: null, journeyKey: `journey-${query.travelDate}`, fareAvailabilityKey: 'fare-1',
    price: { currency: 'INR', base: 1000, includedTaxesAndFees: 100, additionalWfe: 50,
      displayedTotal: 1100, fullTotal: 1150, charges: response.data.faresAvailable[0].value.fares[0]
        .passengerFares[0].serviceCharges }, rowIndex: 0, evidence: { ...evidence } };
  await fs.writeFile(path.join(directory, 'result.json'), JSON.stringify({ status: 'ok', query,
    collectedAt, expectedJourneys: 1, pageRows: 1, nearbyRows: 0, fares: [fare], issues: [] }));
}

test('the route/date plan deduplicates inputs and caps work and agents', () => {
  const plan = validatePlan({ routes: ['DEL-BOM', 'del-bom', 'DEL-BLR'],
    offsets: [15, 1, 15], concurrency: 2, browserMode: 'headed' },
  new Date('2026-09-27T06:00:00Z'));
  assert.equal(plan.tasks.length, 4);
  assert.equal(validatePlan({routes:['DEL-BOM'],offsets:[1]}).browserMode,'headless');
  assert.equal(validatePlan({routes:['DEL-BOM'],offsets:[1],browserMode:'background'}).browserMode,'background');
  assert.equal(plan.tasks[0].travelDate, '2026-09-28');
  assert.equal(plan.tasks[1].travelDate, '2026-10-12');
  assert.throws(() => validatePlan({ routes: ['DEL-DEL'], offsets: [1] }), /Invalid route/);
  assert.throws(() => validatePlan({ routes: ['DEL-BOM'], offsets: [1], concurrency: 4 }), /Agents/);
  assert.throws(() => validatePlan({ routes: Array.from({ length: 11 }, (_, i) =>
    `DEL-${String.fromCharCode(65 + i)}AA`), offsets: [1, 7, 15, 30, 45] }), /54/);
});

test('parallel workers have separate profiles and spaced launches', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'akasa-web-jobs-'));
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
      concurrency: 2, browserMode: 'headless' });
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Two workers did not launch')), 1000);
      const poll = setInterval(() => {
        if (children.length === 2) { clearTimeout(timeout); clearInterval(poll); resolve(); }
      }, 5);
    });
    assert.ok(starts[1].at - starts[0].at >= 25);
    assert.notEqual(starts[0].args.at(starts[0].args.indexOf('--profile') + 1),
      starts[1].args.at(starts[1].args.indexOf('--profile') + 1));
    const snapshot = await manager.get(job.id);
    assert.deepEqual(snapshot.tasks.map(task => task.worker), [1, 2]);
    children.forEach(child => child.emit('close', 2, null));
    await new Promise(resolve => setTimeout(resolve, 30));
  } finally {
    await manager.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('route batching launches one child with all same-route dates in ascending order', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'akasa-route-batch-jobs-'));
  let child;
  let launched;
  const spawnWorker = (_command, args) => {
    child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => child.emit('close', null, 'SIGTERM');
    launched = args;
    return child;
  };
  const manager = new JobManager({ root, packageRoot: root, minLaunchGapMs: 10,
    dateSearchIntervalMs: 30000, spawnWorker });
  try {
    const job = await manager.create({ routes: ['DEL-BOM'], offsets: [45, 1, 30, 7, 15],
      concurrency: 1, browserMode: 'headless' });
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Route child did not launch')), 1000);
      const poll = setInterval(() => {
        if (!child) return;
        clearTimeout(deadline); clearInterval(poll); resolve();
      }, 5);
    });
    const searches = [];
    for (let index = 0; index < launched.length; index++)
      if (launched[index] === '--search') searches.push(launched[index + 1]);
    assert.deepEqual(searches, job.tasks.map(task =>
      `${task.origin}:${task.destination}:${task.travelDate}`).sort((a, b) => a.localeCompare(b)));
    assert.equal(launched[launched.indexOf('--date-search-interval-ms') + 1], '30000');
    const active = await manager.get(job.id);
    assert.deepEqual(active.tasks.map(task => task.routeBatchIndex), [1, 2, 3, 4, 5]);
    assert.equal(new Set(active.tasks.map(task => task.worker)).size, 1);
    await manager.cancel(job.id);
    const finishedBy = Date.now() + 1000;
    while (Date.now() < finishedBy && manager.jobs.get(job.id)?.status === 'stopping')
      await new Promise(resolve => setTimeout(resolve, 5));
    await manager.jobs.get(job.id)?.writeChain;
  } finally {
    await manager.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('cancellation keeps verified completed dates and leaves the untouched route tail unsubmitted', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'akasa-cancel-route-batch-'));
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
    for (const task of started) manager.consumeLine(job, job.tasks[0], JSON.stringify({
      at: new Date().toISOString(), event: 'search_start', attempt: 1,
      query: { origin: task.origin, destination: task.destination, travelDate: task.travelDate }
    }), job.tasks);
    await Promise.all(started.map(task => task.eventChain));
    for (const task of job.tasks.slice(0, 2))
      await writeVerifiedFlightResult(path.join(runRoot,
        `${String(task.routeBatchIndex).padStart(2, '0')}-${task.origin}-${task.destination}-${task.travelDate}`), task);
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
      assert.equal(task.evidenceVerified, true, JSON.stringify(task.evidenceErrors));
      assert.equal(task.fareCount, 1);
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

test('a route denial leaves the same-session tail unsubmitted and skips other routes cleanly', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'akasa-route-denial-'));
  let child;
  const spawnWorker = () => {
    child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => child.emit('close', null, 'SIGTERM'); return child;
  };
  const manager = new JobManager({ root, packageRoot: root, minLaunchGapMs: 10, spawnWorker });
  try {
    const job = await manager.create({ routes: ['DEL-BOM', 'BOM-MAA'], offsets: [1, 7, 15],
      concurrency: 1, browserMode: 'headless' });
    const deadline = Date.now() + 1000;
    while (!child && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(child, 'first route session launched');
    const denied = job.tasks[0];
    manager.consumeLine(manager.jobs.get(job.id), manager.jobs.get(job.id).tasks[0], JSON.stringify({
      at: new Date().toISOString(), event: 'failure', query: { origin: denied.origin,
        destination: denied.destination, travelDate: denied.travelDate }, attempt: 1,
      cause: { code: 'ACCESS_DENIED', detail: 'test denial' }
    }));
    const stoppingBy = Date.now() + 1000;
    while (manager.jobs.get(job.id).status !== 'stopping' && Date.now() < stoppingBy)
      await new Promise(resolve => setTimeout(resolve, 5));
    const snapshot = await manager.get(job.id);
    const firstRoute = snapshot.tasks.filter(task => task.origin === 'DEL');
    const nextRoute = snapshot.tasks.filter(task => task.origin === 'BOM');
    assert.ok(firstRoute.every(task => task.status === 'running'));
    assert.ok(nextRoute.every(task => task.status === 'skipped' && task.stage == null &&
      task.attempt === 0 && task.runRoot == null &&
      task.cause.detail === 'Not submitted after ACCESS_DENIED'));
    child.emit('close', 2, null);
    const doneBy = Date.now() + 1000;
    while (manager.jobs.get(job.id).status === 'stopping' && Date.now() < doneBy)
      await new Promise(resolve => setTimeout(resolve, 5));
    await manager.jobs.get(job.id).writeChain;
  } finally {
    await manager.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a stopped server records interrupted work on disk', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'akasa-recovery-'));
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

test('dashboard finish rejects a successful result for a different task query', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'akasa-result-query-'));
  const runRoot = path.join(root, 'worker-run');
  const task = { id: '001', origin: 'DEL', destination: 'BOM', travelDate: istDate(7),
    status: 'running', stage: 'results_rendered', worker: 1, fares: [], events: [],
    runRoot, finishedAt: null, evidenceVerified: false, evidenceErrors: [] };
  const job = { id: 'query-binding', root: path.join(root, 'saved-job'), status: 'partial',
    tasks: [task], routes: [{ origin: 'DEL', destination: 'BOM' }], offsets: [7],
    concurrency: 1, browserMode: 'headless', startedAt: new Date().toISOString() };
  const resultDir = path.join(runRoot, `01-${task.origin}-${task.destination}-${task.travelDate}`);
  const manager = new JobManager({ root, packageRoot: root });
  try {
    await fs.mkdir(resultDir, { recursive: true });
    await fs.mkdir(job.root, { recursive: true });
    await fs.writeFile(path.join(resultDir, 'result.json'), JSON.stringify({
      status: 'ok', query: { origin: 'DEL', destination: 'BLR', travelDate: task.travelDate },
      expectedJourneys: 1, fares: [{ flight: 'QP1234' }]
    }));

    await manager.finish(job, task, 0, null, null);

    assert.equal(task.status, 'failed');
    assert.equal(task.evidenceVerified, false);
    assert.deepEqual(task.fares, []);
    assert.equal(task.cause.code, 'EVIDENCE_UNVERIFIED');
    assert.match(task.cause.detail, /query does not match/);
  } finally {
    await manager.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('verified empty worker results complete the job without fares or retry and expose their saved evidence', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'akasa-empty-job-'));
  const runRoot = path.join(root, 'worker-run');
  const task = { id:'001', ...emptyQuery, status:'running', stage:'results_rendered', worker:1,
    fares:[],events:[],runRoot,finishedAt:null,evidenceVerified:false,evidenceErrors:[] };
  const job = {id:'empty-job',root:path.join(root,'saved-job'),status:'running',tasks:[task],
    routes:[{origin:emptyQuery.origin,destination:emptyQuery.destination}],offsets:[30],concurrency:1,
    browserMode:'headless',startedAt:new Date().toISOString()};
  const manager = new JobManager({root,packageRoot:root});
  try {
    await fs.mkdir(job.root,{recursive:true});
    await writeEmptyFixture(path.join(runRoot,'01-BOM-MAA-2026-12-24'));
    await manager.finish(job,task,0,null,null);
    assert.equal(task.status,'empty'); assert.equal(task.evidenceVerified,true);
    assert.equal(task.cause,null); assert.deepEqual(task.fares,[]);
    assert.equal(job.status,'complete');
    assert.equal(manager.snapshot(job).tasks[0].emptyEvidence.resultPage,'results.html');
    await assert.rejects(manager.retry(job.id,task.id));
  } finally {await manager.close();await fs.rm(root,{recursive:true,force:true});}
});

test('an unverified empty worker result is failed instead of completing the job', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'akasa-empty-job-bad-'));
  const runRoot=path.join(root,'worker-run');
  const task={id:'001',...emptyQuery,status:'running',worker:1,fares:[],events:[],runRoot,finishedAt:null};
  const job={id:'bad-empty',root:path.join(root,'saved-job'),status:'partial',tasks:[task],routes:[],offsets:[],concurrency:1};
  const manager=new JobManager({root,packageRoot:root});
  try {
    await fs.mkdir(job.root,{recursive:true});
    await writeEmptyFixture(path.join(runRoot,'01-BOM-MAA-2026-12-24'),{resultPage:'<main>No flights available</main>'});
    await manager.finish(job,task,0,null,null);
    assert.equal(task.status,'failed'); assert.equal(task.evidenceVerified,false);
    assert.equal(task.cause.code,'EVIDENCE_UNVERIFIED'); assert.deepEqual(task.fares,[]);
  } finally {await manager.close();await fs.rm(root,{recursive:true,force:true});}
});

test('CAPTCHA stops queued searches before another airline request starts', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'akasa-denial-'));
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
      cause: { code: 'CAPTCHA', detail: 'Challenge shown' } });
    assert.equal(job.stopReason, 'CAPTCHA');
    assert.equal(job.tasks[1].status, 'skipped');
    assert.equal(job.tasks[1].worker, null);
    child.emit('close', 2, null);
    await new Promise(resolve => setTimeout(resolve, 20));
  } finally { await manager.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test('batch retry selects only eligible failed dates and deletion removes run evidence', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'akasa-run-actions-'));
  const id = 'saved-run';
  const manager = new JobManager({ root, packageRoot: root });
  try {
    await fs.mkdir(path.join(root, id));
    const saved = { id, status: 'partial', browserMode: 'headless', concurrency: 2,
      tasks: [
        { id: '001', origin: 'DEL', destination: 'BOM', travelDate: istDate(7), offset: 7, status: 'failed', cause: { code: 'TIMEOUT' } },
        { id: '002', origin: 'DEL', destination: 'BLR', travelDate: istDate(15), offset: 15, status: 'skipped', cause: { code: 'BATCH_STOPPED' } },
        { id: '003', origin: 'BOM', destination: 'MAA', travelDate: istDate(7), offset: 7, status: 'blocked', cause: { code: 'CAPTCHA' } }
      ] };
    await fs.writeFile(path.join(root, id, 'jobs.json'), JSON.stringify(saved));
    await fs.writeFile(path.join(root, id, 'evidence.html'), 'saved page');
    manager.createPlan = async (plan, retryOf) => ({ plan, retryOf });
    const retry = await manager.retryFailed(id);
    assert.deepEqual(retry.retryOf, { runId: id, taskIds: ['001', '002'] });
    assert.deepEqual(retry.plan.tasks.map(task => task.travelDate), [istDate(7), istDate(15)]);
    assert.equal(retry.plan.browserMode, 'headless');
    assert.deepEqual(await manager.deleteRun(id), { id, deleted: true });
    await assert.rejects(fs.access(path.join(root, id)));
    assert.equal(await manager.get(id), null);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('explicit denied-run recovery resumes only unfinished future tasks and preserves the source', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'akasa-denied-recovery-'));
  const id = 'historical-denied-run';
  const manager = new JobManager({ root, packageRoot: root });
  const tasks = Array.from({ length: 54 }, (_, index) => ({
    id: String(index + 1).padStart(3, '0'), origin: 'DEL', destination: index % 2 ? 'BLR' : 'BOM',
    travelDate: istDate([1, 7, 15, 30, 45][index % 5]), offset: [1, 7, 15, 30, 45][index % 5],
    status: index < 25 ? 'ok' : index === 25 ? 'blocked' : 'skipped',
    cause: index === 25 ? { code: 'SESSION_EXPIRED' } : index > 25 ? { code: 'BATCH_STOPPED' } : null,
    fares: index < 25 ? [{ flight: `QP${index}` }] : []
  }));
  const source = { id, status: 'partial', stopReason: 'SESSION_EXPIRED', browserMode: 'headless',
    concurrency: 2, routes: [{ origin: 'DEL', destination: 'BOM' }], offsets: [1, 7, 15, 30, 45], tasks };
  try {
    await fs.mkdir(path.join(root, id));
    const sourceBytes = JSON.stringify(source);
    await fs.writeFile(path.join(root, id, 'jobs.json'), sourceBytes);
    manager.createPlan = async (plan, retryOf) => ({ plan, retryOf });
    await assert.rejects(manager.recoverDeniedRun(id, false), /Confirm that Akasa access has been restored/);
    const recovered = await manager.recoverDeniedRun(id, true);
    assert.equal(recovered.plan.tasks.length, 29);
    assert.deepEqual(recovered.retryOf, { runId: id, taskIds: tasks.slice(25).map(task => task.id), recovery: true });
    assert.deepEqual(recovered.plan.tasks.map(task => task.travelDate), tasks.slice(25).map(task => task.travelDate));
    assert.equal(recovered.plan.browserMode, 'headless');
    assert.equal(await fs.readFile(path.join(root, id, 'jobs.json'), 'utf8'), sourceBytes);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('denied-run recovery requires a recorded denial and stops including passed travel dates', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'akasa-denied-recovery-guard-'));
  const manager = new JobManager({ root, packageRoot: root });
  try {
    const id = 'no-denial';
    await fs.mkdir(path.join(root, id));
    await fs.writeFile(path.join(root, id, 'jobs.json'), JSON.stringify({ id, status: 'partial', tasks: [
      { id: '001', status: 'skipped', origin: 'DEL', destination: 'BOM', travelDate: istDate(1), offset: 1 }
    ] }));
    await assert.rejects(manager.recoverDeniedRun(id, true), /no recorded access denial/);
    const expiredId = 'past-only';
    await fs.mkdir(path.join(root, expiredId));
    await fs.writeFile(path.join(root, expiredId, 'jobs.json'), JSON.stringify({ id: expiredId, status: 'partial',
      stopReason: 'SESSION_EXPIRED', tasks: [
        { id: '001', status: 'blocked', cause: { code: 'SESSION_EXPIRED' }, origin: 'DEL', destination: 'BOM', travelDate: istDate(0), offset: 1 }
      ] }));
    await assert.rejects(manager.recoverDeniedRun(expiredId, true), /no unfinished future searches/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
