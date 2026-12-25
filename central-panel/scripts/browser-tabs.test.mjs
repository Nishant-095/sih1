// These lifecycle additions apply to four collectors; IndiGo retains its original implementation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {setTimeout as pause} from 'node:timers/promises';

for (const source of ['airindia','airindia-express','akasa','spicejet']) {
 const {newSearchPage,keepOnlySearchPage,prepareSearchProfile}=await import(`../../${source}-collector/src/browser-tabs.mjs`);
 test(source+': disables delayed session restore without resetting profile data',async()=>{
  const profile=await fs.mkdtemp(path.join(os.tmpdir(),'scraper-tabs-'));
  try {
   await prepareSearchProfile(profile);
   await fs.mkdir(path.join(profile,'Default'));
   const prefs={session:{restore_on_startup:1,startup_urls:['https://saved.invalid/'],other:'keep'},profile:{name:'Collector'},unrelated:{keep:true}};
   await fs.writeFile(path.join(profile,'Default','Preferences'),JSON.stringify(prefs));
   await fs.writeFile(path.join(profile,'Default','Cookies'),'cookie-store');
   await prepareSearchProfile(profile);
   const saved=JSON.parse(await fs.readFile(path.join(profile,'Default','Preferences'),'utf8'));
   assert.equal(saved.session.restore_on_startup,5);
   assert.deepEqual(saved.session.startup_urls,[]);
   assert.equal(saved.session.other,'keep');
   assert.deepEqual(saved.profile,prefs.profile);assert.deepEqual(saved.unrelated,prefs.unrelated);
   assert.equal(await fs.readFile(path.join(profile,'Default','Cookies'),'utf8'),'cookie-store');
   await fs.writeFile(path.join(profile,'Default','Preferences'),'invalid-json');
   await assert.rejects(prepareSearchProfile(profile),SyntaxError);
   assert.equal(await fs.readFile(path.join(profile,'Default','Preferences'),'utf8'),'invalid-json');
  } finally { await fs.rm(profile,{recursive:true,force:true}); }
 });
 function fixture() {
  const pages=[];let exited=false;
  const context={pages:()=>pages.filter(p=>!p.isClosed()),newPage:async()=>{
   if(exited)throw Error('Browser closed because its last tab was closed');
   let closed=false;const page={isClosed:()=>closed,close:async()=>{
    closed=true;if(!context.pages().length)exited=true;
   }};pages.push(page);return page;
  }};
  return context;
 }
 test(source+': restored blank tabs and previous searches cannot accumulate',async()=>{
  const context=fixture();for(let n=0;n<6;n++)await context.newPage();
  for(let query=0;query<5;query++){
   const previous=context.pages();const page=await newSearchPage(context);
   assert.equal(context.pages().length,1);assert.equal(context.pages()[0],page);
   assert.ok(previous.every(p=>p.isClosed()));
   const popup=await context.newPage();await keepOnlySearchPage(context,popup);
   assert.equal(page.isClosed(),true);assert.deepEqual(context.pages(),[popup]);
  }
 });
 test(source+': a closed result page is replaced before stale tabs are closed',async()=>{
  const context=fixture();const page=await context.newPage();await context.newPage();await page.close();
  const replacement=await keepOnlySearchPage(context,page);
  assert.notEqual(replacement,page);assert.deepEqual(context.pages(),[replacement]);
 });
 test(source+': an unused tab that cannot close prevents another search',async()=>{
  const context=fixture();const stuck=await context.newPage();stuck.close=async()=>{throw Error('Close failed');};
  await assert.rejects(newSearchPage(context),/Close failed/);
 });
 test(source+': tabs published while stale tabs close are swept in the same search',async()=>{
  const context=fixture();const stale=await context.newPage();const close=stale.close;
  let delayed;
  stale.close=async()=>{await close();delayed=await context.newPage();};
  const current=await newSearchPage(context);
  assert.equal(delayed.isClosed(),true);assert.deepEqual(context.pages(),[current]);
 });
 test(source+': late orphan blanks close while active pages and booking popups survive',async()=>{
  const context=new EventEmitter();const pages=[];
  context.pages=()=>pages.filter(page=>!page.isClosed());
  const create=async({opener=null,url='about:blank'}={})=>{
   let closed=false;const page={isClosed:()=>closed,url:()=>url,opener:async()=>opener,
    close:async()=>{closed=true;},navigate:value=>{url=value;}};
   pages.push(page);context.emit('page',page);return page;
  };
  context.newPage=()=>create();
  try {
   const current=await newSearchPage(context);
   const orphans=await Promise.all(Array.from({length:5},()=>create()));
   const popup=await create({opener:current});
   const navigating=await create();navigating.navigate('https://booking.invalid/results');
   const deadline=Date.now()+2500;
   while(!orphans.every(page=>page.isClosed())&&Date.now()<deadline)await pause(25);
   assert.ok(orphans.every(page=>page.isClosed()),'delayed restored blanks must close without starting another search');
   assert.equal(current.isClosed(),false);assert.equal(popup.isClosed(),false);
   assert.equal(navigating.isClosed(),false);
   await keepOnlySearchPage(context,popup);
   assert.deepEqual(context.pages(),[popup]);
   for(let n=0;n<5;n++)await newSearchPage(context);
   assert.equal(context.listenerCount('page'),1,'repeated searches share one cleanup watcher');
   assert.equal(context.listenerCount('close'),1);
  }finally{context.emit('close');}
  assert.equal(context.listenerCount('page'),0);
 });
}
