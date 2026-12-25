// These lifecycle additions apply to four collectors; IndiGo retains its original implementation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';

const GiB=1024**3;
const sources=['airindia','airindia-express','akasa','spicejet'];
const modules=await Promise.all(sources.map(source=>import(`../../${source}-collector/src/browser-admission.mjs`)));
const memory=(available=3,total=7)=>({totalBytes:total*GiB,availableBytes:available*GiB,cpuCount:4});

for(let i=0;i<sources.length;i++) {
 const {browserCapacity,tryBrowserLease}=modules[i];
 test(sources[i]+': hardware sizing and operator limits',()=>{
  assert.equal(browserCapacity(memory(), 'auto'),2);
  assert.equal(browserCapacity(memory(3,4), 'auto'),1);
  assert.equal(browserCapacity(memory(8,16), 'auto'),3);
  assert.equal(browserCapacity({...memory(),cpuCount:1}, 'auto'),1);
  assert.equal(browserCapacity(memory(), '1'),1);
  assert.throws(()=>browserCapacity(memory(),'unbounded'),/must be/);
 });
 test(sources[i]+': low memory queues searches and recovery permits them',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'adaptive-memory-'));
  let available=1;
  try {
   const options={root,readResources:async()=>memory(available)};
   assert.equal(await tryBrowserLease(options),null);
   available=3;
   const lease=await tryBrowserLease(options);assert.ok(lease);await lease.release();
  }finally{await fs.rm(root,{recursive:true,force:true});}
 });
}

test('different airlines share two slots, startup reservations and pressure recovery',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'airline-shared-memory-'));
 let available=3;const options={root,readResources:async()=>memory(available),measureProcess:async()=>0};
 const leases=[];
 try {
  const first=await modules[0].tryBrowserLease(options);assert.ok(first);leases.push(first);
  const second=await modules[1].tryBrowserLease(options);assert.ok(second);leases.push(second);
  assert.equal(await modules[2].tryBrowserLease(options),null);
  await first.release();available=1.5;
  assert.equal(await modules[3].tryBrowserLease(options),null);
  available=3;
  const replacement=await modules.at(-1).tryBrowserLease(options);assert.ok(replacement);leases.push(replacement);
  assert.equal(await modules[0].tryBrowserLease(options),null);
 }finally{for(const lease of leases)await lease.release();await fs.rm(root,{recursive:true,force:true});}
});

test('unallocated startup RAM cannot be promised to two simultaneous launches',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'airline-startup-memory-'));
 const options={root,readResources:async()=>memory(2),measureProcess:async()=>0};
 let lease;
 try {
  lease=await modules[0].tryBrowserLease(options);assert.ok(lease);
  assert.equal(await modules[1].tryBrowserLease(options),null);
  // The running process now accounts for the reserved memory in MemAvailable.
  const next=await modules[1].tryBrowserLease({...options,measureProcess:async()=>768*1024**2});
  assert.ok(next);await next.release();
 }finally{await lease?.release();await fs.rm(root,{recursive:true,force:true});}
});

test('a reduced limit waits for an existing high-numbered live slot',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'airline-reduced-limit-'));
 try {
  await fs.mkdir(path.join(root,'1'));
  await fs.writeFile(path.join(root,'1/owner.json'),JSON.stringify({pid:process.pid,token:'existing'}));
  assert.equal(await modules[0].tryBrowserLease({root,slots:1,readResources:async()=>memory()}),null);
 }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('independent airline processes share capacity and recover after an owner is killed', {timeout:15000}, async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'airline-process-capacity-'));
 const children=[];const acquired=[];const blocked=new Set();const failures=[];
 const worker=`
  import fs from 'node:fs/promises';
  import {setTimeout as pause} from 'node:timers/promises';
  const [root,moduleUrl,index]=process.argv.slice(1);
  const {tryBrowserLease}=await import(moduleUrl);
  let lease;let reported=false;let released=false;
  process.on('message',async message=>{if(message==='release'&&!released){released=true;await lease?.release();process.exit(0);}});
  while(!(lease=await tryBrowserLease({root,readResources:async()=>({totalBytes:7*1024**3,availableBytes:3*1024**3,cpuCount:4}),measureProcess:async()=>0}))){
   if(!reported){reported=true;process.send({type:'blocked',index:Number(index)});}await pause(15);
  }
  process.send({type:'leased',index:Number(index)});
 `;
 const waitFor=async condition=>{
  const deadline=Date.now()+6000;
  while(!condition()){if(failures.length)throw failures[0];assert.ok(Date.now()<deadline,'Process admission did not make progress');await pause(15);}
 };
 try {
  for(let index=0;index<sources.length;index++) {
   const url=new URL(`../../${sources[index]}-collector/src/browser-admission.mjs`,import.meta.url).href;
   const child=spawn(process.execPath,['--input-type=module','-e',worker,root,url,String(index)],
    {stdio:['ignore','ignore','pipe','ipc']});
   let stderr='';child.stderr.on('data',chunk=>stderr+=chunk);
   child.on('error',error=>failures.push(error));
   child.on('message',message=>{if(message.type==='leased')acquired.push(message.index);else if(message.type==='blocked')blocked.add(message.index);});
   child.on('exit',(code,signal)=>{if(code!==0&&signal!=='SIGKILL')failures.push(new Error(`Child ${index} failed: ${stderr}`));});
   children.push(child);
  }
  await waitFor(()=>acquired.length>=2&&new Set([...acquired,...blocked]).size===sources.length);
  await pause(100);
  assert.equal(acquired.length,2,'Only two independent processes may hold browser slots');
  // A real killed process leaves its lease on disk. Another airline must reclaim it.
  const victim=children[acquired[0]];const victimExit=once(victim,'exit');victim.kill('SIGKILL');await victimExit;
  await waitFor(()=>acquired.length>=3);
  await pause(100);
  assert.equal(acquired.length,3,'Exactly one vacancy should be reclaimed');
 } finally {
  await Promise.all(children.map(async child=>{
   if(child.exitCode!==null||child.signalCode!==null)return;
   const exited=once(child,'exit');child.kill('SIGKILL');await exited;
  }));
  await fs.rm(root,{recursive:true,force:true});
 }
});

test('a crash while publishing a choosing ticket does not strand future processes', {timeout:10000}, async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'airline-reclaim-crash-'));
 let child;
 try {
  const dead=spawn(process.execPath,['-e','process.exit(0)']);await once(dead,'exit');
  await fs.mkdir(path.join(root,'.admission'));
  await fs.writeFile(path.join(root,'.admission/owner.json'),JSON.stringify({pid:dead.pid,token:'abandoned'}));
  const moduleUrl=new URL('../../airindia-collector/src/browser-admission.mjs',import.meta.url).href;
  const worker=`
   import fs from 'node:fs/promises';
   const original=fs.rename;
   process.on('message',()=>{});
   fs.rename=async function(source,destination,...options){
    const result=await original.call(this,source,destination,...options);
    if(String(destination).includes('.admission-tickets')&&JSON.parse(await fs.readFile(destination,'utf8')).choosing){process.send('choosing-published');await new Promise(()=>{});}
    return result;
   };
   const {tryBrowserLease}=await import(process.argv[2]);
   await tryBrowserLease({root:process.argv[1],readResources:async()=>({totalBytes:7*1024**3,availableBytes:3*1024**3,cpuCount:4})});
  `;
  child=spawn(process.execPath,['--input-type=module','-e',worker,root,moduleUrl],
   {stdio:['ignore','ignore','pipe','ipc']});
  const checkpoint=once(child,'message',{signal:AbortSignal.timeout(5000)});
  assert.equal((await checkpoint)[0],'choosing-published');
  const exited=once(child,'exit');child.kill('SIGKILL');await exited;
  let lease;const deadline=Date.now()+3000;
  while(Date.now()<deadline&&!(lease=await modules[1].tryBrowserLease({root,readResources:async()=>memory()})))await pause(50);
  assert.ok(lease,'An abandoned choosing ticket must not block all future collectors');
  await lease.release();
 } finally {
  if(child&&child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill('SIGKILL');await exited;}
  await fs.rm(root,{recursive:true,force:true});
 }
});

test('dead partial tickets and obsolete reclaim directories never block admission',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'airline-dead-ticket-'));
 try {
  const dead=spawn(process.execPath,['-e','process.exit(0)']);await once(dead,'exit');
  await fs.mkdir(path.join(root,'.admission-tickets'));
  await fs.writeFile(path.join(root,'.admission-tickets',`${dead.pid}-unknown-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json`),'');
  await fs.writeFile(path.join(root,'.admission-tickets',`.${dead.pid}-unknown-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.json.tmp`),'partial unpublished record');
  // A reused PID must not make an old ticket look like a live participant.
  await fs.writeFile(path.join(root,'.admission-tickets',`${process.pid}-0-cccccccc-cccc-cccc-cccc-cccccccccccc.json`),'');
  await fs.mkdir(path.join(root,'.admission.reclaim'));
  const lease=await modules[0].tryBrowserLease({root,readResources:async()=>memory()});
  assert.ok(lease);await lease.release();
  assert.deepEqual(await fs.readdir(path.join(root,'.admission-tickets')),[]);
 }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('Node memory reads honor limits on intermediate cgroup ancestors',async()=>{
 const original=fs.readFile;
 const files={
  '/proc/meminfo':`MemTotal: ${16*GiB/1024} kB\nMemAvailable: ${8*GiB/1024} kB\n`,
  '/proc/self/cgroup':'0::/app.slice/job.scope\n',
  '/sys/fs/cgroup/app.slice/job.scope/memory.max':'max',
  '/sys/fs/cgroup/app.slice/memory.max':String(4*GiB),
  '/sys/fs/cgroup/app.slice/memory.current':String(3*GiB),
  '/sys/fs/cgroup/memory.max':'max'
 };
 fs.readFile=async filename=>{
  if(Object.hasOwn(files,String(filename)))return files[String(filename)];
  throw Object.assign(new Error('Missing test file'),{code:'ENOENT'});
 };
 try {
  const resources=await modules[0].readBrowserResources();
  assert.equal(resources.totalBytes,4*GiB);
  assert.equal(resources.availableBytes,GiB);
 }finally{fs.readFile=original;}
});

test('new admission honors a live legacy manager during a rolling upgrade',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'airline-legacy-fence-'));
 try {
  await fs.mkdir(path.join(root,'.admission'));
  const owner=JSON.stringify({pid:process.pid,token:'legacy-active'});
  await fs.writeFile(path.join(root,'.admission/owner.json'),owner);
  assert.equal(await modules[0].tryBrowserLease({root,readResources:async()=>memory()}),null);
  assert.equal(await fs.readFile(path.join(root,'.admission/owner.json'),'utf8'),owner);
  await fs.rm(path.join(root,'.admission'),{recursive:true});
  const lease=await modules[1].tryBrowserLease({root,readResources:async()=>memory()});
  assert.ok(lease);await lease.release();
 }finally{await fs.rm(root,{recursive:true,force:true});}
});
