import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const TERMINAL = new Set(['ok', 'partial', 'failed', 'blocked', 'skipped']);

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch { return fallback; }
}

async function writeJson(file, value) {
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
}

function terminalResult(result) {
  return result && TERMINAL.has(result.status);
}

/** Record a run-level failure without replacing completed search evidence. */
export async function recordRunFailure({ root, manifest, queries, error, log,
  setupComplete = false }) {
  const at = new Date().toISOString();
  const failure = { at, code: error?.code || (setupComplete ? 'COLLECTOR_ERROR' : 'BROWSER_START_FAILED'),
    cause: error?.message || String(error) };
  manifest.setupFailure = failure;
  await log?.('setup_failure', failure);

  manifest.searches ||= [];
  for (const [index, query] of queries.entries()) {
    const directory = path.join(root,
      `${String(index + 1).padStart(2, '0')}-${query.origin}-${query.destination}-${query.travelDate}`);
    const resultFile = path.join(directory, 'result.json');
    const previousSummary = manifest.searches[index];
    let previousResult = await readJson(resultFile, null);

    // A result can reach disk just before the manifest is updated. Recover that
    // terminal summary, but leave its result and evidence files byte-for-byte intact.
    if (terminalResult(previousResult)) {
      manifest.searches[index] = { ...(previousSummary || {}), query,
        status: previousResult.status };
      continue;
    }
    if (TERMINAL.has(previousSummary?.status)) continue;

    await fs.mkdir(directory, { recursive: true });
    const result = previousResult && previousResult.query &&
      JSON.stringify(previousResult.query) === JSON.stringify(query) ? previousResult : {
        query, startedAt: null, collectedAt: null, status: 'running', cause: null,
        fares: [], evidence: [], errors: [], attempts: []
      };
    result.query = query;
    result.startedAt ??= null;
    result.fares = Array.isArray(result.fares) ? result.fares : [];
    result.evidence = Array.isArray(result.evidence) ? result.evidence : [];
    result.errors = Array.isArray(result.errors) ? result.errors : [];
    result.attempts = Array.isArray(result.attempts) ? result.attempts : [];
    result.status = result.fares.length ? 'partial' : 'failed';
    result.cause = { code: failure.code, detail: failure.cause };
    result.collectedAt = at;

    const setupText = `${JSON.stringify(failure, null, 2)}\n`;
    await fs.writeFile(path.join(directory, 'setup-failure.json'), setupText, { mode: 0o600 });
    const evidence = { file: 'setup-failure.json', type: 'setup_failure',
      sha256: sha256(setupText), capturedAt: at };
    const existingEvidenceIndex = result.evidence.findIndex(item => item.file === evidence.file);
    if (existingEvidenceIndex < 0) result.evidence.push(evidence);
    else result.evidence[existingEvidenceIndex] = evidence;

    const attempt = result.attempts.at(-1) || {
      number: 1, startedAt: result.startedAt || at, stage: 'starting', stages: []
    };
    attempt.finishedAt = at;
    attempt.failure = { at, failedAtStage: attempt.stage || 'starting',
      code: failure.code, detail: failure.cause };
    if (!result.attempts.length) result.attempts.push(attempt);
    const network = await readJson(path.join(directory, 'network.json'), []);
    const pageErrors = await readJson(path.join(directory, 'page-errors.json'), []);
    await writeJson(path.join(directory, 'network.json'), Array.isArray(network) ? network : []);
    await writeJson(path.join(directory, 'page-errors.json'), Array.isArray(pageErrors) ? pageErrors : []);
    await writeJson(resultFile, result);
    manifest.searches[index] = { query, status: result.status };
    await log?.('search_failure', { query, ...result.cause });
  }

  // Keep one slot per requested query even when setup failed before the loop.
  manifest.searches.length = queries.length;
  if (manifest.searches.some(search => ['ok', 'partial'].includes(search?.status)))
    manifest.status = 'partial';
  else manifest.status = 'failed';
  return failure;
}
