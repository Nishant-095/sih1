// Integration only: collection, pacing, admission and verification stay in each collector.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import readline from 'node:readline';
import {randomUUID} from 'node:crypto';
import {startProxyRelay} from './proxy-relay.mjs';
import {attachRouteEvidence} from './route-result.mjs';
import { waitForHandoff } from './handoff.mjs';
import { cleanCause, indigoVerification } from './protocol.mjs';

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

const execFileAsync = promisify(execFile);
const exists = target => fs.access(target).then(() => true, () => false);

async function unpackDir(sourceDir, destDir) {
  await fs.mkdir(destDir, { recursive: true });
  const archive = path.join(sourceDir, 'snapshots.tar.zst');
  if (await exists(archive)) {
    await execFileAsync('tar', ['-I', 'zstd', '-xf', archive, '-C', destDir]);
  }
  for (const entry of await fs.readdir(sourceDir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name === 'snapshots.tar.zst' || entry.name.endsWith('.tmp')) continue;
    const src = path.join(sourceDir, entry.name);
    if (entry.name.endsWith('.zst')) {
      const outName = entry.name.slice(0, -4);
      if (path.basename(outName) !== outName) continue;
      await execFileAsync('zstd', ['-dc', '-q', '-f', '-o', path.join(destDir, outName), '--', src]);
    } else {
      await fs.copyFile(src, path.join(destDir, entry.name));
    }
  }
}

async function withUnpackedEvidence(directory, isIndigo, fn) {
  if (!isIndigo) {
    const compressed = await Promise.all(
      ['snapshots.tar.zst', 'result.json.zst'].map(name => exists(path.join(directory, name))));
    if (!compressed.some(Boolean)) return fn(directory);
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'apix-verify-'));
    try {
      await unpackDir(directory, tmp);
      return await fn(tmp);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }
  const hasManifest = await exists(path.join(directory, 'manifest.json')) || await exists(path.join(directory, 'manifest.json.zst'));
  const batchRoot = hasManifest ? directory : path.dirname(directory);
  const subEntries = await fs.readdir(batchRoot, { withFileTypes: true });
  const compressed = await Promise.all([
    exists(path.join(batchRoot, 'manifest.json.zst')),
    exists(path.join(batchRoot, 'events.ndjson.zst')),
    ...subEntries.filter(e => e.isDirectory()).flatMap(e => [
      exists(path.join(batchRoot, e.name, 'snapshots.tar.zst')),
      exists(path.join(batchRoot, e.name, 'result.json.zst')),
    ]),
  ]);
  if (!compressed.some(Boolean)) return fn(batchRoot, directory);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'apix-verify-indigo-'));
  try {
    await unpackDir(batchRoot, tmp);
    for (const entry of subEntries) {
      if (!entry.isDirectory()) continue;
      const srcSub = path.join(batchRoot, entry.name);
      if (hasManifest || path.resolve(directory) === path.resolve(srcSub)) {
        await unpackDir(srcSub, path.join(tmp, entry.name));
      }
    }
    const targetDir = hasManifest ? tmp : path.join(tmp, path.basename(directory));
    return await fn(tmp, targetDir);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

if (config.action === 'verify') {
  const verifier = await load(config.source === 'indigo' ? 'src/run-verifier.mjs' : 'src/verify.mjs');
  for (const directory of config.directories || []) {
    try {
      if (config.source === 'indigo') {
        await withUnpackedEvidence(directory, true, async (batchRoot, targetDir) => {
          const manifest = JSON.parse(await fs.readFile(path.join(batchRoot, 'manifest.json'), 'utf8'));
          for (let i = 0; i < (manifest.searches || []).length; i++) {
            const search = manifest.searches[i];
            const q = search.query || manifest.requestedSearches?.[i];
            const searchName = `${String(i + 1).padStart(2, '0')}-${q.origin}-${q.destination}-${q.travelDate}`;
            const searchDir = path.join(batchRoot, searchName);
            const origBatchRoot = (await exists(path.join(directory, 'manifest.json')) || await exists(path.join(directory, 'manifest.json.zst')))
              ? directory : path.dirname(directory);
            const origSearchDir = path.join(origBatchRoot, searchName);
            if (path.resolve(targetDir) !== path.resolve(batchRoot) && path.resolve(targetDir) !== path.resolve(searchDir)) continue;
            const report = indigoVerification(await verifier.verifyRun(batchRoot, {query: q}), manifest);
            const result = JSON.parse(await fs.readFile(path.join(searchDir, 'result.json'), 'utf8'));
            if (report.ok) {
              const { classifySavedFare } = await load('src/cabin-fares.mjs');
              const cache = new Map();
              result.fares = await Promise.all(result.fares.map(async fare => {
                if (String(fare.cabin).toLowerCase() !== 'displayed starting fare') return fare;
                try { return (await classifySavedFare(searchDir, fare, cache)).fare; }
                catch { return fare; } // Unknown historical cabins retain their original label.
              }));
            }
            emit({ type: 'verified', directory: origSearchDir, result, report });
          }
        });
      } else {
        await withUnpackedEvidence(directory, false, async verifyDir => {
          const result = JSON.parse(await fs.readFile(path.join(verifyDir, 'result.json'), 'utf8'));
          const report = config.source === 'spicejet' ? await verifier.verifyRun(verifyDir, result.query) :
            config.source === 'airindia' ? await verifier.verifySearch(verifyDir, result) :
            config.source === 'akasa' ? await verifier.verifySearch(verifyDir, result.query) :
            await verifier.verifySearch(verifyDir);
          emit({ type: 'verified', directory, result, report });
        });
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
const handoffFile = path.join(path.dirname(path.dirname(path.resolve(config.output))), 'service', 'collector-handoff.json');
if (!await waitForHandoff({file:handoffFile,onWait:()=>emit({type:'stage',
  query:config.tasks[0],stage:'waiting_for_update'})})) process.exit(0);
const terminal = new Set(['complete', 'partial', 'blocked', 'cancelled', 'interrupted']);
let manager, currentId, controller, currentChild, proxyRelay, routeEvidenceFile, finished = false;
const routeId = process.env.AIRFARE_ROUTE_ID;
const routeStartedAt = Date.now();
const terminalRoutes = new Map();
async function routedTask(task) {
  const value = {...task, cause:cleanCause(task.cause)};
  if (!proxyRelay) return value;
  const key = JSON.stringify([task.runRoot || task.id, task.origin, task.destination, task.travelDate]);
  if (key && terminalRoutes.has(key)) return {...value, ...terminalRoutes.get(key)};
  let proof;
  try { proof = JSON.parse(await fs.readFile(routeEvidenceFile,'utf8')); } catch {}
  const routed = attachRouteEvidence(value, {routeId, proof, startedAt:routeStartedAt});
  if (key && ['ok','empty','failed','blocked'].includes(routed.status))
    terminalRoutes.set(key, {status:routed.status, evidenceVerified:routed.evidenceVerified,
      cause:routed.cause, networkRoute:routed.networkRoute});
  return routed;
}
const stop = async () => {
  controller?.abort();
  currentChild?.kill('SIGTERM');
  if (manager && currentId) await manager.cancel(currentId);
  await proxyRelay?.close();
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

try {
if (process.env.AIRFARE_UPSTREAM_PROXY) {
  const upstream = JSON.parse(process.env.AIRFARE_UPSTREAM_PROXY);
  delete process.env.AIRFARE_UPSTREAM_PROXY;
  proxyRelay = await startProxyRelay(upstream);
  process.env.AIRFARE_CHROME_PROXY_SERVER = proxyRelay.server;
  routeEvidenceFile = path.join(config.output,'route-evidence',`${randomUUID()}.json`);
  process.env.AIRFARE_ROUTE_EVIDENCE_FILE = routeEvidenceFile;
  if (config.source === 'indigo') process.env.INDIGO_PROXY_SERVER = proxyRelay.server;
}
if (config.source !== 'spicejet') {
  const { JobManager, validatePlan } = await load('src/web-jobs.mjs');
  manager = new JobManager({ root: config.output, packageRoot: root,
    searchRetries: 0, // Central dispatcher owns deferred retries after airline rotation.
    routeBatches: config.routeBatches !== false,
    dateSearchIntervalMs: config.dateSearchIntervalMs ?? 10000,
    minLaunchGapMs: Math.max(10000, config.intervalMs || 20000),
    // A proxy turn owns its Chrome process so a prior direct browser cannot
    // inherit a different route. Direct collection retains its worker behavior.
    ...(proxyRelay && config.source === 'indigo' ? {persistentWorkers:false,completionGapMs:0} : {}) });
  manager.on('error', error => emit({ type: 'diagnostic', message: error.message }));
  let updates = Promise.resolve();
  const done = new Promise((resolve,reject) => manager.on('change', (id, snapshot) => {
    updates = updates.then(async () => {
    currentId = id;
    emit({ type: 'snapshot', ...snapshot, tasks: await Promise.all(snapshot.tasks.map(routedTask)) });
    if (terminal.has(snapshot.status) && !finished) {
      finished = true;
      await manager.close();
      resolve();
    }
    }).catch(reject);
  }));
  const routes = [...new Set(config.tasks.map(q => `${q.origin}-${q.destination}`))];
  const base = validatePlan({ routes, offsets: [1], concurrency: config.concurrency || 1,
    browserMode: config.mode, audioCaptchaSolver: false });
  const plan = { ...base, offsets: [...new Set(config.tasks.map(q => q.offset))], tasks: config.tasks };
  const result = await manager.createPlan(await manager.admitPlan(plan));
  currentId = result.id;
  await done;
  await updates;
} else {
  const { runRouteBatches } = await load('src/route-batch.mjs');
  controller = new AbortController();
  const snapshot = async tasks => emit({type:'snapshot',status:'running',tasks:await Promise.all(tasks.map((t,i)=>routedTask({
    ...t,...t.query,id:String(i+1).padStart(3,'0'),worker:t.status==='running'?1:null}))) });
  const result = await runRouteBatches(config.tasks, undefined, {
    mode:config.mode,signal:controller.signal,intervalMs:Math.max(10000,config.intervalMs||20000),
    dateSearchIntervalMs: config.dateSearchIntervalMs ?? 10000,
    onEvent:async event=>emit({type:'stage',query:event.query,stage:event.stage}),onUpdate:snapshot });
  emit({type:'snapshot',...result,tasks:await Promise.all(result.tasks.map((t,i)=>routedTask({
    ...t,...t.query,id:String(i+1).padStart(3,'0')}))) });
}
} finally {
  await manager?.close();
  await proxyRelay?.close();
}
process.removeListener('SIGTERM', stop);
process.removeListener('SIGINT', stop);
clearInterval(parentWatch);
