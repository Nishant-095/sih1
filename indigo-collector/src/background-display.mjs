import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { constants as fsConstants } from 'node:fs';

const activationVariables = ['WAYLAND_DISPLAY', 'XAUTHORITY', 'GIO_LAUNCHED_DESKTOP_FILE',
  'GIO_LAUNCHED_DESKTOP_FILE_PID', 'DESKTOP_STARTUP_ID', 'XDG_ACTIVATION_TOKEN',
  'BAMF_DESKTOP_FILE_HINT', 'CHROME_DESKTOP'];

export async function backgroundDisplay({ env = process.env, prefix = 'AIRFARE',
  platform = process.platform } = {}) {
  const unavailable = message => Object.assign(new Error(message), { code: 'VIRTUAL_DISPLAY_UNAVAILABLE' });
  if (platform !== 'linux') throw unavailable('Virtual display mode requires Linux with Xvfb; choose native headless or visible browser.');
  const configured = env[`${prefix}_XVFB_PATH`] || env.AIRFARE_XVFB_PATH;
  const pathChoices = (env.PATH || '').split(path.delimiter).filter(Boolean).map(directory => path.join(directory, 'Xvfb'));
  const choices = configured ? [configured] : [...pathChoices, '/usr/bin/Xvfb', path.join(os.homedir(),
    '.cache', 'airindia-express', 'xvfb', 'usr', 'bin', 'Xvfb')];
  const executable = choices.find(filename => {
    try { fs.accessSync(filename, fsConstants.X_OK); return fs.statSync(filename).isFile(); }
    catch { return false; }
  });
  if (!executable) throw unavailable('Xvfb was not found. Install Xvfb or set AIRFARE_XVFB_PATH to its executable.');

  let child;
  try {
    child = spawn(executable, ['-displayfd', '1', '-screen', '0', '1440x900x24',
      '-nolisten', 'tcp', '-noreset'], { stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (error) {
    throw unavailable(`Xvfb could not start (${error.code || 'spawn error'}).`);
  }
  const evidence = { kind: 'virtual', driver: 'Xvfb', pid: child.pid || null,
    display: null, startedAt: new Date().toISOString(), owned: true, closedAt: null };
  let closePromise;
  const close = () => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const waitForExit = milliseconds => new Promise(resolve => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
          let done = false;
          const finish = exited => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            child.off('exit', onExit);
            resolve(exited);
          };
          const onExit = () => finish(true);
          const timer = setTimeout(() => finish(false), milliseconds);
          child.once('exit', onExit);
        });
        try { child.kill('SIGTERM'); } catch {}
        const exited = await waitForExit(1500);
        if (!exited && child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch {}
          await waitForExit(1000);
        }
      }
      const exited = !child.pid || child.exitCode !== null || child.signalCode !== null;
      if (exited) {
        process.off('exit', exitCleanup);
        evidence.closedAt = new Date().toISOString();
      } else {
        evidence.closeError = 'Xvfb remained alive after SIGTERM and SIGKILL deadlines.';
      }
    })();
    return closePromise;
  };
  const exitCleanup = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  };
  process.once('exit', exitCleanup);

  try {
    const display = await new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(unavailable('Xvfb startup timed out.')), 8000);
      const finish = (error, value) => { clearTimeout(timer); error ? reject(error) : resolve(value); };
      child.once('error', error => finish(unavailable(`Xvfb could not start (${error.code || 'spawn error'}).`)));
      child.once('exit', () => finish(unavailable('Xvfb exited before the virtual display was ready.')));
      child.stdout.on('data', data => {
        output += data.toString();
        const match = /(?:^|\n)(\d+)\r?\n/.exec(output);
        if (match) finish(null, `:${match[1]}`);
      });
    });
    evidence.display = display;
    const displayEnv = { ...env };
    for (const key of activationVariables) delete displayEnv[key];
    displayEnv.DISPLAY = display;
    displayEnv.XDG_SESSION_TYPE = 'x11';
    displayEnv.AIRFARE_VIRTUAL_DISPLAY = display;
    displayEnv.AIRFARE_XVFB_PID = String(child.pid);
    return { display, pid: child.pid, env: displayEnv, evidence, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export function assertVirtualDisplayEnv(env = process.env) {
  const pid = Number(env.AIRFARE_XVFB_PID);
  if (!env.AIRFARE_VIRTUAL_DISPLAY || env.DISPLAY !== env.AIRFARE_VIRTUAL_DISPLAY ||
      !Number.isSafeInteger(pid) || pid < 1)
    throw Object.assign(new Error('Virtual display mode requires an owned Xvfb display lease.'),
      { code: 'VIRTUAL_DISPLAY_UNAVAILABLE' });
}
