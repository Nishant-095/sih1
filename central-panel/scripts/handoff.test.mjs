import test from 'node:test';
import assert from 'node:assert/strict';
import {waitForHandoff} from '../bridge/handoff.mjs';
const marker={workerPid:10,ownerPid:20,expiresAt:2000};
function options(overrides={}){return {file:'/private/service/collector-handoff.json',workerPid:10,pid:30,
 parent:()=>10,now:()=>1000,alive:()=>true,read:async()=>JSON.stringify(marker),
 mkdir:async()=>{},write:async()=>{},onWait:()=>{},...overrides};}
test('no handoff marker leaves normal collection unchanged',async()=>{
 assert.equal(await waitForHandoff(options({read:async()=>{throw new Error('missing');}})),true);
});
test('only the matching worker waits, and it resumes when marker is removed',async()=>{
 let reads=0,waits=0,writes=0;
 const result=await waitForHandoff(options({read:async()=>{if(reads++>1)throw new Error('removed');return JSON.stringify(marker);},
  sleep:async()=>{waits++;},write:async(_file,body)=>{writes++;assert.deepEqual(JSON.parse(body),{pid:30,workerPid:10});}}));
 assert.equal(result,true);assert.equal(waits,2);assert.equal(writes,1);
 assert.equal(await waitForHandoff(options({workerPid:99,parent:()=>99})),true);
});
test('an expired or abandoned barrier never strands a collector',async()=>{
 assert.equal(await waitForHandoff(options({now:()=>2001})),true);
 assert.equal(await waitForHandoff(options({alive:()=>false})),true);
});
test('a bridge whose owning worker died cannot start an orphan browser',async()=>{
 assert.equal(await waitForHandoff(options({parent:()=>1})),false);
});
test('simultaneous loss of deployment owner and worker cannot release an orphan',async()=>{
 assert.equal(await waitForHandoff(options({parent:()=>1,alive:()=>false})),false);
});
