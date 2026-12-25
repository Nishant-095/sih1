import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const panel=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const output=await fs.mkdtemp(path.join(os.tmpdir(),'apix-adapter-smoke-'));
// A large last record used to be truncated by process.exit before pipe drain.
const history=path.join(output,'large-history');await fs.mkdir(history);
const padding='evidence\u2028detail'.repeat(30000);
await fs.writeFile(path.join(history,'result.json'),JSON.stringify({status:'failed',
 query:{origin:'DEL',destination:'BOM',travelDate:'2020-11-27'},diagnosticDetail:padding}));
const verifier=spawn(process.execPath,[path.join(panel,'bridge/collector.mjs')],{stdio:['pipe','pipe','pipe']});
verifier.stdout.setEncoding('utf8');verifier.stderr.resume();
let verifiedOutput='';verifier.stdout.on('data',d=>verifiedOutput+=d);
verifier.stdin.end(JSON.stringify({action:'verify',source:'airindia',directories:[history]})+'\n');
const verifyCode=await new Promise((resolve,reject)=>{verifier.on('close',resolve);verifier.on('error',reject);});
const saved=JSON.parse(verifiedOutput.trim());
if(verifyCode!==0||saved.result?.diagnosticDetail!==padding||saved.report?.ok!==false)throw new Error('Historical evidence record was truncated or misclassified');
console.log('Historical verifier: large Unicode record preserved completely; failed evidence stays rejected');
const day=new Date();day.setUTCDate(day.getUTCDate()+7);const travelDate=day.toISOString().slice(0,10);
for(const source of ['airindia','express','akasa','indigo','spicejet']){
 const env={...process.env};delete env.DISPLAY;delete env.WAYLAND_DISPLAY;
 for(const key of ['AIRINDIA_CHROME_PATH','AIX_CHROME_PATH','AKASA_CHROME_PATH','INDIGO_CHROME_PATH','SPICEJET_CHROME_PATH'])env[key]=path.join(output,'intentionally-missing-chrome');
 const child=spawn(process.execPath,[path.join(panel,'bridge/collector.mjs')],{env,stdio:['pipe','pipe','pipe']});
 child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
 let stdout='',stderr='';child.stdout.on('data',d=>stdout+=d);child.stderr.on('data',d=>stderr+=d);
 child.stdin.end(JSON.stringify({source,mode:'headless',concurrency:1,output:path.join(output,source),tasks:[{origin:'DEL',destination:'BOM',travelDate,offset:7}]})+'\n');
 const timer=setTimeout(()=>child.kill('SIGTERM'),90000);
 const code=await new Promise(resolve=>child.on('close',resolve));clearTimeout(timer);
 const snapshots=stdout.trim().split('\n').flatMap(line=>{try{const p=JSON.parse(line);return p.type==='snapshot'?[p]:[];}catch{return[];}});
 const last=snapshots.at(-1),task=last?.tasks?.[0];
 if(!last||!['partial','blocked','cancelled','complete'].includes(last.status)||task?.travelDate!==travelDate||task?.fares?.length||task?.evidenceVerified===true)throw new Error(source+': protocol failure: '+stderr+' '+stdout.slice(-3000));
 console.log(source+': exact T+7 retained; native-headless plan ended safely without fares ('+task.status+', '+task.cause?.code+')');
 await fs.writeFile(path.join(output,source+'.json'),JSON.stringify({code,last},null,2));
}
console.log('Adapter protocol evidence: '+output);
