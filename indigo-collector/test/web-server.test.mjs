import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { createLocalServer } from '../scripts/web-server.mjs';

async function fixture(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'indigo-http-evidence-'));
  const runRoot=path.join(root,'web-runs');
  const batch=path.join(runRoot,'job-1','agent-1','batch');
  const first=path.join(batch,'01-DEL-BOM-2026-11-30');
  const second=path.join(batch,'02-DEL-BOM-2026-12-06');
  await fs.mkdir(first,{recursive:true});await fs.mkdir(second);
  await fs.writeFile(path.join(first,'result.json'),JSON.stringify({day:'first'}));
  await fs.writeFile(path.join(second,'result.json'),JSON.stringify({day:'second'}));
  const manager=new EventEmitter();
  const tasks=[{id:'001',origin:'DEL',destination:'BOM',travelDate:'2026-11-30',runRoot:batch,evidenceVerified:true},
    {id:'002',origin:'DEL',destination:'BOM',travelDate:'2026-12-06',runRoot:second,evidenceVerified:true}];
  manager.get=async id=>id==='job-1'?{id,tasks}:null;
  const {server,close}=createLocalServer({manager,runRoot,port:0});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${server.address().port}`;
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await fs.rm(root,{recursive:true,force:true});});
  return {root,runRoot,batch,first,second,tasks,manager,server,base,close};
}

test('HTTP evidence links support exact date folders and legacy batch roots',async t=>{
  const {base}=await fixture(t);
  for(const [id,day]of [['001','first'],['002','second']]){
    const response=await fetch(`${base}/api/runs/job-1/evidence/${id}/result.json`);
    assert.equal(response.status,200,`evidence for ${id} should remain downloadable`);
    assert.deepEqual(await response.json(),{day});
    assert.match(response.headers.get('content-disposition'),/^attachment;/);
    assert.match(response.headers.get('content-security-policy'),/sandbox/);
  }
});

test('HTTP evidence rejects a file symlink escaping the saved run',async t=>{
  const {root,first,base}=await fixture(t);
  const outside=path.join(root,'private-canary.json');await fs.writeFile(outside,'{"private":"canary"}');
  await fs.symlink(outside,path.join(first,'flight-search-attempt-1.json'));
  const response=await fetch(`${base}/api/runs/job-1/evidence/001/flight-search-attempt-1.json`);
  assert.equal(response.status,403);
  assert.doesNotMatch(await response.text(),/canary/);
});

test('HTTP evidence rejects a run-directory symlink outside its job',async t=>{
  const {root,batch,tasks,base}=await fixture(t);
  const outside=path.join(root,'private-directory');await fs.mkdir(outside);
  await fs.mkdir(path.join(outside,'01-DEL-BOM-2026-11-30'));
  await fs.writeFile(path.join(outside,'01-DEL-BOM-2026-11-30','result.json'),'{"private":"canary"}');
  const link=path.join(path.dirname(batch),'linked-batch');await fs.symlink(outside,link);
  tasks[0].runRoot=link;
  const response=await fetch(`${base}/api/runs/job-1/evidence/001/result.json`);
  assert.equal(response.status,403);assert.doesNotMatch(await response.text(),/canary/);
});

test('local HTTP server rejects rebinding hosts and cross-site commands',async t=>{
  const {base}=await fixture(t);
  const response=await new Promise((resolve,reject)=>{
    const request=http.get(`${base}/api/config`,{headers:{Host:'untrusted.example'}},r=>{r.resume();resolve(r.statusCode);});
    request.on('error',reject);
  });
  assert.equal(response,403);
  for(const method of ['POST','DELETE']){
    const response=await fetch(`${base}/api/runs/job-1`,{method,headers:{Origin:'https://untrusted.example'}});
    assert.equal(response.status,403);
  }
});

test('server shutdown finishes with a connected live event stream',async t=>{
  const {base,close,manager}=await fixture(t);
  let managerClosed=false;
  manager.close=async()=>{managerClosed=true;};
  const response=await fetch(`${base}/api/runs/job-1/events`);
  const reader=response.body.getReader();
  const initial=await reader.read();
  assert.match(new TextDecoder().decode(initial.value),/event: snapshot/);
  await close();
  assert.equal(managerClosed,true);
  assert.equal(manager.listenerCount('change'),0);
  assert.equal((await reader.read()).done,true);
});
