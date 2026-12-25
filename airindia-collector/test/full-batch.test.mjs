import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { JobManager, istDate, validatePlan } from '../src/web-jobs.mjs';

const waitUntil = async predicate => {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for the 50-search batch');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

test('a full 50-search batch schedules each route/date once and persists every outcome', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'airindia-full-batch-'));
  const routes = ['DEL-BOM', 'DEL-BLR', 'DEL-MAA', 'DEL-CCU', 'DEL-HYD',
    'DEL-AMD', 'DEL-COK', 'DEL-GOI', 'DEL-PNQ', 'DEL-JAI'];
  const offsets = [1, 7, 15, 30, 45];
  const launches = [];
  const finished = [];
  const manager = new JobManager({ root, packageRoot: root, minLaunchGapMs: 0,
    routeBatches: false,
    verifySavedSearch: async () => ({ ok: true, errors: [] }),
    spawnWorker: (_command, args) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      const output = args[args.indexOf('--output') + 1];
      const [origin, destination, travelDate] = args[args.indexOf('--search') + 1].split(':');
      const identity = `${origin}:${destination}:${travelDate}`;
      const index = launches.push(identity);
      child.kill = () => child.emit('close', null, 'SIGTERM');

      void (async () => {
        const run = path.join(output, 'fake-run');
        const directory = path.join(run, `01-${origin}-${destination}-${travelDate}`);
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, 'result.json'), JSON.stringify({
          status: 'ok', collectedAt: '2026-10-28T00:00:00.000Z',
          fares: [{ flightNumber: `AI${index}`, total: 5000 + index }],
          expectedJourneys: 1,
          evidence: { resultScreenshot: 'result.png', resultPage: 'result.html', airlineResponse: 'response.json' }
        }));
        child.stdout.write(`RUN_DIR=${run}\n`);
        setImmediate(() => {
          finished.push(identity);
          child.emit('close', 0, null);
        });
      })().catch(error => child.emit('error', error));
      return child;
    } });

  try {
    const options = { routes, offsets, concurrency: 3, browserMode: 'headless' };
    const plan = validatePlan(options);
    assert.equal(plan.tasks.length, 50);
    const expected = plan.tasks.map(task => `${task.origin}:${task.destination}:${task.travelDate}`);
    assert.equal(new Set(expected).size, 50, 'the plan itself must contain 50 distinct route/date pairs');
    const job = await manager.createPlan(plan);

    await waitUntil(() => ['complete', 'partial', 'blocked', 'cancelled'].includes(manager.jobs.get(job.id)?.status));

    assert.equal(launches.length, 50, 'completion must wait until every planned search has launched');
    assert.equal(finished.length, 50, 'completion must wait until every fake worker has finished');
    assert.equal(new Set(launches).size, 50, 'no route/date pair may be launched twice');
    assert.deepEqual([...launches].sort(), [...expected].sort(), 'every planned route/date pair must launch');

    const final = await manager.get(job.id);
    assert.equal(final.status, 'complete');
    assert.equal(final.tasks.length, 50);
    assert.equal(new Set(final.tasks.map(task => task.id)).size, 50, 'task identities must be unique');
    assert.deepEqual(final.tasks.map(task => `${task.origin}:${task.destination}:${task.travelDate}`).sort(),
      [...expected].sort());
    assert.deepEqual(new Set(final.tasks.map(task => task.worker)), new Set([1, 2, 3]),
      'the requested three worker slots must take part in scheduling');
    assert.ok(final.tasks.every(task => task.status === 'ok' && task.evidenceVerified && task.fareCount === 1),
      'each completed task must contain a verified saved fare');

    await manager.jobs.get(job.id).writeChain;
    const persisted = JSON.parse(await fs.readFile(path.join(root, job.id, 'jobs.json'), 'utf8'));
    assert.equal(persisted.status, 'complete');
    assert.equal(persisted.tasks.length, 50);
    assert.deepEqual(persisted.tasks.map(task => [task.id, task.status, task.fareCount, task.evidenceVerified]),
      final.tasks.map(task => [task.id, task.status, task.fareCount, task.evidenceVerified]));
  } finally {
    await manager.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('route batch launches one browser for sorted dates and preserves per-date outcomes on denial', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'airindia-route-batch-'));
  const offsets = [1, 7, 15, 30, 45];
  const dates = offsets.map(offset => istDate(offset));
  let launchCount = 0;
  let childArgs;
  const manager = new JobManager({ root, packageRoot: root, minLaunchGapMs: 0,
    verifySavedSearch: async () => ({ ok: true, errors: [] }),
    spawnWorker: (_command, args) => {
      launchCount++;
      childArgs = args;
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => child.emit('close', null, 'SIGTERM');
      const output = args[args.indexOf('--output') + 1];
      const searches = args.flatMap((arg, index) => arg === '--search' ? [args[index + 1]] : []);
      void (async () => {
        const run = path.join(output, 'fake-route-run');
        await fs.mkdir(run, { recursive: true });
        child.stdout.write(`RUN_DIR=${run}\n`);
        for (const [index, search] of searches.entries()) {
          const [origin, destination, travelDate] = search.split(':');
          const directory = path.join(run, `${String(index + 1).padStart(2, '0')}-${origin}-${destination}-${travelDate}`);
          await fs.mkdir(directory, { recursive: true });
          const denied = index === 1;
          await fs.writeFile(path.join(directory, 'result.json'), JSON.stringify({
            query: { origin, destination, travelDate },
            status: index === 0 ? 'ok' : denied ? 'blocked' : 'skipped',
            collectedAt: '2026-12-01T00:00:00.000Z', fares: index === 0 ? [{ flightNumber: 'AI123', total: 5000 }] : [],
            ...(denied ? { cause: { code: 'ACCESS_DENIED', detail: 'fixture denial' } } :
              index > 1 ? { cause: { code: 'BATCH_STOPPED', detail: 'Not submitted after ACCESS_DENIED' } } : {}),
            expectedJourneys: index === 0 ? 1 : null,
            evidence: { resultScreenshot: `result-${travelDate}.png`, resultPage: `result-${travelDate}.html`, airlineResponse: `response-${travelDate}.json` }
          }));
          if (denied) child.stdout.write(`${JSON.stringify({ event: 'failure', query: { origin, destination, travelDate }, cause: { code: 'ACCESS_DENIED', detail: 'fixture denial' } })}\n`);
        }
        setImmediate(() => child.emit('close', 2, null));
      })().catch(error => child.emit('error', error));
      return child;
    } });
  try {
    const job = await manager.create({ routes: ['DEL-BOM'], offsets: [1, 7, 15, 30, 45], concurrency: 1,
      browserMode: 'headless' });
    await waitUntil(() => ['blocked', 'partial', 'complete'].includes(manager.jobs.get(job.id)?.status));
    const final = await manager.get(job.id);
    assert.equal(launchCount, 1);
    assert.equal(final.browserLifecycle, 'per_route');
    assert.equal(final.dateSearchIntervalMs, 10000);
    const searchIndices = childArgs.flatMap((arg, index) => arg === '--search' ? [index] : []);
    assert.deepEqual(searchIndices.map(index => childArgs[index + 1]), dates.map(date => `DEL:BOM:${date}`));
    assert.equal(childArgs[childArgs.indexOf('--min-interval-ms') + 1], '10000');
    assert.deepEqual(final.tasks.map(task => task.status), ['ok', 'blocked', 'skipped', 'skipped', 'skipped']);
    assert.ok(final.tasks.slice(0, 2).every(task => task.runRoot));
    assert.ok(final.tasks.slice(2).every(task => task.runRoot === null && task.worker === null &&
      task.startedAt === null && task.stage === null && task.attempt === 0));
    assert.equal(final.tasks[0].fares[0].resultPage, `result-${dates[0]}.html`);
    assert.equal(final.tasks[1].cause.code, 'ACCESS_DENIED');
    assert.ok(final.tasks.slice(2).every(task => task.cause.code === 'BATCH_STOPPED' &&
      task.cause.detail === 'Not submitted after ACCESS_DENIED'));
  } finally {
    await manager.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
