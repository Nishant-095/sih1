import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const bridge=fileURLToPath(new URL('../bridge/collector.mjs',import.meta.url));
const query={origin:'DEL',destination:'BOM',travelDate:'2027-01-01'};
async function fixture(){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'indigo-panel-verification-'));
 const dir=path.join(root,'01-DEL-BOM-2027-01-01');await fs.mkdir(dir);
 const manifest={runId:'protocol-fixture',startedAt:'2026-11-27T00:00:00Z',status:'failed',
  requestedSearches:[query],searches:[{query,status:'failed'}]};
 const result={query,status:'failed',collectedAt:'2026-11-27T00:00:00Z',fares:[],evidence:[],cause:{code:'SITE_NETWORK_FAILURE'}};
 await fs.writeFile(path.join(root,'manifest.json'),JSON.stringify(manifest));
 await fs.writeFile(path.join(dir,'result.json'),JSON.stringify(result));
 await fs.writeFile(path.join(dir,'network.json'),'[]');
 await fs.writeFile(path.join(dir,'page-errors.json'),'[]');
 return {root,dir,manifest,result};
}
function verify(root){
 const child=spawnSync(process.execPath,[bridge],{input:JSON.stringify({action:'verify',source:'indigo',directories:[root]})+'\n',encoding:'utf8',timeout:10000});
 assert.equal(child.status,0,child.stderr);
 const records=child.stdout.trim().split('\n').map(line=>JSON.parse(line));
 assert.equal(records.length,1);return records[0];
}

test('actual bridge translates the original verifier result without turning a failed search into fares',async()=>{
 const f=await fixture();
 try{
  const output=verify(f.root);
  assert.equal(output.report.validEvidence,true);
  assert.equal(output.report.ok,true);
  assert.equal(output.result.status,'failed');
  assert.deepEqual(output.result.fares,[]);
 }finally{await fs.rm(f.root,{recursive:true,force:true});}
});

test('actual bridge rejects a saved query that conflicts with its manifest',async()=>{
 const f=await fixture();
 try{
  f.result.query={...query,destination:'BLR'};
  await fs.writeFile(path.join(f.dir,'result.json'),JSON.stringify(f.result));
  const output=verify(f.root);
  assert.equal(output.report.validEvidence,false);
  assert.equal(output.report.ok,false);
  assert.ok(output.report.errors.length);
 }finally{await fs.rm(f.root,{recursive:true,force:true});}
});

test('valid diagnostic evidence remains excluded from production imports',async()=>{
 const f=await fixture();
 try{
  f.manifest.diagnosticInjection='protocol-fixture';
  await fs.writeFile(path.join(f.root,'manifest.json'),JSON.stringify(f.manifest));
  const output=verify(f.root);
  assert.equal(output.report.validEvidence,true);
  assert.equal(output.report.ok,false);
  assert.match(output.report.errors.join(' '),/Injected diagnostic/);
 }finally{await fs.rm(f.root,{recursive:true,force:true});}
});

test('actual bridge verifies a later date directory against its parent route manifest',async()=>{
 const f=await fixture();
 const second={...query,travelDate:'2027-01-07'};
 const secondDir=path.join(f.root,'02-DEL-BOM-2027-01-07');
 try{
  await fs.mkdir(secondDir);
  f.manifest.requestedSearches.push(second);
  f.manifest.searches.push({query:second,status:'failed'});
  await fs.writeFile(path.join(f.root,'manifest.json'),JSON.stringify(f.manifest));
  await fs.writeFile(path.join(secondDir,'result.json'),JSON.stringify({...f.result,query:second}));
  const output=verify(secondDir);
  assert.equal(output.directory,secondDir);
  assert.deepEqual(output.result.query,second);
  assert.equal(output.report.ok,true,output.report.errors?.join('; '));
  assert.deepEqual(output.report.searches.map(item=>item.query),[second]);
 }finally{await fs.rm(f.root,{recursive:true,force:true});}
});
