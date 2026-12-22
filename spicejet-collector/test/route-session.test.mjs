import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {chromeExecutable} from '../src/browser-path.mjs';
import {collectRoute} from '../src/session-collector.mjs';
import {verifyRun} from '../src/verify.mjs';
import {runRouteBatches,spawnRoute} from '../src/route-batch.mjs';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {backgroundDisplay} from '../src/background-display.mjs';

const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const dates=[1,7,15,30,45].map(offset=>new Date(new Date(`${today}T00:00:00Z`).getTime()+offset*86400000).toISOString().slice(0,10));
const queries=dates.map(travelDate=>({origin:'DEL',destination:'BOM',travelDate}));
const fixture=`<html><head><meta charset="utf-8"></head><body><main id="app"></main><script>
let date='',edits=0;window.searches=[];
const fmt=d=>new Intl.DateTimeFormat('en-GB',{timeZone:'UTC',day:'numeric',month:'short',year:'numeric'}).format(new Date(d+'T00:00:00Z'));
function form(){document.querySelector('#app').innerHTML='<input type="text" value="Delhi (DEL)"><input type="text" value="Mumbai (BOM)"><div id="departure">Departure Date</div><div data-testid="departure-date-dropdown-label-test-id">'+(date?fmt(date):'Select date')+'</div><div id="calendar"></div><button data-testid="home-page-flight-cta">Search</button>';
let now=new Date('${today}T00:00:00Z');for(let m=0;m<3;m++){let base=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()+m,1));for(let day=1;day<=new Date(Date.UTC(base.getUTCFullYear(),base.getUTCMonth()+1,0)).getUTCDate();day++){let d=new Date(Date.UTC(base.getUTCFullYear(),base.getUTCMonth(),day)).toISOString().slice(0,10);let b=document.createElement('button');b.dataset.testid='month-'+m+'-calendar-day-'+day;b.textContent=String(day);b.onclick=()=>{date=d;document.querySelector('[data-testid="departure-date-dropdown-label-test-id"]').textContent=fmt(d);};document.querySelector('#calendar').append(b);}}
document.querySelector('[data-testid="home-page-flight-cta"]').onclick=async()=>{window.searches.push(date);let r=await fetch('/api/v3/search/availability',{method:'POST',body:JSON.stringify({date})});let data=await r.json();if(r.status!==200)return;document.querySelector('#app').innerHTML='<div data-focusable="true" id="modify"><div>Modify Search</div></div><h1>'+fmt(date)+'</h1>'+(data.data.trips.length?'<div><div>05:40</div> DEL <div>07:55</div> BOM SG 671 ₹ '+data.testPrice+'<div><div><div><div><div><div style="width:10px;height:10px;background:red" data-testid="spicesaver-flight-select-radio-button-1"></div></div></div></div></div></div></div>':'<p>Unfortunately, there are no flights available.</p><p>Please search again with a different date.</p><button><span>Search again</span></button>');document.querySelector('#modify').onclick=()=>{edits++;window.edits=edits;form();};};}
form();</script></body></html>`;

async function runFixture({badSecond=false,blockSecond=false,minIntervalMs=0,mode='headless',fares=false,afterCollect}={}){
 const output=await fs.mkdtemp(path.join(os.tmpdir(),'spice-route-'));let homepage=0,submissions=0,closed=false,edits;
 const events=[];const controller=new AbortController();
 const fareFixture=fares?await fs.readFile(new URL('./fixtures/availability.json',import.meta.url),'utf8'):null;
 try{
 const report=await collectRoute(queries,{output,mode,profileRoot:path.join(output,'profile'),signal:controller.signal,minIntervalMs,onEvent:event=>events.push(event),
 launch:async()=>{const display=mode==='headless'?null:await backgroundDisplay({prefix:'SPICEJET'});
   const browser=await chromium.launch({headless:mode==='headless',executablePath:chromeExecutable(),...(display?{env:display.env,args:['--ozone-platform=x11']}: {})});const context=await browser.newContext();const page=await context.newPage();
   await context.route('**/*',async route=>{const u=new URL(route.request().url());
    if(u.pathname==='/'){homepage++;return route.fulfill({contentType:'text/html',body:fixture});}
    if(u.pathname==='/api/v3/search/availability'){submissions++;const {date}=route.request().postDataJSON();
      let payload={data:{trips:[],searchParams:{origin:{stationCode:'DEL'},destination:{stationCode:'BOM'},onWardDate:badSecond&&submissions===2?dates[0]:date}}};
      if(fares){payload=JSON.parse(fareFixture.replaceAll('2026-11-10',date));payload.testPrice=8405+submissions;
        for(const fare of Object.values(payload.data.faresAvailable))for(const pax of fare.passengerFares||[]){pax.fareAmount+=submissions;pax.serviceCharges[0].amount+=submissions;}}
      return route.fulfill({status:blockSecond&&submissions===2?403:200,contentType:'application/json',body:JSON.stringify(payload)});}
    return route.abort();});
   return {browser,page,display,browserSession:{close:async()=>{edits=await page.evaluate(()=>window.edits||0);await browser.close();closed=true;}},evidence:{browserMode:mode,nativeHeadless:mode==='headless',...(display?{virtualDisplayEvidence:display.evidence}: {})}};}});
 await afterCollect?.({report,output});
 const verifications=await Promise.all(report.results.filter(r=>r.runRoot).map(r=>verifyRun(r.runRoot,r.query)));
 const savedCards=await Promise.all(report.results.filter(r=>r.runRoot).map(r=>fs.readFile(path.join(r.runRoot,'cards.json'),'utf8').catch(()=>null)));
 return {report,verifications,homepage,submissions,edits,closed,events,savedCards};
 }finally{await fs.rm(output,{recursive:true,force:true});}
}

test('five dates use one real browser page, one homepage and four results edits with independent evidence',async()=>{
 const r=await runFixture();assert.equal(r.homepage,1);assert.equal(r.submissions,5);assert.equal(r.edits,4);assert.equal(r.closed,true);
 assert.deepEqual(r.report.results.map(r=>r.query.travelDate),dates);assert.ok(r.report.results.every(r=>r.status==='empty'));
 assert.equal(new Set(r.report.results.map(r=>r.runRoot)).size,5);assert.ok(r.verifications.every(r=>r.ok),JSON.stringify(r.verifications));
});

test('stale previous-date response is rejected and does not overwrite the completed date',async()=>{
 const r=await runFixture({badSecond:true});assert.equal(r.submissions,2);assert.equal(r.edits,1);assert.equal(r.closed,true);
 assert.deepEqual(r.report.results.map(r=>r.status),['empty','failed','skipped','skipped','skipped']);assert.equal(r.verifications[0].ok,true);assert.equal(r.verifications[1].ok,false);
 assert.match(r.report.results[1].cause.detail,/query mismatch/);
});

test('denial stops unsubmitted dates and closes the route browser',async()=>{
 const r=await runFixture({blockSecond:true});assert.equal(r.submissions,2);assert.equal(r.closed,true);
 assert.deepEqual(r.report.results.map(r=>r.status),['empty','blocked','skipped','skipped','skipped']);
 assert.equal(r.report.results[2].cause.detail,'Not submitted after ACCESS_DENIED');assert.equal(r.report.results[2].runRoot,undefined);
});

for(const mode of ['headless','visible','background'])test(`route scheduler reserves one route, sorts dates and retains exact-date results in ${mode}`,async()=>{
 const seen=[],snapshots=[];
 const other={origin:'BOM',destination:'DEL',travelDate:dates[0]};
 const report=await runRouteBatches([queries[2],other,queries[0],queries[1]],async(group,options)=>{
  seen.push({group,mode:options.mode,interval:options.minIntervalMs});
  for(const query of group){await options.onEvent({query,stage:'search_submitted'});await options.onResult({query,status:'empty',fares:[],evidenceVerified:true});}
 },{mode,intervalMs:0,dateSearchIntervalMs:30000,onUpdate:tasks=>snapshots.push(structuredClone(tasks))});
 assert.equal(seen.length,2);assert.deepEqual(seen[0].group.map(q=>q.travelDate),dates.slice(0,3));assert.equal(seen[0].mode,mode);assert.equal(seen[0].interval,30000);
 assert.equal(snapshots[0].filter(t=>t.status==='running'&&t.attempt===0&&!t.stage).length,3);assert.equal(report.status,'complete');assert.equal(report.tasks.length,4);
});

test('date pacing uses actual request timestamps and leaves the default at thirty seconds',async()=>{
 const r=await runFixture({minIntervalMs:400});
 const submitted=r.report.results.map(r=>Date.parse(r.submittedAt));
 assert.equal(submitted.length,5);for(let i=1;i<submitted.length;i++)assert.ok(submitted[i]-submitted[i-1]>=395,`${submitted[i]-submitted[i-1]}ms gap`);
 assert.ok(r.events.some(e=>e.stage==='search_pacing'));
});

test('route session rejects mixing different routes before launching a browser',async()=>{
 let launched=false;await assert.rejects(collectRoute([queries[0],{...queries[1],origin:'BOM',destination:'DEL'}],{launch:async()=>{launched=true;}}),/one route/);assert.equal(launched,false);
});

test('route scheduler stops on denial and never launches a second route',async()=>{
 let launches=0;const report=await runRouteBatches([queries[0],queries[1],{...queries[2],origin:'BOM',destination:'DEL'}],async(group,options)=>{
   launches++;await options.onEvent({query:group[0],stage:'search_submitted'});
   await options.onResult({query:group[0],status:'blocked',fares:[],cause:{code:'ACCESS_DENIED'}});
   await options.onResult({query:group[1],status:'skipped',fares:[],cause:{code:'BATCH_STOPPED',detail:'Not submitted after ACCESS_DENIED'}});
 },{intervalMs:0});
 assert.equal(launches,1);assert.equal(report.status,'blocked');assert.deepEqual(report.tasks.map(t=>t.status),['blocked','skipped','skipped']);assert.equal(report.tasks[1].attempt,0);assert.equal(report.tasks[1].stage,undefined);
});

for(const mode of ['headed','background'])test(`real headed browser performs five-date edits on isolated display in ${mode} mode`,async()=>{
 const r=await runFixture({mode});assert.equal(r.homepage,1);assert.equal(r.submissions,5);assert.equal(r.edits,4);assert.equal(r.closed,true);
 assert.ok(r.report.results.every(x=>x.status==='empty'&&x.browserMode===mode&&x.nativeHeadless===false));assert.ok(r.verifications.every(v=>v.ok));
});

test('five normal fare results retain distinct API dates, rendered cards and fresh prices',async()=>{
 const r=await runFixture({fares:true});assert.equal(r.homepage,1);assert.equal(r.edits,4,JSON.stringify({causes:r.report.results.map(x=>x.cause),cards:r.savedCards}));assert.equal(r.submissions,5);
 assert.ok(r.verifications.every(v=>v.ok),JSON.stringify(r.report.results.map(x=>x.cause)));
 assert.deepEqual(r.report.results.map(x=>x.fares[0].amount),[8406,8407,8408,8409,8410]);
 assert.deepEqual(r.report.results.map(x=>x.fares[0].query.travelDate),dates);
});

test('cancellation during browser startup closes the returned browser and submits nothing',async()=>{
 const output=await fs.mkdtemp(path.join(os.tmpdir(),'spice-route-stop-'));const controller=new AbortController();let closed=0,navigated=0;
 try{
  const report=await collectRoute(queries,{output,signal:controller.signal,onEvent:()=>{},launch:async()=>{
   controller.abort();await new Promise(resolve=>setTimeout(resolve,10));
   return {browser:{version:()=> 'fixture',close:async()=>{closed++;}},page:{goto:async()=>{navigated++;},content:async()=>'',screenshot:async()=>{}}};
  }});
  assert.equal(closed,1);assert.equal(navigated,0);assert.deepEqual(report.results.map(r=>r.status),['interrupted','skipped','skipped','skipped','skipped']);
 }finally{await fs.rm(output,{recursive:true,force:true});}
});

test('route child protocol forwards independently verified saved dates and dashboard evidence links',async()=>{
 await runFixture({fares:true,afterCollect:async({report,output})=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'spice-protocol-'));let released=0,argv;const results=[],workers=[];
  try{
   await fs.symlink(output,path.join(root,'runs'));
   const child=new EventEmitter();child.pid=123;child.stdout=new PassThrough();child.stderr=new PassThrough();child.kill=()=>true;
   await spawnRoute(queries,{root,onResult:r=>results.push(r),onWorker:pid=>workers.push(pid),
    acquireLease:async()=>({attach:async()=>{},release:async()=>{released++;}}),
    spawnWorker:(_command,args)=>{argv=args;setImmediate(()=>{
      child.stdout.write(report.results.map(r=>JSON.stringify({event:'search_complete',query:r.query,run:r.id})).join('\n')+'\n');child.emit('close',0,null);
    });return child;}});
   assert.equal(results.length,5);assert.ok(results.every(r=>r.verification.ok&&r.runId===r.id));
   assert.deepEqual(results.map(r=>r.query.travelDate),dates);assert.equal(argv.filter(v=>v==='--search').length,5);assert.equal(argv[argv.indexOf('--min-interval-ms')+1],'10000');
   assert.deepEqual(workers,[123,null]);assert.equal(released,1);
  }finally{await fs.rm(root,{recursive:true,force:true});}
 }});
});

test('a route process crash preserves completed dates and marks untouched dates without attempts',async()=>{
 const report=await runRouteBatches(queries,async(group,options)=>{
  await options.onEvent({query:group[0],stage:'search_submitted'});await options.onResult({query:group[0],status:'empty',fares:[],evidenceVerified:true});
  await options.onEvent({query:group[1],stage:'form_confirmed'});throw new Error('Route worker exited');
 },{intervalMs:0});
 assert.deepEqual(report.tasks.map(t=>t.status),['empty','failed','skipped','skipped','skipped']);
 assert.equal(report.tasks[1].cause.detail,'Route worker exited');
 assert.ok(report.tasks.slice(2).every(t=>t.attempt===0&&!t.stage&&t.cause.detail==='Not submitted after WORKER_ERROR'));
});
