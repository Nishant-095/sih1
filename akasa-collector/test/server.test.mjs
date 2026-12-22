import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { EventEmitter } from 'node:events';
import { createLocalServer } from '../src/server.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}
async function close(server) {
  server.close();
  server.closeAllConnections();
  await once(server, 'close');
}

test('evidence downloads reject symlinked run and evidence paths outside the run root', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'akasa-http-runs-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'akasa-http-canary-'));
  let server;
  try {
    const run = path.join(root, 'fixture-run');
    const agent = path.join(run, 'agent-1');
    const route = path.join(agent, '01-DEL-BOM-2099-11-10');
    await fs.mkdir(route, { recursive: true });
    await fs.writeFile(path.join(outside, 'canary.html'), 'secret canary');
    await fs.symlink(path.join(outside, 'canary.html'), path.join(route, 'row-000.html'));
    const manager = Object.assign(new EventEmitter(), { get: async id => id === 'fixture-run' ? { tasks: [{
      id: '001', origin: 'DEL', destination: 'BOM', travelDate: '2099-11-10', runRoot: agent
    }] } : null });
    server = createLocalServer({ manager, runRoot: root, requestPort: 0 });
    const url = await listen(server);
    const fileResponse = await fetch(`${url}/api/runs/fixture-run/evidence/001/row-000.html`);
    assert.equal(fileResponse.status, 403);
    assert.doesNotMatch(await fileResponse.text(), /secret canary/);
    const alternate = path.join(outside, 'agent-1');
    await fs.mkdir(alternate);
    await fs.rm(agent, { recursive: true });
    await fs.symlink(alternate, agent);
    const runResponse = await fetch(`${url}/api/runs/fixture-run/evidence/001/row-000.html`);
    assert.equal(runResponse.status, 403);
    await fs.rm(run, { recursive: true, force: true });
    const escapedRun = path.join(outside, 'escaped-run');
    const escapedAgent = path.join(escapedRun, 'agent-1');
    await fs.mkdir(path.join(escapedAgent, '01-DEL-BOM-2099-11-10'), { recursive: true });
    await fs.symlink(escapedRun, run);
    const runLinkResponse = await fetch(`${url}/api/runs/fixture-run/evidence/001/row-000.html`);
    assert.equal(runLinkResponse.status, 403);
  } finally {
    if (server?.listening) await close(server);
    await Promise.all([root, outside].map(directory => fs.rm(directory, { recursive: true, force: true })));
  }
});
