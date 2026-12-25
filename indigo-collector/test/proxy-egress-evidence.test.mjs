import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { collectSearches } from '../src/collect.mjs';
import { verifyRun } from '../src/run-verifier.mjs';
import { chromeExecutable } from '../src/browser-path.mjs';

const hash = value => crypto.createHash('sha256').update(value).digest('hex');

test('native Chrome proxy egress failure is saved and independently verifiable before site access', async t => {
  let chrome;
  if (process.env.INDIGO_CHROME_PATH) chrome = chromeExecutable();
  else {
    try { chrome = chromeExecutable(); }
    catch { return t.skip('Native Chrome is not installed or INDIGO_CHROME_PATH is unset'); }
  }

  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-bad-proxy-'));
  t.after(() => fs.rm(output, { recursive: true, force: true }));

  const previousExitCode = process.exitCode;
  let result;
  try {
    result = await collectSearches(['--search', 'DEL:BOM:2026-12-18', '--output', output,
      '--profile', path.join(output, 'profile'), '--browser', 'chromium', '--chrome-path', chrome,
      '--headless', '--retries', '0', '--min-interval-ms', '1000',
      '--proxy', `http://127.0.0.1:${port}`]);
  } finally { process.exitCode = previousExitCode; }
  assert.equal(result.status, 'failed');
  const report = await verifyRun(result.runRoot);
  assert.equal(report.validEvidence, true, report.errors.join('; '));

  const manifest = JSON.parse(await fs.readFile(path.join(result.runRoot, 'manifest.json'), 'utf8'));
  const query = manifest.searches[0].query;
  const dir = path.join(result.runRoot, `01-${query.origin}-${query.destination}-${query.travelDate}`);
  const search = JSON.parse(await fs.readFile(path.join(dir, 'result.json'), 'utf8'));
  const capture = search.evidence.find(item => item.type === 'attempt_failure_capture');
  assert.equal(search.status, 'failed');
  assert.equal(search.cause.code, 'PROXY_EGRESS_UNVERIFIED');
  assert.equal(search.attempts.length, 1);
  assert.equal(search.attempts[0].failure.code, search.cause.code);
  assert.equal(search.attempts[0].failure.failedAtStage, search.cause.failedAtStage);
  assert.equal(search.cause.failedAtStage, 'starting');
  assert.ok(capture?.captureErrorFile);
  const bytes = await fs.readFile(path.join(dir, capture.captureErrorFile));
  assert.equal(hash(bytes), capture.captureErrorSha256);
  assert.equal((await fs.stat(path.join(dir, capture.captureErrorFile))).mode & 0o777, 0o600);
  const failure = JSON.parse(bytes);
  assert.equal(failure.code, search.cause.code);
  assert.equal(failure.stage, search.cause.failedAtStage);
  assert.equal(failure.searchPageCreated, false);
  assert.equal(failure.searchPageEvidence, null);
  assert.match(failure.error.message, /IP check failed through both providers/);
  assert.equal(failure.proxyServerSha256, hash(`http://127.0.0.1:${port}`));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'network.json'), 'utf8')), []);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'page-errors.json'), 'utf8')), []);
  const events = (await fs.readFile(path.join(result.runRoot, 'events.ndjson'), 'utf8'))
    .trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.filter(event => event.event === 'search_start').length, 0);
  const failureEvent = events.find(event => event.event === 'search_failure');
  assert.equal(failureEvent?.code, search.cause.code);
  assert.equal(failureEvent?.failedAtStage, search.attempts[0].failure.failedAtStage);
  assert.equal(failureEvent?.failedAt, search.attempts[0].failure.at);
});
