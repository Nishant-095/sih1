// Integration only: collection, pacing, admission and verification stay in each collector.
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const packages = { indigo: 'indigo-collector', airindia: 'airindia-collector',
  express: 'airindia-express-collector', akasa: 'akasa-collector', spicejet: 'spicejet-collector' };
const input = readline.createInterface({ input: process.stdin, terminal: false });
const config = JSON.parse((await input[Symbol.asyncIterator]().next()).value);
input.close();
if (!Object.hasOwn(packages, config.source)) throw new Error('Unknown collector');
const root = path.join(repo, packages[config.source]);
const load = name => import(pathToFileURL(path.join(root, name)).href);
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
const cleanCause = cause => cause ? { code: cause.code || 'COLLECTOR_ERROR',
  detail: String(cause.detail || '').replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[redacted]@').slice(0, 2000) } : null;

if (config.action === 'verify') {
  const verifier = await load(config.source === 'indigo' ? 'src/run-verifier.mjs' : 'src/verify.mjs');
  for (const directory of config.directories || []) {
    try {
      let report, result;
      if (config.source === 'indigo') {
        report = await verifier.verifyRun(directory);
        const manifest = JSON.parse(await fs.readFile(path.join(directory, 'manifest.json'), 'utf8'));
        if (manifest.diagnosticInjection) report = { ...report, ok: false,
          errors: [...(report.errors || []), 'Injected diagnostic data cannot enter the observation database.'] };
        for (let i = 0; i < (manifest.searches || []).length; i++) {
          const search = manifest.searches[i];
          const q = search.query || manifest.requestedSearches?.[i];
          const searchDir = path.join(directory, `${String(i + 1).padStart(2, '0')}-${q.origin}-${q.destination}-${q.travelDate}`);
          result = JSON.parse(await fs.readFile(path.join(searchDir, 'result.json'), 'utf8'));
          emit({ type: 'verified', directory: searchDir, result, report });
        }
      } else {
        result = JSON.parse(await fs.readFile(path.join(directory, 'result.json'), 'utf8'));
        report = config.source === 'spicejet' ? await verifier.verifyRun(directory, result.query) :
          config.source === 'airindia' ? await verifier.verifySearch(directory, result) :
          config.source === 'akasa' ? await verifier.verifySearch(directory, result.query) :
          await verifier.verifySearch(directory);
        emit({ type: 'verified', directory, result, report });
      }
    } catch (error) { emit({ type: 'verified', directory, report: { ok: false, errors: [error.message] } }); }
  }
  // Verification records can exceed a pipe buffer. Flush before exiting so a
  // large final result cannot be silently truncated during historical import.
  await new Promise((resolve, reject) => process.stdout.write('', error => error ? reject(error) : resolve()));
  process.exit(0);
}

if (!Array.isArray(config.tasks) || !config.tasks.length || config.tasks.length > 54)
  throw new Error('Expected 1–54 exact-date searches');
const terminal = new Set(['complete', 'partial', 'blocked', 'cancelled', 'interrupted']);
let manager, currentId, controller, currentChild, finished = false;
const stop = async () => {
  controller?.abort();
  currentChild?.kill('SIGTERM');
  if (manager && currentId) await manager.cancel(currentId);
};
const parentPid = process.ppid;
// A crashed central worker must not leave an unattended browser owner behind.
const parentWatch = setInterval(async () => {
  if (process.ppid === parentPid) return;
  clearInterval(parentWatch);
  await stop();
  await manager?.close();
}, 1000);
parentWatch.unref();
process.stdout.on('error', async error => {
  if (error.code !== 'EPIPE') throw error;
  await stop();
  await manager?.close();
});
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

if (config.source !== 'spicejet') {
  const { JobManager, validatePlan } = await load('src/web-jobs.mjs');
  manager = new JobManager({ root: config.output, packageRoot: root,
    minLaunchGapMs: Math.max(20000, config.intervalMs || 20000) });
  manager.on('error', error => emit({ type: 'diagnostic', message: error.message }));
  const done = new Promise(resolve => manager.on('change', async (id, snapshot) => {
    currentId = id;
    emit({ type: 'snapshot', ...snapshot, tasks: snapshot.tasks.map(task => ({ ...task, cause: cleanCause(task.cause) })) });
    if (terminal.has(snapshot.status) && !finished) {
      finished = true;
      await manager.close();
      resolve();
    }
  }));
  const routes = [...new Set(config.tasks.map(q => `${q.origin}-${q.destination}`))];
  const base = validatePlan({ routes, offsets: [1], concurrency: config.concurrency || 1,
    browserMode: config.mode, audioCaptchaSolver: false });
  const plan = { ...base, offsets: [...new Set(config.tasks.map(q => q.offset))], tasks: config.tasks };
  const result = await manager.createPlan(await manager.admitPlan(plan));
  currentId = result.id;
  await done;
} else {
  const { runBatch } = await load('src/batch.mjs');
  const { verifyRun } = await load('src/verify.mjs');
  const { tryBrowserLease } = await load('src/browser-admission.mjs');
  controller = new AbortController();
  const { signal } = controller;
  const wait = ms => new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
  const collect = async query => {
    let lease;
    while (!signal.aborted && !(lease = await tryBrowserLease())) {
      emit({ type: 'stage', query, stage: 'waiting_for_browser' });
      await wait(1000);
    }
    if (signal.aborted) return { status: 'interrupted', cause: { code: 'USER_STOP' } };
    try {
      return await new Promise(resolve => {
        const child = spawn(process.execPath, [path.join(root, 'src/collect.mjs'), '--search',
          `${query.origin}:${query.destination}:${query.travelDate}`, `--${config.mode}`],
          { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
        currentChild = child;
        child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
        if (child.pid) void lease.attach(child.pid);
        let buffer = '', last = '', stderr = '';
        const timeout = setTimeout(() => child.kill('SIGTERM'), 600000);
        child.stdout.on('data', chunk => {
          buffer += chunk;
          const lines = buffer.split('\n'); buffer = lines.pop();
          for (const line of lines) {
            last = line;
            try { const event = JSON.parse(line); if (event.event === 'stage') emit({ type: 'stage', query, stage: event.stage }); } catch {}
          }
        });
        child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
        child.on('error', error => { clearTimeout(timeout); resolve({ status: 'failed', cause: { code: 'WORKER_ERROR', detail: error.message } }); });
        child.on('close', async () => {
          clearTimeout(timeout); currentChild = null;
          try {
            const summary = JSON.parse(buffer.trim() || last);
            if (!/^[\w-]+$/.test(summary.run)) throw new Error('Missing run ID');
            const directory = path.join(root, 'runs', summary.run);
            const result = JSON.parse(await fs.readFile(path.join(directory, 'result.json'), 'utf8'));
            const report = ['ok', 'empty'].includes(result.status) ? await verifyRun(directory, query) : { ok: false, errors: [] };
            if (['ok', 'empty'].includes(result.status) && !report.ok) throw new Error(report.errors.join('; '));
            resolve({ ...result, runRoot: directory, verification: report, query,
              collectedAt: result.finishedAt, cause: cleanCause(result.cause) });
          } catch (error) { resolve({ status: signal.aborted ? 'interrupted' : 'failed',
            query, fares: [], cause: { code: signal.aborted ? 'USER_STOP' : 'WORKER_ERROR', detail: stderr || error.message } }); }
        });
      });
    } finally { await lease?.release(); }
  };
  const result = await runBatch(config.tasks.map(q => ({ origin: q.origin, destination: q.destination, travelDate: q.travelDate })), collect,
    { intervalMs: Math.max(20000, config.intervalMs || 20000), maxRetries: 0, signal,
      onUpdate: async tasks => emit({ type: 'snapshot', status: 'running', tasks: tasks.map((t, i) => ({ ...t, ...t.query, id: String(i + 1).padStart(3, '0'), worker: t.status === 'running' ? 1 : null })) }) });
  emit({ type: 'snapshot', ...result, tasks: result.tasks.map((t, i) => ({ ...t, ...t.query, id: String(i + 1).padStart(3, '0') })) });
}
process.removeListener('SIGTERM', stop);
process.removeListener('SIGINT', stop);
clearInterval(parentWatch);
