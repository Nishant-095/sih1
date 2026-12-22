import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {removeFinishedProfile} from '../src/profile-cleanup.mjs';
import {JobManager} from '../src/web-jobs.mjs';

async function fixture(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'airindia-cleanup-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const proc=path.join(root,'proc');await fs.mkdir(proc);
  const profile=path.join(root,'.session','dashboard-headless','saved-job','001');
  await fs.mkdir(profile,{recursive:true});await fs.writeFile(path.join(profile,'Cookies'),'temporary');
  const persistent=path.join(root,'.session','headed');await fs.mkdir(persistent);
  await fs.writeFile(path.join(persistent,'Cookies'),'keep session');
  const evidence=path.join(root,'web-runs','saved-job','result.json');
  await fs.mkdir(path.dirname(evidence),{recursive:true});await fs.writeFile(evidence,'saved fare evidence');
  return {root,proc,profile,persistent,evidence};
}

test('removes only the finished disposable profile and preserves fare evidence and reusable cookies',async t=>{
  const f=await fixture(t);
  assert.deepEqual(await removeFinishedProfile(f.root,'saved-job','001',{processRoot:f.proc}),{removed:true});
  await assert.rejects(fs.access(f.profile));
  assert.equal(await fs.readFile(f.evidence,'utf8'),'saved fare evidence');
  assert.equal(await fs.readFile(path.join(f.persistent,'Cookies'),'utf8'),'keep session');
});

test('a live browser using the profile prevents deletion',async t=>{
  const f=await fixture(t);await fs.mkdir(path.join(f.proc,'123'));
  await fs.writeFile(path.join(f.proc,'123','cmdline'),`chrome\0--user-data-dir=${f.profile}\0--headless`);
  assert.deepEqual(await removeFinishedProfile(f.root,'saved-job','001',{processRoot:f.proc}),{removed:false,reason:'in_use'});
  assert.equal(await fs.readFile(path.join(f.profile,'Cookies'),'utf8'),'temporary');
});

test('an unavailable ownership check, unsafe identifiers and symlinks cannot delete data',async t=>{
  const f=await fixture(t);
  assert.equal((await removeFinishedProfile(f.root,'saved-job','001',{processRoot:path.join(f.root,'missing')})).reason,'process_check_unavailable');
  await assert.rejects(removeFinishedProfile(f.root,'../headed','001',{processRoot:f.proc}),/Invalid/);
  await fs.rm(f.profile,{recursive:true});await fs.symlink(f.persistent,f.profile);
  assert.equal((await removeFinishedProfile(f.root,'saved-job','001',{processRoot:f.proc})).reason,'unsafe_path');
  assert.equal(await fs.readFile(path.join(f.persistent,'Cookies'),'utf8'),'keep session');
});

test('real process ownership blocks cleanup until that process exits', {skip:process.platform!=='linux'}, async t=>{
  const f=await fixture(t);
  const owner=spawn(process.execPath,['-e','setInterval(()=>{},1000)','--',f.profile],{stdio:'ignore'});
  try {
    await once(owner,'spawn');
    assert.equal((await removeFinishedProfile(f.root,'saved-job','001')).reason,'in_use');
    const exited=once(owner,'exit');owner.kill('SIGTERM');await exited;
    assert.deepEqual(await removeFinishedProfile(f.root,'saved-job','001'),{removed:true});
  }finally{if(owner.exitCode===null&&owner.signalCode===null)owner.kill('SIGKILL');}
});

for (const scenario of ['headless','headed','cleanup-error']) test(`job completion preserves verified fares during ${scenario} cleanup`,async t=>{
  const f=await fixture(t);
  const previous=process.env.AIRINDIA_PROXY_SERVER;delete process.env.AIRINDIA_PROXY_SERVER;
  t.after(()=>{if(previous===undefined)delete process.env.AIRINDIA_PROXY_SERVER;else process.env.AIRINDIA_PROXY_SERVER=previous;});
  let child,profile,verified=false;
  const manager=new JobManager({root:path.join(f.root,'jobs'),packageRoot:f.root,minLaunchGapMs:0,
    spawnWorker:(_command,args)=>{
      profile=args[args.indexOf('--profile')+1];
      child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();
      child.output=args[args.indexOf('--output')+1];
      child.kill=()=>child.emit('close',null,'SIGTERM');return child;
    },
    verifySavedSearch:async()=>{
      assert.equal(await fs.readFile(path.join(profile,'Cookies'),'utf8'),'keep until verification');
      verified=true;return {ok:true,errors:[]};
    },
    discardProfile:async(...args)=>{
      assert.equal(verified,true);
      if(scenario==='cleanup-error')throw Error('read-only filesystem');
      return removeFinishedProfile(...args,{processRoot:f.proc});
    }});
  try {
    const run=await manager.create({routes:['DEL-BOM'],offsets:[1],concurrency:1,
      browserMode:scenario==='headed'?'headed':'headless'});
    for(let n=0;!child&&n<200;n++)await new Promise(resolve=>setTimeout(resolve,5));
    assert.ok(child);await fs.mkdir(profile,{recursive:true});
    await fs.writeFile(path.join(profile,'Cookies'),'keep until verification');
    const query=run.tasks[0];const saved=path.join(child.output,'saved-result');
    const directory=path.join(saved,`01-DEL-BOM-${query.travelDate}`);await fs.mkdir(directory,{recursive:true});
    const result={status:'ok',fares:[{flight:'AI 123',price:{displayedTotal:1000}}],
      collectedAt:new Date().toISOString(),expectedJourneys:1,
      evidence:{resultScreenshot:'result.png',resultPage:'result.html',airlineResponse:'response.json'}};
    const contents=JSON.stringify(result);await fs.writeFile(path.join(directory,'result.json'),contents);
    child.stdout.write(`RUN_DIR=${saved}\n`);child.emit('close',0,null);
    let snapshot;
    for(let n=0;n<200;n++){
      snapshot=await manager.get(run.id);if(snapshot.status==='complete')break;
      await new Promise(resolve=>setTimeout(resolve,5));
    }
    assert.equal(snapshot.status,'complete');assert.equal(snapshot.tasks[0].status,'ok');
    assert.equal(snapshot.tasks[0].fares.length,1);assert.equal(verified,true);
    assert.equal(await fs.readFile(path.join(directory,'result.json'),'utf8'),contents);
    if(scenario==='headless')await assert.rejects(fs.access(profile));
    else assert.equal(await fs.readFile(path.join(profile,'Cookies'),'utf8'),'keep until verification');
  }finally{await manager.close();}
});
