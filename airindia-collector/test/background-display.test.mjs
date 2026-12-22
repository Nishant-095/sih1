import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { assertVirtualDisplayEnv, backgroundDisplay } from '../src/background-display.mjs';

test('virtual display is isolated and its owned Xvfb process is reaped', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'airindia-xvfb-'));
  const executable = path.join(root, 'xvfb-fixture.mjs');
  await fs.writeFile(executable, `#!${process.execPath}\nprocess.stdout.write('177\\n');\nprocess.on('SIGTERM', () => process.exit(0));\nsetInterval(() => {}, 1000);\n`, { mode: 0o700 });
  try {
    const inherited = { AIRINDIA_XVFB_PATH: executable, DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0',
      XAUTHORITY: '/tmp/desktop-auth', DESKTOP_STARTUP_ID: 'desktop-token', PATH: process.env.PATH };
    const display = await backgroundDisplay({ env: inherited, prefix: 'AIRINDIA' });
    assert.equal(display.display, ':177');
    assert.equal(display.evidence.kind, 'virtual');
    assert.equal(display.evidence.driver, 'Xvfb');
    assert.equal(display.evidence.pid, display.pid);
    assert.equal(display.evidence.owned, true);
    assert.equal(display.env.DISPLAY, ':177');
    assert.equal(display.env.XDG_SESSION_TYPE, 'x11');
    assert.equal(display.env.AIRFARE_VIRTUAL_DISPLAY, display.display);
    assert.equal(display.env.AIRFARE_XVFB_PID, String(display.pid));
    assert.doesNotThrow(() => assertVirtualDisplayEnv(display.env));
    assert.equal('WAYLAND_DISPLAY' in display.env, false);
    assert.equal('XAUTHORITY' in display.env, false);
    assert.equal('DESKTOP_STARTUP_ID' in display.env, false);
    assert.equal(inherited.DISPLAY, ':0', 'the caller environment remains unchanged');
    await Promise.all([display.close(), display.close()]);
    assert.ok(display.evidence.closedAt);
    assert.throws(() => process.kill(display.pid, 0), { code: 'ESRCH' });
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('virtual display fails closed outside Linux and when Xvfb is unavailable', async () => {
  await assert.rejects(backgroundDisplay({ platform: 'win32', env: {} }), { code: 'VIRTUAL_DISPLAY_UNAVAILABLE' });
  await assert.rejects(backgroundDisplay({ platform: 'linux', env: { AIRFARE_XVFB_PATH: '/missing/xvfb' } }),
    { code: 'VIRTUAL_DISPLAY_UNAVAILABLE' });
  assert.throws(() => assertVirtualDisplayEnv({ DISPLAY: ':0' }), { code: 'VIRTUAL_DISPLAY_UNAVAILABLE' });
  assert.throws(() => assertVirtualDisplayEnv({ DISPLAY: ':0', AIRFARE_VIRTUAL_DISPLAY: ':1', AIRFARE_XVFB_PID: '12' }),
    { code: 'VIRTUAL_DISPLAY_UNAVAILABLE' });
});

test('virtual display startup failure is reported and its process is cleaned up', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'airindia-xvfb-fail-'));
  const executable = path.join(root, 'xvfb-failure.mjs');
  await fs.writeFile(executable, `#!${process.execPath}\nprocess.exit(7);\n`, { mode: 0o700 });
  try {
    await assert.rejects(backgroundDisplay({ env: { AIRFARE_XVFB_PATH: executable } }),
      { code: 'VIRTUAL_DISPLAY_UNAVAILABLE' });
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
