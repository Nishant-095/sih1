import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { backgroundDisplay } from '../src/background-display.mjs';
import { chromeExecutable } from '../src/browser-path.mjs';
import os from 'node:os';
import path from 'node:path';

test('headed Chrome renders on an isolated virtual display, not the inherited desktop display', async () => {
  const original = process.env.DISPLAY;
  const display = await backgroundDisplay({ env:{ ...process.env, DISPLAY:':997', WAYLAND_DISPLAY:'agent-desktop' }, prefix:'SPICEJET' });
  let browser;
  try {
    assert.match(display.display, /^:\d+$/);
    assert.notEqual(display.display, ':997');
    assert.equal(display.env.DISPLAY, display.display);
    assert.equal(display.env.WAYLAND_DISPLAY, undefined);
    assert.ok(display.pid > 0);
    assert.equal(display.evidence.driver, 'Xvfb');
    assert.equal(display.evidence.owned, true);
    browser=await chromium.launch({ headless:false, executablePath:chromeExecutable(), env:display.env, args:['--ozone-platform=x11'] });
    const page=await browser.newPage();
    await page.setContent('<title>Virtual display rendering check</title><canvas id="fixture" width="16" height="16"></canvas><h1>Background browser</h1><script>const c=document.querySelector("canvas").getContext("2d");c.fillStyle="#f00";c.fillRect(0,0,16,16)</script>');
    assert.equal(await page.title(), 'Virtual display rendering check');
    assert.equal(await page.locator('h1').innerText(), 'Background browser');
    assert.deepEqual(await page.locator('canvas').evaluate(node => { const c=node.getContext('2d');return [...c.getImageData(1,1,1,1).data]; }), [255,0,0,255]);
    const shot=await page.screenshot();assert.equal(shot.subarray(0,8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(process.env.DISPLAY, original);
  } finally { await browser?.close(); await display.close(); }
  assert.ok(display.evidence.closedAt);
});

test('virtual mode reports a stable error when Xvfb is unavailable', async () => {
  await assert.rejects(backgroundDisplay({ env: { PATH: '', SPICEJET_XVFB_PATH: path.join(os.tmpdir(), 'missing-xvfb-for-spice-fixture') }, prefix: 'SPICEJET' }),
    error => error.code === 'VIRTUAL_DISPLAY_UNAVAILABLE' && /Xvfb was not found/.test(error.message));
});

test('virtual mode rejects non-Linux hosts before looking for Xvfb', async () => {
  await assert.rejects(backgroundDisplay({ env: {}, platform: 'darwin' }),
    error => error.code === 'VIRTUAL_DISPLAY_UNAVAILABLE' && /requires Linux/.test(error.message));
});
