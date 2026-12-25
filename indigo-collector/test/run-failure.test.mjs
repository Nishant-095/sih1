import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { recordRunFailure } from '../src/run-failure.mjs';
import { verifyRun } from '../src/run-verifier.mjs';

const queries = [
  { origin: 'DEL', destination: 'BOM', travelDate: '2026-12-02' },
  { origin: 'BLR', destination: 'HYD', travelDate: '2026-12-03' }
];
const searchDir = (root, index, query) => path.join(root,
  `${String(index + 1).padStart(2, '0')}-${query.origin}-${query.destination}-${query.travelDate}`);
const hash = data => crypto.createHash('sha256').update(data).digest('hex');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-run-failure-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const manifest = { runId: 'private-fixture', startedAt: new Date().toISOString(),
    evidenceProtocolVersion: 1, requestedSearches: queries, searches: [], status: 'running' };
  const eventFile = path.join(root, 'events.ndjson');
  await fs.writeFile(eventFile, '');
  const log = async (event, fields = {}) => fs.appendFile(eventFile,
    `${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`);
  return { root, manifest, log };
}

test('initial startup failure records verifiable failures for every requested search', async t => {
  const { root, manifest, log } = await fixture(t);
  const error = Object.assign(new Error('Browser setup did not complete'), { code: 'BROWSER_START_FAILED' });
  const failure = await recordRunFailure({ root, manifest, queries, error, log });
  await fs.writeFile(path.join(root, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  assert.equal(failure.code, 'BROWSER_START_FAILED');
  assert.equal(manifest.status, 'failed');
  assert.equal(manifest.searches.length, queries.length);
  for (const [index, query] of queries.entries()) {
    const dir = searchDir(root, index, query);
    const result = JSON.parse(await fs.readFile(path.join(dir, 'result.json'), 'utf8'));
    const setup = await fs.readFile(path.join(dir, 'setup-failure.json'));
    assert.equal(result.status, 'failed');
    assert.equal(result.attempts.at(-1).failure.code, result.cause.code);
    assert.equal(result.evidence.find(item => item.file === 'setup-failure.json').sha256, hash(setup));
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'network.json'), 'utf8')), []);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'page-errors.json'), 'utf8')), []);
  }
  const report = await verifyRun(root);
  assert.equal(report.validEvidence, true, report.errors.join('; '));
});

test('later fatal error preserves a completed search file and replaces only unfinished slots', async t => {
  const { root, manifest, log } = await fixture(t);
  const first = queries[0];
  const firstDir = searchDir(root, 0, first);
  await fs.mkdir(firstDir, { recursive: true });
  const terminalBytes = Buffer.from('{"completed":"keep these exact bytes"}\n');
  await fs.writeFile(path.join(firstDir, 'result.json'), terminalBytes);
  manifest.searches.push({ query: first, status: 'ok' }, { query: queries[1], status: 'running' });
  const unfinishedDir = searchDir(root, 1, queries[1]);
  await fs.mkdir(unfinishedDir, { recursive: true });
  await fs.writeFile(path.join(unfinishedDir, 'result.json'), JSON.stringify({
    query: queries[1], startedAt: new Date().toISOString(), collectedAt: null,
    status: 'running', cause: null, fares: [], evidence: [], errors: [], attempts: []
  }));

  await recordRunFailure({ root, manifest, queries,
    error: Object.assign(new Error('Unexpected failure after one completed query'), { code: 'COLLECTOR_ERROR' }),
    log, setupComplete: true });
  assert.deepEqual(await fs.readFile(path.join(firstDir, 'result.json')), terminalBytes);
  assert.equal(manifest.searches.length, queries.length);
  assert.equal(manifest.searches[0].status, 'ok');
  assert.equal(manifest.searches[1].status, 'failed');
  assert.equal(manifest.status, 'partial');
});

test('unfinished result with captured fares becomes partial and keeps its evidence references', async t => {
  const { root, manifest, log } = await fixture(t);
  const query = queries[0], dir = searchDir(root, 0, query);
  await fs.mkdir(dir, { recursive: true });
  const captured = Buffer.from('private intermediate evidence');
  await fs.writeFile(path.join(dir, 'row.html'), captured);
  const prior = { query, startedAt: new Date().toISOString(), collectedAt: null,
    status: 'running', cause: null, fares: [{ journeyKey: 'fixture-journey' }],
    evidence: [{ file: 'row.html', sha256: hash(captured) }], errors: [],
    attempts: [{ number: 1, stage: 'fare_verified', stages: ['starting', 'fare_verified'] }] };
  await fs.writeFile(path.join(dir, 'result.json'), JSON.stringify(prior));

  await recordRunFailure({ root, manifest, queries: [query],
    error: Object.assign(new Error('Unexpected collection failure'), { code: 'COLLECTOR_ERROR' }),
    log, setupComplete: true });
  const result = JSON.parse(await fs.readFile(path.join(dir, 'result.json'), 'utf8'));
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.fares, prior.fares);
  assert.deepEqual(result.evidence[0], prior.evidence[0]);
  assert.equal(result.attempts.at(-1).failure.code, result.cause.code);
  assert.deepEqual(await fs.readFile(path.join(dir, 'row.html')), captured);
  assert.equal(manifest.searches.length, 1);
  assert.equal(manifest.status, 'partial');
});
