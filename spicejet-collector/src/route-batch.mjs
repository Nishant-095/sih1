import path from 'node:path';
import fs from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {verifyRun} from './verify.mjs';
import {tryBrowserLease} from './browser-admission.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const key = q => `${q.origin}:${q.destination}:${q.travelDate}`;
const denial = new Set(['ACCESS_DENIED','RATE_LIMITED','SESSION_INVALID','CAPTCHA']);
const delay = (ms,signal) => new Promise(resolve => {
  const done=()=>{clearTimeout(timer);signal?.removeEventListener('abort',done);resolve();};
  const timer=setTimeout(done,ms);signal?.addEventListener('abort',done,{once:true});if(signal?.aborted)done();
});

// Own one child and one browser lease for an entire route, forwarding verified
// dates as they finish rather than waiting for the last date to close Chrome.
export async function spawnRoute(queries,{mode='headless',signal,minIntervalMs=10000,
  onWorker=async()=>{},onEvent=async()=>{},onResult=async()=>{},root=packageRoot,
  spawnWorker=spawn,acquireLease=tryBrowserLease}={}) {
  let lease;
  while (!signal?.aborted && !(lease=await acquireLease())) { await onEvent({query:queries[0],stage:'waiting_for_browser'});await delay(500,signal); }
  if (signal?.aborted) return;
  try {
    await new Promise((resolve,reject)=>{
      const args=[path.join(root,'src/collect.mjs'),...queries.flatMap(q=>['--search',key(q)]),`--${mode==='visible'?'headed':mode}`,'--min-interval-ms',String(minIntervalMs)];
      const child=spawnWorker(process.execPath,args,{cwd:root,env:process.env,stdio:['ignore','pipe','pipe']});
      const expected=new Map(queries.map(q=>[key(q),q])),seen=new Set();
      let buffer='',stderr='',tail=Promise.resolve(),killTimer,processingError;
      const timeout=setTimeout(()=>stop(),Math.max(600000,queries.length*180000));
      const stop=()=>{child.kill('SIGTERM');killTimer ??= setTimeout(()=>child.kill('SIGKILL'),8000);};
      signal?.addEventListener('abort',stop,{once:true});if(signal?.aborted)stop();
      if(child.pid){void lease.attach(child.pid);void onWorker(child.pid);}
      const consume=line=>{
        let event;try{event=JSON.parse(line);}catch{return;}
        if(!event.query || !expected.has(key(event.query)))return;
        tail=tail.then(async()=>{
          if(event.event==='stage')return onEvent(event);
          if(event.event!=='search_complete' || seen.has(key(event.query)))return;
          const query=expected.get(key(event.query));let result;
          if(event.run && /^[\w-]+$/.test(event.run)){
            const directory=path.join(root,'runs',event.run);
            result=JSON.parse(await fs.readFile(path.join(directory,'result.json'),'utf8'));
            if(key(result.query)!==key(query))throw new Error('Route result query mismatch');
            const verification=['ok','empty'].includes(result.status)?await verifyRun(directory,query):{ok:false,errors:[]};
            if(['ok','empty'].includes(result.status)&&!verification.ok)result={...result,status:'failed',fares:[],evidenceVerified:false,cause:{code:'EVIDENCE_UNVERIFIED',detail:verification.errors.join('; ')}};
            result={...result,runId:event.run,verification,runRoot:directory,collectedAt:result.finishedAt};
          }else if(event.result?.status==='skipped') result={query,status:'skipped',fares:[],cause:event.result.cause};
          else throw new Error('Missing saved route result');
          seen.add(key(query));await onResult({...result,query});
        }).catch(error=>{processingError??=error;stop();});
      };
      child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
      child.stdout.on('data',chunk=>{buffer+=chunk;const lines=buffer.split('\n');buffer=lines.pop();lines.forEach(consume);});
      child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-2000);});
      const cleanup=()=>{clearTimeout(timeout);clearTimeout(killTimer);signal?.removeEventListener('abort',stop);};
      child.on('error',error=>{cleanup();reject(error);});
      child.on('close',()=>{cleanup();if(buffer.trim())consume(buffer.trim());tail.then(()=>{
        if(!processingError&&seen.size<expected.size&&!signal?.aborted)processingError=new Error(stderr||'Route process ended without all saved results');
        return processingError?reject(processingError):resolve();
      },reject);});
    });
  } finally {await lease?.release();await onWorker(null);}
}

export async function runRouteBatches(queries,collect=spawnRoute,{mode='headless',intervalMs=60000,dateSearchIntervalMs=10000,
  signal,onUpdate=async()=>{},onEvent=async()=>{},onWorker=async()=>{},wait=delay}={}) {
  if(!Array.isArray(queries)||!queries.length||queries.length>54||new Set(queries.map(key)).size!==queries.length)throw new Error('Unique route dates required');
  const tasks=queries.map(query=>({query:{...query},status:'queued',fares:[],attempt:0}));
  const groups=new Map();for(const task of tasks){const route=`${task.query.origin}:${task.query.destination}`;if(!groups.has(route))groups.set(route,[]);groups.get(route).push(task);}
  let stopReason=null,lastStarted=0;
  for(const group of groups.values()){
    if(stopReason||signal?.aborted)break;
    if(lastStarted)await wait(Math.max(0,lastStarted+intervalMs-Date.now()),signal);
    if(signal?.aborted)break;
    group.sort((a,b)=>a.query.travelDate.localeCompare(b.query.travelDate));
    // Reservation alone must not count a later date as submitted.
    for(const task of group)task.status='running';await onUpdate(tasks);lastStarted=Date.now();
    const find=q=>group.find(t=>key(t.query)===key(q));
    try{
      await collect(group.map(t=>t.query),{mode,signal,minIntervalMs:dateSearchIntervalMs,onWorker,
        onEvent:async event=>{const task=find(event.query);if(!task||task.status!=='running')return;task.stage=event.stage;task.attempt=1;await onEvent(event);await onUpdate(tasks);},
        onResult:async result=>{const task=result?.query&&find(result.query);if(!task||task.status!=='running')throw new Error('Unexpected route result query');
          if(!['ok','empty','failed','blocked','interrupted','skipped'].includes(result.status))throw new Error('Invalid route result status');
          if(['ok','empty'].includes(result.status)&&(result.evidenceVerified!==true||!Array.isArray(result.fares)||(result.status==='ok'?!result.fares.length:result.fares.length!==0)))throw new Error('Route result lacks verified fare evidence');
          Object.assign(task,result,{query:task.query});
          if(result.status==='skipped'){delete task.stage;task.attempt=0;}
          if(denial.has(result.cause?.code))stopReason=result.cause.code;
          await onUpdate(tasks);}});
    }catch(error){const task=group.find(t=>t.status==='running');if(task)Object.assign(task,{status:'failed',fares:[],cause:{code:'WORKER_ERROR',detail:error.message}});}
    for(const task of group.filter(t=>t.status==='running')) {
      if(!task.stage&&!task.attempt)Object.assign(task,{status:'skipped',fares:[],cause:{code:signal?.aborted?'USER_STOP':'BATCH_STOPPED',detail:`Not submitted after ${signal?.aborted?'USER_STOP':'WORKER_ERROR'}`}});
      else Object.assign(task,{status:signal?.aborted?'interrupted':'failed',fares:[],cause:{code:signal?.aborted?'USER_STOP':'WORKER_ERROR',detail:'Route process ended without a saved result'}});
    }
    await onUpdate(tasks);
  }
  if(signal?.aborted)stopReason='USER_STOP';
  for(const task of tasks.filter(t=>t.status==='queued'))Object.assign(task,{status:'skipped',cause:{code:stopReason==='USER_STOP'?'USER_STOP':'BATCH_STOPPED',detail:`Not submitted after ${stopReason}`}});
  await onUpdate(tasks);
  return {status:stopReason==='USER_STOP'?'cancelled':stopReason?'blocked':tasks.every(t=>['ok','empty'].includes(t.status))?'complete':'partial',stopReason,tasks};
}
