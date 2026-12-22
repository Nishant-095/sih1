import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertResultCapture, savePage, shouldRetrySearch } from '../src/collect.mjs';

const sha256 = body => crypto.createHash('sha256').update(body).digest('hex');
const html = '<main>Original complete flight result HTML</main>';
const png = Buffer.from('saved screenshot bytes');

async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'airindia-evidence-capture-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('a successful full-page capture needs no fallback and records exact evidence hashes', async t => {
  const directory = await temporaryDirectory(t);
  const calls = [];
  const saved = await savePage({ content: async () => html,
    screenshot: async options => { calls.push(options); return png; }
  }, directory, 'results-attempt-1');
  assert.deepEqual(calls, [{ fullPage: true, timeout: 15000 }]);
  assert.equal(saved.screenshotScope, 'full-page');
  assert.equal(saved.htmlSha256, sha256(html));
  assert.equal(saved.screenshotSha256, sha256(png));
  assert.equal(await fs.readFile(path.join(directory, saved.html), 'utf8'), html);
  assert.deepEqual(await fs.readFile(path.join(directory, saved.screenshot)), png);
  assert.doesNotThrow(() => assertResultCapture(saved));
});

test('a full-page timeout gets one bounded viewport fallback without changing saved HTML', async t => {
  const directory = await temporaryDirectory(t);
  const calls = [];
  const saved = await savePage({ content: async () => html,
    screenshot: async options => {
      calls.push(options);
      if (options.fullPage) throw new Error('Full-page screenshot timeout');
      return png;
    }
  }, directory, 'results-attempt-1');
  assert.deepEqual(calls, [{ fullPage: true, timeout: 15000 }, { fullPage: false, timeout: 5000 }]);
  assert.equal(saved.screenshotScope, 'viewport');
  assert.equal(await fs.readFile(path.join(directory, saved.html), 'utf8'), html);
  assert.equal(saved.htmlSha256, sha256(html));
  assert.equal(saved.screenshotSha256, sha256(png));
  assert.doesNotThrow(() => assertResultCapture(saved));
});

test('two failed screenshot captures keep available HTML and cannot become a successful result', async t => {
  const directory = await temporaryDirectory(t);
  let attempts = 0;
  const saved = await savePage({ content: async () => html,
    screenshot: async () => { attempts++; throw new Error('Browser could not capture'); }
  }, directory, 'results-attempt-1');
  assert.equal(attempts, 2);
  assert.equal(saved.screenshot, null);
  assert.equal(saved.screenshotSha256, null);
  assert.equal(saved.screenshotScope, null);
  assert.equal(await fs.readFile(path.join(directory, saved.html), 'utf8'), html);
  assert.throws(() => assertResultCapture(saved), error => error.code === 'EVIDENCE_CAPTURE_FAILED');
  assert.equal(shouldRetrySearch('EVIDENCE_CAPTURE_FAILED', 1, 1), true);
  assert.equal(shouldRetrySearch('EVIDENCE_CAPTURE_FAILED', 2, 1), false);
  for (const denial of ['ACCESS_DENIED', 'CAPTCHA', 'RATE_LIMITED', 'SESSION_EXPIRED'])
    assert.equal(shouldRetrySearch(denial, 1, 1), false);
});

test('missing HTML cannot pass capture checks even if a screenshot is available', async t => {
  const directory = await temporaryDirectory(t);
  const saved = await savePage({ content: async () => { throw new Error('Page unavailable'); },
    screenshot: async () => png
  }, directory, 'failure-attempt-1');
  assert.equal(saved.html, null);
  assert.equal(saved.htmlSha256, null);
  assert.deepEqual(await fs.readFile(path.join(directory, saved.screenshot)), png);
  assert.throws(() => assertResultCapture(saved), error => error.code === 'EVIDENCE_CAPTURE_FAILED');
});
