import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {collectAllRows} from '../src/collect.mjs';

test('a fatal interruption after a verified row checkpoints the exact missing inventory', async t => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'indigo-partial-inventory-'));
  const browser=await chromium.launch({headless:true});
  t.after(async()=>{await browser.close();await fs.rm(root,{recursive:true,force:true});});
  const page=await browser.newPage();
  const row=key=>`<div role="row" data-journey-key="${key}" aria-label="fare starts at ₹6,147">
    <span class="flight-number">6E 353</span>
    <div class="details-wrapper__flight-departure"><span class="city-text">DEL</span><span class="time">03:00</span></div>
    <div class="details-wrapper__flight-arrival"><span class="city-text">BOM</span><span class="time">05:00</span></div>
    <div class="economy-class-item"><span class="fare-category-chip">Economy</span><span class="selected-fare__fare-price">₹6,147</span></div></div>`;
  await page.setContent(row('first')+row('second'));
  const offer={flights:['6E 353'],offers:[{cabin:'Economy',currency:'INR',base:4700,taxesAndFees:1447,total:6147}]};
  const fares=new Map([['first',offer],['second',offer]]);
  const result={fares:[],errors:[]};
  const persist=()=>fs.writeFile(path.join(root,'checkpoint.json'),JSON.stringify(result));
  const log=async event=>{if(event==='fare')throw new Error('interrupted after the first row');};
  await assert.rejects(collectAllRows(page,{origin:'DEL',destination:'BOM',travelDate:'2026-11-28'},
    root,log,[],0,result,fares,{file:'flight-search-attempt-2.json',sha256:'source-hash'},
    {html:'results-attempt-2.html',screenshot:'results-attempt-2.png'},persist),/interrupted after the first row/);
  const saved=JSON.parse(await fs.readFile(path.join(root,'checkpoint.json'),'utf8'));
  assert.equal(saved.fares.length,1);
  assert.equal(saved.coverage.captured,1);
  assert.deepEqual(saved.coverage.missingJourneyKeys,['second']);
  assert.equal(saved.coverage.complete,false);
  assert.equal(saved.coverage.responseFile,'flight-search-attempt-2.json');
});
