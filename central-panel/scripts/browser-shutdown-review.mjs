// These lifecycle additions apply to four collectors; IndiGo retains its original implementation.
// Exercise real installed browsers; use only disposable collector test profiles.
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import assert from 'node:assert/strict';
import {chromium} from '../../airindia-express-collector/node_modules/playwright/index.mjs';

const root=path.resolve('central-panel/var/tab-review/shutdown');
await fs.mkdir(root,{recursive:true,mode:0o700});
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function ownedBrowsers(profile) {
 const browsers=[];
 for(const pid of await fs.readdir('/proc')) {
  if(!/^\d+$/.test(pid))continue;
  try {
   const cmd=await fs.readFile('/proc/'+pid+'/cmdline','utf8');
   const exe=await fs.readlink('/proc/'+pid+'/exe');
   if(/^(brave|chrome|chromium)$/.test(path.basename(exe))&&
      cmd.includes('--user-data-dir='+profile)&&!/(?:\0|\s)--type=/.test(cmd))browsers.push(Number(pid));
  } catch {}
 }
 return browsers;
}
async function exited(pids) {
 for(let n=0;n<100;n++) {
  const live=[];
  for(const pid of pids)try {
   const stat=await fs.readFile('/proc/'+pid+'/stat','utf8');
   if(stat.slice(stat.lastIndexOf(')')+2).split(' ')[0]!=='Z')live.push(pid);
  }catch{}
  if(!live.length)return;
  await sleep(100);
 }
 throw Error('Browser survived shutdown: '+pids);
}
const report=[];
for(const source of ['airindia','airindia-express','akasa','spicejet']) {
 for(const signal of source==='indigo'?['launcher-exit']:['SIGTERM','SIGINT']) {
  const profile=path.join(root,source+'-'+signal);
  const module=pathToFileURL(path.resolve(source+'-collector/src/'+(['indigo','akasa','spicejet'].includes(source)?'chrome-session.mjs':'collect.mjs'))).href;
  const code=source==='indigo'?
   `import {openChromeSession} from ${JSON.stringify(module)};
    const session=await openChromeSession({profile:process.argv[1],headless:true});
    console.log(JSON.stringify({launcher:session.pid}));
    process.stdin.once('data',async()=>{await session.close();process.stdin.destroy();});`:
   `import {launchBrowser} from ${JSON.stringify(module)};
    const options={browser:'chrome',mode:'headless',externalChrome:true,browserLauncher:'cdp',userAgentProfile:'native'};
    const session=await launchBrowser(${source==='airindia'?'{profile:process.argv[1]}':'process.argv[1]'},options);
    for(let n=0;n<6;n++)await session.context.newPage();
    console.log(JSON.stringify({launcher:session.processEvidence.pid}));
    setInterval(()=>{},1000);`;
  const env={...process.env};
  for(const key of ['DISPLAY','WAYLAND_DISPLAY','XAUTHORITY'])delete env[key];
  for(const key of ['AIRINDIA_CHROME_PATH','AIX_CHROME_PATH','AKASA_CHROME_PATH','SPICEJET_CHROME_PATH','INDIGO_CHROME_PATH'])env[key]=process.env.PANEL_BROWSER_EXECUTABLE||'/snap/bin/brave';
  const release=path.join(profile,'release-launcher');
  if(source==='indigo') {
   await fs.mkdir(profile,{recursive:true});await fs.rm(release,{force:true});
   const wrapper=path.join(profile,'test-launcher.mjs');
   const program=`#!${process.execPath}\nimport {spawn,spawnSync} from 'node:child_process';import fs from 'node:fs';
    if(process.argv.includes('--version')){const result=spawnSync(${JSON.stringify(env.INDIGO_CHROME_PATH)},['--version'],{stdio:'inherit'});process.exit(result.status??1);}
    spawn(${JSON.stringify(env.INDIGO_CHROME_PATH)},process.argv.slice(2),{stdio:'ignore'});
    setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)}))process.exit(0);},50);`;
   await fs.writeFile(wrapper,program,{mode:0o700});env.INDIGO_CHROME_PATH=wrapper;
  }
  const child=spawn(process.execPath,['--input-type=module','-e',code,profile],{env,stdio:['pipe','pipe','pipe']});
  const finished=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
  let pids=[];
  try {
   let errors='';child.stderr.on('data',chunk=>errors=(errors+chunk).slice(-2000));
   const ready=await new Promise((resolve,reject)=>{
    let data='';const timer=setTimeout(()=>reject(Error('Browser startup timed out: '+errors)),25000);
    child.stdout.on('data',chunk=>{data+=chunk;if(data.includes('\n')){clearTimeout(timer);try{resolve(JSON.parse(data.split('\n')[0]));}catch(error){reject(error);}}});
    child.once('exit',code=>{clearTimeout(timer);reject(Error('Browser owner exited before ready: '+code+' '+errors));});
   });
   pids=await ownedBrowsers(profile);assert.ok(pids.length,'Actual browser process must be observed');
   if(signal==='launcher-exit') {
    await fs.writeFile(release,'release');
    await exited([ready.launcher]);
    child.stdin.end('close');
   }else child.kill(signal);
   const outcome=await Promise.race([finished,sleep(12000).then(()=>{throw Error('Browser owner did not exit');})]);
   assert.equal(outcome.code,signal==='SIGTERM'?143:signal==='SIGINT'?130:0);
   await exited(pids);
   const item={source,mode:'headless',stop:signal,actual_browser_pids:pids,browser_closed:true};
   report.push(item);console.log(JSON.stringify(item));
  } finally {
   if(source==='indigo')try {
    const port=Number((await fs.readFile(path.join(profile,'.indigo-cdp-port'),'utf8')).trim());
    const browser=await chromium.connectOverCDP('http://127.0.0.1:'+port,{timeout:1000});
    try{await (await browser.newBrowserCDPSession()).send('Browser.close');}finally{await browser.close().catch(()=>{});}
   }catch{}
   if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
   for(const pid of await ownedBrowsers(profile))try{process.kill(pid,'SIGTERM');}catch{}
  }
 }
}
await fs.writeFile(path.join(root,'report.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});
console.log('Every interrupted test browser exited, including after its launcher had exited.');
