import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium } from 'playwright';
import { collectSearches } from '../src/collect.mjs';
import { verifyRun } from '../src/run-verifier.mjs';

const dates = ['2027-01-01', '2027-01-07', '2027-01-15', '2027-01-30', '2027-02-14'];
const compactDate = dates[2];
const queryFor = travelDate => ({ origin: 'DEL', destination: 'BOM', travelDate });
const labelFor = date => {
  const d = new Date(`${date}T12:00:00Z`);
  return `departureDate ${d.getUTCDate()} ${d.toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' })} ${d.getUTCFullYear()}`;
};
const dateValue = date => new Date(`${date}T00:00:00+05:30`).toISOString();

function responseFor(date) {
  return { data: { currencyCode: 'INR', trips: [{ origin: 'DEL', destination: 'BOM', journeysAvailable: [{
    journeyKey: `synthetic-${date}`, designator: { origin: 'DEL', destination: 'BOM', departure: `${date}T03:00:00` },
    segments: [{ identifier: { carrierCode: '6E', identifier: '353' } }],
    passengerFares: [{ isActive: true, productClass: 'B', FareClass: 'Economy', totalPublishFare: 4700,
      totalTax: 1447, totalFareAmount: 6147 },
      ...(date === compactDate ? [] : [
        {isActive:true,productClass:'BR',FareClass:'Business',totalPublishFare:8000,totalTax:2000,totalFareAmount:10000}])]
  }] }] } };
}

function fixtureHtml() {
  const widgetForm = `<button aria-label="sourceCity Delhi, DEL"><span class="booking-widget-field" aria-label="From Selected">Delhi, DEL<input data-value='{"stationCode":"DEL"}'></span></button>
      <button aria-label="destinationCity Mumbai, BOM"><span class="booking-widget-field" aria-label="To Selected">Mumbai, BOM<input data-value='{"stationCode":"BOM"}'></span></button>
      <div class="search-widget-form-body__departure"><button id="departure" aria-label="${labelFor(dates[0])}"><span class="booking-widget-field" aria-expanded="false">${labelFor(dates[0])}</span></button></div>
      <div id="calendar" hidden><div class="rdrMonth"><div class="rdrMonthName">January 2027</div>${Array.from({length:31}, (_, i) => dayButton(`2027-01-${String(i+1).padStart(2,'0')}`)).join('')}</div>
       <div class="rdrMonth"><div class="rdrMonthName">February 2027</div>${dayButton('2027-02-14')}</div></div>
      <button id="search">Search</button>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Synthetic IndiGo widget</title>
    <style>body{font:16px sans-serif;margin:30px}.flight{border:1px solid #555;padding:20px;margin-top:20px}</style></head>
    <body><button id="modify" hidden>Modify Flight</button>
    <main aria-label="Booking Widget" id="home-widget"><div id="booking-form">${widgetForm}</div></main>
    <div role="dialog" aria-label="Modify Flight" id="modify-dialog" hidden></div>
    <section id="results" hidden></section>
    <script>
      const dates = ${JSON.stringify(dates)};
      let selected = dates[0];
      const homeWidget = document.querySelector('#home-widget'), editDialog = document.querySelector('#modify-dialog'), results = document.querySelector('#results');
      const form = document.querySelector('#booking-form');
      const departure = document.querySelector('#departure'), calendar = document.querySelector('#calendar');
      const label = date => { const d = new Date(date+'T12:00:00Z'); return 'departureDate '+d.getUTCDate()+' '+new Intl.DateTimeFormat('en-GB',{month:'long',timeZone:'UTC'}).format(d)+' '+d.getUTCFullYear(); };
      document.querySelectorAll('[data-date]').forEach(button => button.addEventListener('click', () => {
        selected = button.dataset.date; departure.setAttribute('aria-label', label(selected));
        departure.querySelector('.booking-widget-field').textContent = label(selected);
        calendar.hidden = true; departure.querySelector('.booking-widget-field').setAttribute('aria-expanded','false');
      }));
      departure.addEventListener('click', () => { calendar.hidden = false; departure.querySelector('.booking-widget-field').setAttribute('aria-expanded','true'); });
      document.querySelector('#modify').addEventListener('click', () => { window.modifyClicks++; results.hidden = true; homeWidget.hidden = true; editDialog.hidden = false; editDialog.append(form); document.querySelector('#search').textContent = 'Modify'; });
      document.querySelector('#search').addEventListener('click', async () => {
        const payload = await fetch('https://api-prod-flight-skyplus6e.goindigo.in/v2/flight/search', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({travelDate:selected})}).then(r=>r.json());
        const journey = payload.data.trips[0].journeysAvailable[0];
        const d = new Date(selected+'T12:00:00Z');
        const dayLabel = d.toLocaleString('en-GB',{weekday:'short',day:'2-digit',month:'short',timeZone:'Asia/Kolkata'});
        const value = new Date(selected+'T00:00:00+05:30').toISOString();
        results.replaceChildren();
        const carousel = document.createElement('div');
        carousel.className = 'flight-date-carousel-container__item';
        carousel.setAttribute('aria-selected','true'); carousel.setAttribute('aria-label',dayLabel);
        carousel.setAttribute('data-value',JSON.stringify({d:value})); results.append(carousel);
        const row = document.createElement('div'); row.setAttribute('role','row');
        row.setAttribute('data-journey-key',journey.journeyKey);
        row.setAttribute('aria-label','fare starts at ₹6,147'); row.className = 'flight';
        row.innerHTML =
          '<span class="flight-number">6E 353</span><span class="details-wrapper__flight-departure"><span class="city-text">DEL</span><span class="time">08:30</span></span>'+
          '<span class="details-wrapper__flight-arrival"><span class="city-text">BOM</span><span class="time">10:40</span></span>'+
          '<div class="economy-class-item"><span class="fare-category-chip">Economy</span><span class="selected-fare__fare-price">₹6,147</span></div>'+
          '<div class="business-class-item"><span class="fare-category-chip">Stretch | Business</span><span class="selected-fare__fare-price">₹10,000</span></div>';
        if (selected === ${JSON.stringify(compactDate)}) {
          row.querySelector('.economy-class-item').remove();
          row.querySelector('.business-class-item').remove();
          row.insertAdjacentHTML('beforeend', '<div class="fare-accordion__head__flight-info-sec"><div class="selected-fare"></div><div class="selected-fare">Starts at <span class="selected-fare__fare-price">₹6,147<span></span></span></div></div>');
        }
        results.append(row);
        homeWidget.hidden = true; editDialog.hidden = true; results.hidden = false; document.querySelector('#modify').hidden = false;
        history.pushState({},'', '/book/flight-select.html');
      });
      window.fixtureReady = true;
    </script></body></html>`;
}

function dayButton(date) {
  const day = Number(date.slice(-2));
  return `<button class="rdrDay" data-date="${date}"><span class="custom-calendar-day" data-date="${date}">${day}</span></button>`;
}

for (const minIntervalMs of [1000,10000]) {
test(`actual collector reuses native headless Chrome through five same-route dates at ${minIntervalMs}ms with labelled and compact cabin evidence`,
  { timeout: 180_000 }, async t => {
    const output = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-offline-route-batch-'));
    t.after(() => fs.rm(output, { recursive: true, force: true }));
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext({ locale: 'en-IN', timezoneId: 'Asia/Kolkata',
      viewport: { width: 1440, height: 900 } });
    t.after(() => context.close());
    const page = await context.newPage();
    const fixtureErrors = [];
    page.on('pageerror', error => fixtureErrors.push(error.message));
    const html = fixtureHtml();
    let requestCount = 0;
    let homeRequestCount = 0;
    let modifyClickCount = 0;
    const requestDates = [];
    const requestTimes = [];
    await page.addInitScript(() => { window.modifyClicks = 0; });
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.hostname === 'www.goindigo.in' && url.pathname === '/') {
        homeRequestCount++;
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
      }
      if (url.hostname === 'api-prod-flight-skyplus6e.goindigo.in' && url.pathname === '/v2/flight/search') {
        const cors = { 'access-control-allow-origin': 'https://www.goindigo.in',
          'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'content-type' };
        if (route.request().method() === 'OPTIONS')
          return route.fulfill({ status: 204, headers: cors, body: '' });
        requestCount++;
        requestTimes.push(Date.now());
        const body = JSON.parse(route.request().postData() || '{}');
        const date = body.travelDate;
        requestDates.push(date);
        return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify(responseFor(date)) });
      }
      return route.fulfill({ status: 200, contentType: 'text/plain', body: '' });
    });
    const runtime = { id: 'offline-fixture', browser, context, page,
      chrome: { pid: process.pid }, searchCount: 0,
      async initialize() {}, closing: false };
    const events = [];
    const args = dates.flatMap(date => ['--search', `DEL:BOM:${date}`]).concat([
      '--output', output, '--profile', path.join(output, 'profile'), '--browser', 'chromium',
      '--headless', '--min-interval-ms', String(minIntervalMs), '--interaction-delay-ms', '50', '--retries', '0', '--all-flights'
    ]);
    await collectSearches(args, { ...runtime, onEvent: async event => {
      events.push(event);
      if (event.event === 'search_stage' && event.stage === 'homepage_loaded')
        assert.equal(await page.evaluate(() => window.fixtureReady), true, 'synthetic fixture script should be loaded before collection');
    } });
    modifyClickCount = await page.evaluate(() => window.modifyClicks);

    const runDirs = await fs.readdir(output, { withFileTypes: true });
    const runRoot = path.join(output, runDirs.find(item => item.isDirectory() && item.name !== 'profile').name);
    const manifest = JSON.parse(await fs.readFile(path.join(runRoot, 'manifest.json'), 'utf8'));
    assert.equal(manifest.status, 'ok');
    assert.equal(manifest.minIntervalMs,minIntervalMs);
    assert.equal(requestCount, 5, 'one fresh flight-search request should be submitted per requested date');
    assert.equal(homeRequestCount, 1, 'the route should cause exactly one actual homepage navigation');
    assert.equal(modifyClickCount, 4, 'the four follow-up searches should actually click Modify Flight');
    assert.deepEqual(fixtureErrors, [], 'synthetic fixture scripts should execute without page errors');
    assert.deepEqual(requestDates, dates, 'submissions should follow the requested date sequence');
    assert.ok(requestTimes.slice(1).every((at, index) => at - requestTimes[index] >= minIntervalMs-10),
      'the minimum interval should include the actual prior request, with 10ms local scheduling tolerance');
    assert.ok(requestTimes.slice(1).every((at,index)=>at-requestTimes[index]<minIntervalMs+5000),
      'A ready date edit must not retain the former 90-second delay or add a second full interval');
    assert.ok(events.some(event=>event.event==='interaction_pause' && event.query.travelDate===dates[0]),
      'Initial form actions retain their configured interaction delay');
    assert.ok(!events.some(event=>event.event==='interaction_pause' && event.query.travelDate!==dates[0]),
      'Follow-up date edits rely on readiness, not deliberate interaction pauses');
    const waits=events.filter(event=>event.event==='search_pacing');
    assert.equal(waits.length,4);
    assert.ok(waits.every(event=>event.intervalMs===minIntervalMs && event.waitMs<minIntervalMs &&
      Number.isFinite(Date.parse(event.nextSearchAt))));
    assert.deepEqual(events.filter(event => event.event === 'fare').map(event => event.query?.travelDate),
      dates.flatMap(date=>date === compactDate ? [date] : [date,date]), 'live fare progress must be attributed to its exact date rather than the first batch member');
    assert.equal(events.filter(event => event.event === 'search_stage' && event.stage === 'homepage_loaded').length, 1,
      'the shared route should load the homepage exactly once');
    assert.equal(events.filter(event => event.event === 'search_stage' && event.stage === 'edit_widget_ready').length, 4,
      'the four follow-up dates should use the results-page Edit flow');
    assert.equal(events.filter(event => event.event === 'search_complete').length, 5);
    assert.deepEqual(manifest.searches.map(item => item.query.travelDate), dates);

    for (let index = 0; index < dates.length; index++) {
      const query = queryFor(dates[index]);
      const report = await verifyRun(runRoot, { query });
      assert.equal(report.validEvidence, true, `${dates[index]} should independently verify: ${report.errors.join('; ')}`);
      const dir = path.join(runRoot, `${String(index + 1).padStart(2, '0')}-DEL-BOM-${dates[index]}`);
      const result = JSON.parse(await fs.readFile(path.join(dir, 'result.json'), 'utf8'));
      assert.equal(result.status, 'ok');
      const cabins = dates[index] === compactDate ? ['Economy'] : ['Economy','Business'];
      assert.equal(result.fares.length, cabins.length);
      assert.deepEqual(result.fares.map(fare=>fare.cabin), cabins);
      assert.equal(result.coverage.expectedCabinFares,cabins.length);
      assert.equal(result.coverage.capturedCabinFares,cabins.length);
      assert.equal(result.coverage.captured,1);
      assert.equal(result.fares[0].travelDate, dates[index]);
      const responseFile = result.fares[0].sourceOffer.responseFile;
      const response = JSON.parse(await fs.readFile(path.join(dir, responseFile), 'utf8'));
      assert.equal(response.data.trips[0].journeysAvailable[0].designator.departure.slice(0, 10), dates[index]);
      assert.ok(result.evidence.some(item => item.file === responseFile), 'each record must reference its own fresh response body');
    }
    assert.ok(manifest.searches.every(item => item.attempts[0].browserEnvironment.userAgent.includes('HeadlessChrome')),
      'the fixture must run in native headless Chromium');
    assert.deepEqual(manifest.searches.map(item => item.attempts[0].stages.some(stage => stage.stage === 'edit_widget_ready')),
      [false, true, true, true, true], 'only follow-up searches should run through Edit Flight');
    const firstDir=path.join(runRoot,`01-DEL-BOM-${dates[0]}`);
    const saved=JSON.parse(await fs.readFile(path.join(firstDir,'result.json'),'utf8'));
    saved.fares[0].cabin='Business';
    await fs.writeFile(path.join(firstDir,'result.json'),JSON.stringify(saved));
    const mislabeled=await verifyRun(runRoot,{query:queryFor(dates[0])});
    assert.equal(mislabeled.validEvidence,false,'A successful status must not certify a cabin mismatch');
    assert.match(mislabeled.errors.join(' '),/cabin|coverage/i);
    saved.fares=saved.fares.slice(0,1);
    saved.fares[0].cabin='Economy';
    const responseFile=saved.fares[0].sourceOffer.responseFile;
    const response=JSON.parse(await fs.readFile(path.join(firstDir,responseFile),'utf8'));
    delete response.data.trips[0].journeysAvailable[0].passengerFares[1].FareClass;
    const body=JSON.stringify(response);
    const hash=crypto.createHash('sha256').update(body).digest('hex');
    await fs.writeFile(path.join(firstDir,responseFile),body);
    saved.fares[0].sourceOffer.responseSha256=hash;
    saved.evidence.find(item=>item.file===responseFile).sha256=hash;
    Object.assign(saved.coverage,{expectedCabinFares:1,capturedCabinFares:1,responseSha256:hash});
    await fs.writeFile(path.join(firstDir,'result.json'),JSON.stringify(saved));
    const omitted=await verifyRun(runRoot,{query:queryFor(dates[0])});
    assert.equal(omitted.validEvidence,false,'Visible Business cannot disappear from successful coverage when its response label is missing');
    assert.match(omitted.errors.join(' '),/coverage/i);
  });
}
