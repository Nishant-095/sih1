import test from 'node:test';
import assert from 'node:assert/strict';
import { closeBrowserThenDisplay } from '../src/browser-cleanup.mjs';

test('virtual display cleanup closes the browser first', async () => {
  const events = [];
  const state = await closeBrowserThenDisplay({
    browser: { close: async () => { events.push('chrome'); } },
    display: { close: async () => { events.push('xvfb'); } },
  });
  assert.deepEqual(events, ['chrome', 'xvfb']);
  assert.equal(state.browserClosed, true);
  assert.equal(state.displayClosed, true);
});

test('virtual display cleanup still closes Xvfb after Chrome close fails and reports it', async () => {
  const events = [];
  const state = await closeBrowserThenDisplay({
    browser: { close: async () => { events.push('chrome'); throw new Error('close failed'); } },
    display: { close: async () => { events.push('xvfb'); } },
  });
  assert.deepEqual(events, ['chrome', 'xvfb']);
  assert.equal(state.browserClosed, false);
  assert.equal(state.browserCloseError, 'close failed');
  assert.equal(state.displayClosed, true);
});

test('a stop signal releases the headed browser before its virtual display', async () => {
  const events = [];
  const abort = new AbortController();
  const cleanupOnStop = new Promise(resolve => abort.signal.addEventListener('abort', async () => {
    resolve(await closeBrowserThenDisplay({
      browserSession: { close: async () => { events.push('chrome'); } },
      display: { close: async () => { events.push('xvfb'); } }
    }));
  }, { once: true }));
  abort.abort();
  const state = await cleanupOnStop;
  assert.deepEqual(events, ['chrome', 'xvfb']);
  assert.equal(state.browserClosed, true);
  assert.equal(state.displayClosed, true);
});
