import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { launchBrowser, parseArgs, selectAirport, dismissCookieNotice } from '../src/collect.mjs';
import { tryBrowserLease } from '../src/browser-admission.mjs';

test('real native-headless DOM selects the deployed option-BOM picker and legacy option IDs',
  {skip:process.env.AKASA_BROWSER_TESTS!=='1'},async()=>{
    const profile=await fs.mkdtemp(path.join(os.tmpdir(),'akasa-picker-fixture-'));
    let lease,session;
    try {
      const deadline=Date.now()+60000;
      while(!(lease=await tryBrowserLease())) {
        if(Date.now()>deadline)throw new Error('No shared browser slot available for local fixture');
        await new Promise(r=>setTimeout(r,250));
      }
      await lease.attach(process.pid);
      session=await launchBrowser(profile,{mode:'headless'});
      assert.match(session.processEvidence.observedHeadlessArgument,/^--headless/);
      const page=await session.context.newPage();
      await page.setContent(`<html><body><div id="app" aria-hidden="true">Booking form</div>
        <div class="ReactModal__Content" aria-labelledby="cookieNotice"><p id="cookieNotice">Cookie notice</p>
        <button name="Close" aria-label="Close" onclick="document.querySelector('#app').removeAttribute('aria-hidden');this.parentElement.remove()">Close</button></div></body></html>`);
      assert.equal(await dismissCookieNotice(page),true);
      assert.equal(await page.locator('#app').getAttribute('aria-hidden'),null);
      assert.equal(await dismissCookieNotice(page),false);
      for(const modern of [true,false]) {
        // Current official markup: aria-controls=from-listbox and
        // li#option-BOM[role=option]; the previous deployment used li#BOM.
        await page.setContent(`<html><body><input name="From" role="combobox" aria-expanded="false">
          <div id="popup"></div><script>
          (()=>{const input=document.querySelector('input'),popup=document.querySelector('#popup');let closing;
          input.oninput=()=>{${modern?"clearTimeout(closing);closing=setTimeout(()=>{input.setAttribute('aria-expanded','false');popup.innerHTML='';},250);":''}};
          input.onclick=()=>{input.setAttribute('aria-expanded','true');popup.innerHTML='<ul id="from-listbox" role="listbox"><li id="${modern?'option-BOM':'BOM'}" ${modern?'role="option" aria-selected="false" tabindex="0"':''}><div><span>BOM</span></div><div><p>Mumbai</p><p>Chhatrapati Shivaji Maharaj International Airport</p></div></li></ul>';popup.querySelector('li').onclick=()=>{clearTimeout(closing);input.value='Mumbai (BOM)';input.setAttribute('aria-expanded','false');popup.innerHTML='';};};
          })();</script></body></html>`);
        await selectAirport(page,'From','BOM',0);
        assert.equal(await page.locator('input[name="From"]').inputValue(),'Mumbai (BOM)');
      }
    } finally {
      await session?.close();
      const pid=session?.processEvidence?.pid;
      if(pid) {
        let alive=false;try{const state=(await fs.readFile(`/proc/${pid}/stat`,'utf8')).split(')')[1].trim().split(/\s+/)[0];alive=state!=='Z';}catch{}
        assert.equal(alive,false,'Fixture-owned Chrome must exit before profile cleanup');
      }
      await lease?.release();await fs.rm(profile,{recursive:true,force:true});
    }
  });

test('virtual display launches from CLI defaults and omitted browser options, then closes both owned processes',
  {skip:process.env.AKASA_BROWSER_TESTS!=='1',timeout:180000},async()=>{
    const profileRoot=await fs.mkdtemp(path.join(os.tmpdir(),'akasa-background-defaults-'));
    let lease;
    const alive=async pid=>{
      if(!pid)return false;
      try{return (await fs.readFile(`/proc/${pid}/stat`,'utf8')).split(')')[1].trim().split(/\s+/)[0]!=='Z';}
      catch{return false;}
    };
    try {
      const deadline=Date.now()+120000;
      while(!(lease=await tryBrowserLease())) {
        if(Date.now()>deadline)throw new Error('No shared browser slot available for virtual-display fixture');
        await new Promise(r=>setTimeout(r,250));
      }
      await lease.attach(process.pid);
      const parsed=parseArgs(['--search','DEL:BOM:2027-01-12','--background']);
      // Do not inject browser:'chrome': the dashboard launches this parser.
      for(const [name,options] of [['cli',parsed],['omitted',{mode:'background'}]]) {
        let session;
        try {
          session=await launchBrowser(path.join(profileRoot,name),options);
          assert.equal(session.processEvidence.observedHeadlessArgument,null);
          assert.equal(session.virtualDisplay.evidence.driver,'Xvfb');
          assert.equal(session.virtualDisplay.evidence.owned,true);
          const page=await session.context.newPage();
          await page.setContent('<canvas id="test" width="2" height="2"></canvas>');
          assert.deepEqual(await page.locator('#test').evaluate(canvas=>{
            const context=canvas.getContext('2d');context.fillStyle='rgb(10,20,30)';context.fillRect(0,0,2,2);
            return [...context.getImageData(0,0,1,1).data];
          }),[10,20,30,255]);
        } finally {
          await session?.close();
          if(session) {
            assert.equal(await alive(session.processEvidence.pid),false,'Owned Chrome must exit');
            assert.equal(await alive(session.virtualDisplay.pid),false,'Owned Xvfb must exit');
            assert.ok(session.virtualDisplay.evidence.closedAt);
          }
        }
      }
    } finally {
      await lease?.release();
      await fs.rm(profileRoot,{recursive:true,force:true});
    }
  });
