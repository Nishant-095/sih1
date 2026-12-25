// These lifecycle additions apply to four collectors; IndiGo retains its original implementation.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {chromium} from '../../airindia-express-collector/node_modules/playwright/index.mjs';
import {launchBrowser as airIndia} from '../../airindia-collector/src/collect.mjs';
import {launchBrowser as express} from '../../airindia-express-collector/src/collect.mjs';
import {launchBrowser as akasa} from '../../akasa-collector/src/collect.mjs';
import {launchBrowser as spicejet} from '../../spicejet-collector/src/chrome-session.mjs';
import {openChromeSession} from '../../indigo-collector/src/chrome-session.mjs';
if(process.env.PANEL_BROWSER_EXECUTABLE){
 for(const key of ['AIRINDIA_CHROME_PATH','AIX_CHROME_PATH','AKASA_CHROME_PATH','INDIGO_CHROME_PATH','SPICEJET_CHROME_PATH'])process.env[key]=process.env.PANEL_BROWSER_EXECUTABLE;
}
const mode=process.argv.includes('--headless')?'headless':'headed';
const root=path.resolve('central-panel/var/tab-review',mode);await fs.mkdir(root,{recursive:true,mode:0o700});
// Give each review its own disposable profiles; do not reuse a live scraper's
// session or leave a new set of cached test tabs on disk after a passing run.
const profiles=await fs.mkdtemp(path.join(root,'profiles-'));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const report=[];
async function browserPids(profile){
 const pids=[];
 for(const name of await fs.readdir('/proc')){
  if(!/^\d+$/.test(name))continue;
  try{
   const cmd=await fs.readFile('/proc/'+name+'/cmdline','utf8');
   const exe=await fs.readlink('/proc/'+name+'/exe');
   if(['brave','chrome','chromium'].includes(path.basename(exe))&&cmd.includes('--user-data-dir='+profile)&&!/(?:\0|\s)--type=/.test(cmd))pids.push(Number(name));
  }catch{}
 }
 return pids;
}
async function closed(pids){
 for(let n=0;n<60;n++){
  const active=[];
  for(const pid of pids){try{const stat=await fs.readFile('/proc/'+pid+'/stat','utf8');if(stat.split(') ').at(-1).split(' ')[0]!=='Z')active.push(pid);}catch{}}
  if(!active.length)return;
  await sleep(100);
 }
 throw Error('Owned test browser did not exit: '+pids);
}
try { for(const source of ['airindia','airindia-express','akasa','spicejet']){
 const {newSearchPage,keepOnlySearchPage}=await import(`../../${source}-collector/src/browser-tabs.mjs`);
 const {tryBrowserLease}=await import(`../../${source}-collector/src/browser-admission.mjs`);
 const profile=path.join(profiles,source+'-profile');await fs.mkdir(profile,{recursive:true,mode:0o700});
 let lease;
 const launch=async()=>{
  while(!(lease=await tryBrowserLease()))await sleep(500);
  await lease.attach(process.pid);
  try { return await launchSession(); }
  catch(error){await lease.release();lease=null;throw error;}
 };
 const launchSession=async()=>{
  if(source==='airindia')return airIndia({profile},{browser:'chrome',mode,externalChrome:true,userAgentProfile:'native'});
  if(source==='airindia-express')return express(profile,{browser:'chrome',mode,browserLauncher:'cdp',userAgentProfile:'native'});
  if(source==='akasa'){
   return akasa(profile,{mode});
  }
  if(source==='spicejet')return spicejet(profile,{browser:'chrome',mode,browserLauncher:'cdp',userAgentProfile:'native'});
  const chrome=await openChromeSession({profile,headless:mode==='headless'});
  const browser=await chromium.connectOverCDP('http://127.0.0.1:'+chrome.port);
  return {context:browser.contexts()[0],close:async()=>{await chrome.close();await browser.close().catch(()=>{});}};
 };
 let session;
 try{
  session=await launch();
  await session.context.addCookies([{name:'tab_review_cookie',value:'preserved',domain:'127.0.0.1',path:'/',expires:Math.floor(Date.now()/1000)+86400}]);
  for(let n=0;n<5;n++)await session.context.newPage();
  const seeded=session.context.pages().length;const seedPids=await browserPids(profile);
  await session.close();session=null;await closed(seedPids);await lease.release();lease=null;
  const filename=path.join(profile,'Default','Preferences');const prefs=JSON.parse(await fs.readFile(filename,'utf8'));prefs.session={...prefs.session,restore_on_startup:1};await fs.writeFile(filename,JSON.stringify(prefs));
  for(let query=1;query<=3;query++){
   session=await launch();
   const before=session.context.pages().length;
   const page=await newSearchPage(session.context);await page.goto('data:text/html,<title>Scraper tab check</title><h1>Route and date '+query+'</h1>');
   await sleep(300);assert.equal(session.context.pages().length,1,'Restored tabs leaked into query '+query);
   const lateBlanks=[];for(let n=0;n<5;n++)lateBlanks.push(await session.context.newPage());
   const popupReady=page.waitForEvent('popup');
   await page.evaluate(()=>window.open('about:blank','_blank'));
   const popup=await popupReady;
   const deadline=Date.now()+4000;
   while(lateBlanks.some(candidate=>!candidate.isClosed())&&Date.now()<deadline)await sleep(50);
   assert.ok(lateBlanks.every(candidate=>candidate.isClosed()),'Delayed blank tabs must close automatically');
   assert.equal(page.isClosed(),false);assert.equal(popup.isClosed(),false,'Booking popup must remain available');
   assert.equal(session.context.pages().length,2);
   await keepOnlySearchPage(session.context,popup);
   assert.equal(page.isClosed(),true);assert.equal(session.context.pages().length,1);
   assert.ok((await session.context.cookies('http://127.0.0.1/')).some(c=>c.name==='tab_review_cookie'&&c.value==='preserved'));
   const pids=await browserPids(profile);assert.ok(pids.length);
   await Promise.all([session.close(),session.close()]);session=null;await closed(pids);await lease.release();lease=null;
   const item={source,mode,query,seeded_tabs:seeded,restored_tabs_before_cleanup:before,late_blank_tabs_closed:5,booking_popup_preserved:true,tabs_after_cleanup:1,cookie_preserved:true,browser_closed:true};
   report.push(item);console.log(JSON.stringify(item));
  }
 }finally{
  const pids=await browserPids(profile);
  await session?.close();await closed(pids);await lease?.release();lease=null;
  await fs.rm(profile,{recursive:true,force:true});
 }
} } finally { await fs.rmdir(profiles).catch(()=>{}); }
await fs.writeFile(path.join(root,'report.json'),JSON.stringify(report,null,2),{mode:0o600});
console.log('All repeated '+mode+' browser tab checks passed; every test browser closed.');
