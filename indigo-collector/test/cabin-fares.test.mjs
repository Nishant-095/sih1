import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { chromium } from 'playwright';
import { savedCabinFares, minimumCabinOffers, classifySavedFare, matchingCabin } from '../src/cabin-fares.mjs';
import { verifiedResponseFares } from '../src/fare-response.mjs';
import { collectAllRows } from '../src/collect.mjs';

const query = { origin: 'DEL', destination: 'BOM', travelDate: '2027-01-01' };
const card = (cabin, total) => `<div class="${cabin === 'Economy' ? 'economy' : 'business'}-class-item">
  <span class="fare-category-chip">${cabin === 'Business' ? 'Stretch | Business' : cabin}</span>
  <span class="selected-fare__fare-price">₹${total}</span><span>Earn 999,999 points</span></div>`;
const row = cards => `<div role="row" data-journey-key="exact" aria-label="fare starts at ₹5,000">
  <span class="flight-number">6E 353</span>
  <div class="details-wrapper__flight-departure"><span class="city-text">DEL</span><span class="time">03:00</span></div>
  <div class="details-wrapper__flight-arrival"><span class="city-text">BOM</span><span class="time">05:00</span></div>${cards}</div>`;
const compactRow = () => row(`<div class="fare-accordion__head__flight-info-sec" role="button">
  <span>Filling Fast</span><div class="selected-fare"></div><div class="selected-fare">
  <span>Starts at</span><span class="selected-fare__fare-price">₹5,000<span></span></span></div></div>`);
const payload = () => ({ data: { currencyCode: 'INR', trips: [{ ...query, journeysAvailable: [{
  journeyKey: 'exact', designator: { ...query, departure: query.travelDate + 'T03:00:00' },
  segments: [{ identifier: { carrierCode: '6E', identifier: '353' } }],
  passengerFares: [
    { productClass: 'B', FareClass: 'Economy', totalPublishFare: 5000, totalTax: 1000, totalFareAmount: 6000 },
    { productClass: 'J', FareClass: 'Economy', totalPublishFare: 5500, totalTax: 1000, totalFareAmount: 6500 },
    { productClass: 'BR', FareClass: 'Business', totalPublishFare: 4000, totalTax: 1000, totalFareAmount: 5000 }
  ]
}] }] } });

test('cabin prices come from each labelled price card, including Business cheaper than Economy', () => {
  const cells = savedCabinFares(row(card('Economy', '6,000') + card('Business', '5,000')));
  assert.deepEqual(cells.map(({cabin,total})=>({cabin,total})),
    [{cabin:'Economy',total:6000},{cabin:'Business',total:5000}]);
  const offers = minimumCabinOffers(verifiedResponseFares(payload(), query).get('exact'));
  assert.equal(offers.get('Economy').productClass, 'B');
  assert.equal(offers.get('Business').productClass, 'BR');
});

test('product letters never establish cabin and unsupported or hidden cards remain unclassified', () => {
  const data = payload();
  delete data.data.trips[0].journeysAvailable[0].passengerFares[0].FareClass;
  const offers = verifiedResponseFares(data, query).get('exact').offers;
  assert.equal(offers[0].cabin, null, 'B must not be interpreted as Business');
  assert.equal(offers[1].cabin, 'Economy', 'J must not be interpreted as Business');
  assert.equal(savedCabinFares('<div hidden>' + card('Business','5,000') + '</div>').length, 0);
  for (const style of ['display:none', 'DISPLAY: none !important', 'visibility:hidden', 'visibility:collapse']) {
    assert.equal(savedCabinFares(`<div style="${style}">${card('Business','5,000')}</div>`).length,0,style);
    assert.equal(savedCabinFares(card('Business','5,000').replace('class="business-class-item"',`class="business-class-item" style="${style}"`)).length,0,style);
  }
  assert.equal(savedCabinFares(card('Unspecified','5,000')).length, 0);
});

test('compact price rows require one explicit response cabin and its matching minimum price', () => {
  const journey = { flights: ['6E 353'], offers: [
    { cabin: 'Economy', productClass: 'B', currency: 'INR', base: 4000, taxesAndFees: 1000, total: 5000 },
    { cabin: 'Economy', productClass: 'J', currency: 'INR', base: 4500, taxesAndFees: 1000, total: 5500 }
  ] };
  const html = compactRow();
  assert.equal(savedCabinFares(html)[0].cabin, null, 'The unlabelled page alone cannot establish Economy');
  const [cell] = savedCabinFares(html, journey);
  assert.equal(cell.cabin, 'Economy');
  assert.equal(cell.cabinSource, 'response_single_cabin');
  const fare = { flights: journey.flights, price: journey.offers[0], sourceOffer: { productClass: 'B' } };
  assert.equal(matchingCabin(fare, html, journey), 'Economy');
  const business = { ...journey, offers: journey.offers.map(offer => ({ ...offer, cabin: 'Business' })) };
  assert.equal(savedCabinFares(html, business)[0].cabin, 'Business', 'Single cabin does not imply Economy by default');
  for (const cabin of ['Business', null]) {
    const ambiguous = { ...journey, offers: [...journey.offers, { ...journey.offers[0], cabin }] };
    assert.equal(savedCabinFares(html, ambiguous)[0].cabin, null);
    assert.throws(() => matchingCabin(fare, html, ambiguous), /prove one/);
  }
  assert.equal(savedCabinFares(html.replace('₹5,000<span>', '₹5,001<span>'), journey).length, 0,
    'ARIA starting price and displayed price must agree exactly');
  assert.equal(savedCabinFares(html.replaceAll('₹5,000', '₹5,500'), journey)[0].cabin, null,
    'A higher priced response offer cannot replace the cabin minimum');
  assert.equal(savedCabinFares(html.replace('class="selected-fare__fare-price"',
    'class="selected-fare__fare-price" style="display:none"'), journey).length, 0);
  assert.equal(savedCabinFares(html.replace('</div></div>',
    '<span class="selected-fare__fare-price">₹5,000</span></div></div>'), journey).length, 0,
    'Multiple compact prices cannot be silently collapsed');
});

test('native headless collection accepts compact rows only with verified single-cabin evidence', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-compact-cabin-'));
  const browser = await chromium.launch({ headless: true });
  t.after(async () => { await browser.close(); await fs.rm(root, { recursive: true, force: true }); });
  const page = await browser.newPage();
  const data = payload();
  const offers = data.data.trips[0].journeysAvailable[0].passengerFares;
  offers.splice(0, 2);
  offers[0].FareClass = 'Economy';
  const response = verifiedResponseFares(data, query);
  const collect = async html => {
    await page.setContent(html);
    const result = { fares: [], errors: [] };
    let error;
    try { await collectAllRows(page, query, root, async () => {}, [], 0, result, response,
      { file: 'response.json', sha256: 'hash' }, { html: 'results.html', screenshot: 'results.png' }, async () => {}); }
    catch (caught) { error = caught; }
    return { result, error };
  };
  const complete = await collect(compactRow());
  assert.equal(complete.error, undefined);
  assert.equal(complete.result.coverage.complete, true);
  assert.deepEqual(complete.result.fares.map(fare => [fare.cabin, fare.price.total]), [['Economy', 5000]]);
  assert.equal(complete.result.fares[0].evidence.cabinSource, 'response_single_cabin');
  response.get('exact').offers.push({ ...response.get('exact').offers[0], cabin: 'Business' });
  const mixed = await collect(compactRow());
  assert.equal(mixed.error.code, 'COVERAGE_INCOMPLETE');
  assert.equal(mixed.result.fares.length, 0, 'An unlabelled price cannot establish both cabin fares');
  response.get('exact').offers.pop();
  const hidden = await collect('<style>.selected-fare__fare-price { visibility: hidden }</style>' + compactRow());
  assert.equal(hidden.error.code, 'COVERAGE_INCOMPLETE');
  assert.equal(hidden.result.fares.length, 0);
});

test('real headless row collection saves two separate cabin fares and detects a missing Business card', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-cabins-'));
  const browser = await chromium.launch({headless:true});
  t.after(async()=>{await browser.close();await fs.rm(root,{recursive:true,force:true});});
  const page=await browser.newPage();
  const response=verifiedResponseFares(payload(),query);
  const collect=async html=>{
    await page.setContent(html);const result={fares:[],errors:[]};
    let error;
    try { await collectAllRows(page,query,root,async()=>{},[],0,result,response,
      {file:'response.json',sha256:'hash'},{html:'results.html',screenshot:'results.png'},async()=>{}); }
    catch(e){error=e;}
    return {result,error};
  };
  const complete=await collect(row(card('Economy','6,000')+card('Business','5,000')));
  assert.equal(complete.error,undefined);
  assert.deepEqual(complete.result.fares.map(f=>[f.cabin,f.price.total]),[['Economy',6000],['Business',5000]]);
  assert.equal(complete.result.coverage.captured,1);
  assert.equal(complete.result.coverage.capturedCabinFares,2);
  assert.equal(complete.result.coverage.complete,true);
  const missing=await collect(row(card('Economy','6,000')));
  assert.equal(missing.error.code,'COVERAGE_INCOMPLETE');
  assert.equal(missing.result.coverage.complete,false);
  assert.deepEqual(missing.result.coverage.missingCabins,[{journeyKey:'exact',cabin:'Business'}]);
  assert.equal(missing.result.fares[0].cabin,'Economy');
  const cssHidden=await collect('<style>.business-class-item{display:none}</style>'+row(card('Economy','6,000')+card('Business','5,000')));
  assert.equal(cssHidden.error.code,'COVERAGE_INCOMPLETE','Computed CSS hiding must not yield a displayed Business fare');
  assert.deepEqual(cssHidden.result.fares.map(f=>f.cabin),['Economy']);
  response.get('exact').offers=response.get('exact').offers.filter(offer=>offer.cabin==='Economy');
  const unverified=await collect(row(card('Economy','6,000')+card('Business','5,000')));
  assert.equal(unverified.error.code,'COVERAGE_INCOMPLETE','Visible Business cannot be ignored when its response cabin is absent');
  assert.equal(unverified.result.coverage.complete,false);
  assert.ok(unverified.result.errors.some(error=>error.cause==='DISPLAYED_CABIN_RESPONSE_MISSING'));
});

test('historical cabin recovery requires hashed matching page, response, product and price', async t => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'indigo-cabin-repair-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const save=async(name,body)=>{await fs.writeFile(path.join(root,name),body);return crypto.createHash('sha256').update(body).digest('hex');};
  const responseHash=await save('response.json',JSON.stringify(payload()));
  const rowHash=await save('row.html',row(card('Economy','6,000')+card('Business','5,000')));
  await save('result.json',JSON.stringify({query}));
  const fare={...query,journeyKey:'exact',flights:['6E 353'],cabin:'Displayed starting fare',
    price:{currency:'INR',base:4000,taxesAndFees:1000,total:5000},
    sourceOffer:{productClass:'BR',responseFile:'response.json',responseSha256:responseHash},
    evidence:{rowHtml:'row.html',rowSha256:rowHash}};
  assert.equal((await classifySavedFare(root,fare)).cabin,'Business');
  const legacy=path.join(root,'legacy');
  const search=path.join(legacy,'01-DEL-BOM-2027-01-01');
  await fs.mkdir(search,{recursive:true});
  await fs.writeFile(path.join(legacy,'manifest.json'),JSON.stringify({searches:[{query}]}));
  for(const name of ['response.json','row.html','result.json']) await fs.copyFile(path.join(root,name),path.join(search,name));
  assert.equal((await classifySavedFare(legacy,fare)).cabin,'Business','Legacy task paths resolve their exact query directory');
  const compactFare={...fare,rowLabel:'fare starts at ₹5,000',evidence:{...fare.evidence,
    rowSha256:await save('row.html',row(''))}};
  const compact=await classifySavedFare(root,compactFare);
  assert.equal(compact.cabin,'Business','Explicit response cabin and exact compact row price establish historical cabin');
  assert.equal(compact.fare.cabinVerification.method,'matching_saved_response_and_starting_row_v1');
  await save('row.html',row(card('Economy','6,000')+card('Business','5,000')));
  assert.equal(fare.cabin,'Displayed starting fare','Original data is not mutated');
  await assert.rejects(classifySavedFare(root,{...fare,sourceOffer:{...fare.sourceOffer,productClass:'B'}}),/prove one/);
  await save('row.html',row(card('Economy','6,000')));
  await assert.rejects(classifySavedFare(root,fare),/SHA-256 mismatch/);
  const revised={...fare,evidence:{...fare.evidence,rowSha256:await save('row.html',row(card('Economy','6,000')))}};
  await assert.rejects(classifySavedFare(root,revised),/prove one/);
  const outside=path.join(root,'outside.html');await fs.writeFile(outside,'canary');
  await fs.rm(path.join(root,'row.html'));await fs.symlink(outside,path.join(root,'row.html'));
  await assert.rejects(classifySavedFare(root,fare),/outside its search directory/);
});
