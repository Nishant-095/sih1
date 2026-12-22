import fs from 'node:fs/promises';
import path from 'node:path';

// A short, owner-scoped deployment barrier. Already-started searches finish;
// new bridge processes wait before acquiring a browser or starting an attempt.
export async function waitForHandoff({file, workerPid=process.ppid, pid=process.pid,
  parent=()=>process.ppid, now=Date.now, read=fs.readFile, write=fs.writeFile,
  mkdir=fs.mkdir, sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),
  alive=owner=>{try{process.kill(owner,0);return true;}catch{return false;}},
  onWait=()=>{}}) {
  let announced=false;
  for (;;) {
    if(parent()!==workerPid)return false;
    let marker;
    try { marker=JSON.parse(await read(file,'utf8')); } catch {return parent()===workerPid;}
    if(parent()!==workerPid)return false;
    if (marker.workerPid!==workerPid || !Number.isSafeInteger(marker.ownerPid) ||
        marker.ownerPid<=0 || !Number.isFinite(marker.expiresAt) ||
        marker.expiresAt<=now() || !alive(marker.ownerPid)) return true;
    if(!announced){
      const directory=path.join(path.dirname(file),'handoff-acks');
      await mkdir(directory,{recursive:true,mode:0o700});
      await write(path.join(directory,`${pid}.json`),JSON.stringify({pid,workerPid}),{mode:0o600});
      await onWait();announced=true;
    }
    await sleep(50);
  }
}
