import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import http from 'node:http';
import { createServer } from '../src/server.mjs';

const post = (url, data, extraHeaders = {}) => fetch(url, { method:'POST', headers:{'content-type':'application/json', ...extraHeaders}, body:JSON.stringify(data) });
async function terminal(url) {
  for (let i = 0; i < 200; i++) {
    const { run } = await (await fetch(url + '/api/run')).json();
    if (run && !['running','stopping'].includes(run.status)) return run;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Run did not finish');
}
async function listen(server) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return `http://127.0.0.1:${server.address().port}`; }
async function close(server) { server.close(); server.closeAllConnections(); await once(server, 'close'); }
function rawGet(url, headers) { return new Promise((resolve, reject) => {
  const target = new URL(url);
  const request = http.request({ host: target.hostname, port: target.port, path: target.pathname, headers }, response => {
    response.resume(); response.on('end', () => resolve(response.statusCode));
  });
  request.on('error', reject); request.end();
}); }

test('dashboard saves verified results, exposes history, and restores latest after restart', async () => {
  const runRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'spice-server-'));
  let server;
  try {
    server = await createServer({ runRoot, intervalMs:0, collector: async (query,mode) => {
      assert.equal(mode,'headless');
      return { query, status:'empty', fares:[], evidenceVerified:true };
    } });
    let url = await listen(server);
    assert.equal((await fetch(url + '/')).status, 200);
    assert.equal((await fetch(url + '/app.js')).status, 200);
    assert.equal((await post(url + '/api/run', { searches:['DEL:BOM:2099-02-30'] })).status, 400);
    assert.equal((await post(url + '/api/run', { searches:['DEL:BOM:2099-11-10'] })).status, 201);
    const completed = await terminal(url);
    assert.equal(completed.status, 'complete');
    assert.equal(completed.mode,'headless');
    assert.equal(completed.tasks[0].status, 'empty');
    const saved = JSON.parse(await fs.readFile(path.join(runRoot, completed.id, 'job.json')));
    assert.equal(saved.tasks[0].query.travelDate, '2099-11-10');
    await close(server);
    server = await createServer({ runRoot }); url = await listen(server);
    assert.equal((await (await fetch(url + '/api/run')).json()).run.id, completed.id);
    assert.equal((await (await fetch(url + '/api/runs')).json()).runs.length, 1);
  } finally { if (server?.listening) await close(server); await fs.rm(runRoot, { recursive:true, force:true }); }
});

test('Stop interrupts the active search and never submits remaining tasks', async () => {
  const runRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'spice-stop-'));
  let server, calls = 0;
  try {
    server = await createServer({ runRoot, intervalMs:0, collector: async (query, mode, signal) => {
      calls++;
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once:true }));
      return { status:'interrupted', cause:{ code:'USER_STOP' } };
    } });
    const url = await listen(server);
    await post(url + '/api/run', { searches:['DEL:BOM:2099-11-10','DEL:BOM:2099-11-11'] });
    assert.equal((await post(url + '/api/run', { searches:['DEL:BOM:2099-11-12'] })).status, 409);
    await post(url + '/api/stop', {});
    const run = await terminal(url);
    assert.equal(calls, 1); assert.equal(run.status, 'cancelled');
    assert.deepEqual(run.tasks.map(t => t.status), ['interrupted','skipped']);
  } finally { if (server?.listening) await close(server); await fs.rm(runRoot, { recursive:true, force:true }); }
});

test('dashboard accepts native headless, visible desktop, and virtual display modes', async () => {
  const runRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'spice-modes-'));
  let server, seen = [];
  try {
    server = await createServer({ runRoot, intervalMs:0, collector: async (query, mode) => {
      seen.push(mode);
      return { query, status:'empty', fares:[], evidenceVerified:true };
    } });
    const url = await listen(server);
    for (const mode of ['headless', 'visible', 'background']) {
      const response = await post(url + '/api/run', { searches:['DEL:BOM:2099-11-10'], mode });
      assert.equal(response.status, 201);
      const run = await terminal(url);
      assert.equal(run.mode, mode);
    }
    assert.deepEqual(seen, ['headless', 'visible', 'background']);
    assert.equal((await post(url + '/api/run', { searches:['DEL:BOM:2099-11-10'], mode:'desktop' })).status, 400);
  } finally { if (server?.listening) await close(server); await fs.rm(runRoot, { recursive:true, force:true }); }
});

test('dashboard rejects DNS-rebinding hosts and cross-site browser requests', async () => {
  const runRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'spice-origin-'));
  let server;
  try {
    server = await createServer({ runRoot, collector: async () => { throw new Error('must not run'); } });
    const url = await listen(server);
    assert.equal(await rawGet(url + '/api/runs', { Host: 'attacker.example' }), 403);
    assert.equal((await fetch(url + '/api/runs', { headers: { Origin: 'http://attacker.example' } })).status, 403);
    assert.equal((await post(url + '/api/run', { searches:['DEL:BOM:2099-11-10'] },
      { Origin: 'http://attacker.example' })).status, 403);
    assert.equal((await fetch(url + '/api/runs')).status, 200);
  } finally { if (server?.listening) await close(server); await fs.rm(runRoot, { recursive:true, force:true }); }
});

test('evidence downloads cannot follow a symlink outside the saved runs directory', async () => {
  const runRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'spice-runs-'));
  const evidenceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'spice-evidence-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'spice-canary-'));
  let server;
  try {
    await fs.mkdir(path.join(evidenceRoot, 'fixture-run'));
    await fs.writeFile(path.join(outside, 'canary.json'), 'secret canary');
    await fs.symlink(path.join(outside, 'canary.json'), path.join(evidenceRoot, 'fixture-run', 'result.json'));
    server = await createServer({ runRoot, evidenceRoot });
    const url = await listen(server);
    const response = await fetch(url + '/evidence/fixture-run/result.json');
    assert.equal(response.status, 403);
    assert.doesNotMatch(await response.text(), /secret canary/);
    await fs.rm(path.join(evidenceRoot, 'fixture-run'), { recursive:true, force:true });
    await fs.mkdir(path.join(evidenceRoot, 'other-run'));
    await fs.writeFile(path.join(evidenceRoot, 'other-run', 'result.json'), 'other run');
    await fs.symlink(path.join(evidenceRoot, 'other-run'), path.join(evidenceRoot, 'fixture-run'));
    assert.equal((await fetch(url + '/evidence/fixture-run/result.json')).status, 403);
  } finally {
    if (server?.listening) await close(server);
    await Promise.all([runRoot, evidenceRoot, outside].map(directory => fs.rm(directory, { recursive:true, force:true })));
  }
});

test('default route workflow shares five dates and closes a route before the next route',async()=>{
 const runRoot=await fs.mkdtemp(path.join(os.tmpdir(),'spice-server-routes-'));let server;const seen=[];
 try{
  server=await createServer({runRoot,intervalMs:0,routeCollector:async(group,options)=>{
   seen.push({group,mode:options.mode,minIntervalMs:options.minIntervalMs});
   for(const query of group){await options.onEvent({query,stage:'search_submitted'});await options.onResult({query,status:'empty',fares:[],evidenceVerified:true});}
  }});
  const url=await listen(server);await post(url+'/api/run',{mode:'background',searches:['DEL:BOM:2099-12-15','DEL:BOM:2099-12-02','DEL:BOM:2099-12-08','DEL:BOM:2099-12-31','DEL:BOM:2100-01-15','BOM:DEL:2099-12-02']});
  const job=await terminal(url);assert.equal(job.status,'complete');assert.equal(job.tasks.length,6);assert.equal(seen.length,2);assert.equal(seen[0].group.length,5);assert.equal(seen[0].mode,'background');assert.equal(seen[0].minIntervalMs,10000);assert.equal(job.policy.routeBatches,true);
 }finally{if(server?.listening)await close(server);await fs.rm(runRoot,{recursive:true,force:true});}
});
