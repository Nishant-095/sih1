import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';

// Central turns own deferred retries and must not hold a browser during backoff.
for (const folder of ['airindia-collector','airindia-express-collector','akasa-collector','indigo-collector']) {
  const {JobManager}=await import(`../../${folder}/src/web-jobs.mjs`);
  for (const searchRetries of [undefined,0]) {
    test(`${folder}: ${searchRetries === 0 ? 'central turn disables' : 'standalone retains'} collector retries in actual launch arguments`,async()=>{
      const root=await fs.mkdtemp(path.join(os.tmpdir(),'airline-turn-'));
      let args;
      const child=new EventEmitter();
      child.stdout=new PassThrough();child.stderr=new PassThrough();
      child.kill=()=>{setImmediate(()=>child.emit('close',null,'SIGTERM'));return true;};
      const manager=new JobManager({root,packageRoot:root,minLaunchGapMs:10000,completionGapMs:0,
        ...(searchRetries===0?{searchRetries}:{}),persistentWorkers:false,
        spawnWorker:(_cmd,argv)=>{args=argv;return child;}});
      try {
        const result=await manager.create({routes:['DEL-BOM'],offsets:[1],concurrency:1,browserMode:'headless'});
        const deadline=Date.now()+3000;
        while (!args && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,10));
        assert.ok(args,'collector launched');
        assert.equal(args[args.indexOf('--retries')+1],String(searchRetries ?? 1));
        assert.ok(args.includes('--headless'));
        if (['airindia-collector','airindia-express-collector'].includes(folder)) {
          assert.equal(args[args.indexOf('--min-interval-ms')+1],'10000');
          assert.equal(manager.minLaunchGapMs,10000,'source launch spacing remains separate');
        } else if(folder==='akasa-collector') {
          assert.equal(args[args.indexOf('--min-interval-ms')+1],'0');
          assert.equal(manager.minLaunchGapMs,10000,'route launch spacing is managed outside the child');
          assert.equal(args[args.indexOf('--date-search-interval-ms')+1],'10000');
        } else {assert.equal(manager.pacing.launchGapMs,10000);assert.equal(manager.pacing.completionGapMs,0);}
        await manager.cancel(result.id);
      } finally {await manager.close();await fs.rm(root,{recursive:true,force:true});}
    });
  }
}


for (const folder of ['airindia-collector','akasa-collector']) {
  const {JobManager}=await import(`../../${folder}/src/web-jobs.mjs`);
  test(`${folder}: date reservations occupy one browser slot per route`,async()=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'airline-route-slots-'));const launched=[];
    const manager=new JobManager({root,packageRoot:root,minLaunchGapMs:0,searchRetries:0,
      spawnWorker:(_cmd,args)=>{const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();
        child.kill=()=>{setImmediate(()=>child.emit('close',null,'SIGTERM'));return true;};launched.push({args,child});return child;}});
    try {
      const job=await manager.create({routes:['DEL-BOM','BOM-MAA'],offsets:[1,7],concurrency:2,browserMode:'headless'});
      const deadline=Date.now()+3000;while(launched.length<2&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
      assert.equal(launched.length,2,'two route sessions can run while each reserves two dates');
      assert.ok(launched.every(({args})=>args.filter(v=>v==='--search').length===2));
      assert.equal(new Set(launched.map(({args})=>args[args.indexOf('--search')+1].slice(0,7))).size,2);
      await manager.cancel(job.id);
      const closedBy=Date.now()+3000;while((manager.children.size||manager.jobs.get(job.id)?.status==='stopping')&&Date.now()<closedBy)await new Promise(resolve=>setTimeout(resolve,10));
      assert.equal(manager.children.size,0);
      await manager.jobs.get(job.id)?.writeChain;
    }finally{await manager.close();await fs.rm(root,{recursive:true,force:true});}
  });
}
