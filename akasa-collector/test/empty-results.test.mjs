import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { emptyPageFacts, formQueryFacts, isEmptySearchResponse, verifySubmittedQuery, waitForEmptyResults } from '../src/empty-results.mjs';
import { verifySearch, verifyRun } from '../src/verify.mjs';
import { query, request, response, formHtml, resultsHtml, writeEmptyFixture } from '../test-support/empty-fixture.mjs';

test('empty API results require the successful known shape and contain no fares, journeys or errors', () => {
  assert.equal(isEmptySearchResponse(response), true);
  for (const payload of [null, {}, {data: {}}, {...response, errors: ['denied']},
    { data: {...response.data, results: [{}]} }, {data: {...response.data, faresAvailable: [{}]}},
    {data: {...response.data, results: null}}, {data: {...response.data, error: 'failure'}},
    {data: {...response.data, currencyCode: 'USD'}}, {data:{...response.data,errorCode:'FAIL'}},
    {...response,status:'error'}]) assert.equal(isEmptySearchResponse(payload), false);
});

test('actual submitted POST must uniquely bind origin, destination and every flight date', () => {
  assert.equal(verifySubmittedQuery(request, query), true);
  const mutate=change=>{const copy=structuredClone(request);change(copy);return copy;};
  assert.equal(verifySubmittedQuery(mutate(copy=>{copy.criteria[0].dates.endDate='2026-12-24T00:00:00';}),query),true);
  for (const payload of [mutate(copy=>{copy.criteria[0].stations.originStationCodes=['DEL'];}),
    mutate(copy=>{copy.criteria[0].dates.beginDate='2026-12-25T00:00:00';}),
    mutate(copy=>{copy.criteria.push(copy.criteria[0]);}), {note:'BOM MAA 2026-12-24'},
    mutate(copy=>{copy.criteria[0].stations.destinationStationCodes.push('BLR');}),
    mutate(copy=>{copy.criteria[0].dates.endDate='2026-12-25T00:00:00';}),
    mutate(copy=>{copy.passengers.types[0].count=2;}),mutate(copy=>{delete copy.passengers;}),
    mutate(copy=>{copy.passengers.types.push({type:'CHD',count:1});}),
    mutate(copy=>{copy.codes.currencyCode='USD';})])
    assert.equal(verifySubmittedQuery(payload, query), false);
});

test('empty page needs selected exact date, official route summary and visible message with no loader/cards', () => {
  const form = formQueryFacts(formHtml, query);
  assert.deepEqual(form, {originName:'Mumbai', destinationName:'Chennai'});
  assert.deepEqual(formQueryFacts(formHtml.replace('name="booking-trip-type"','name="oneway"'),query),form);
  assert.equal(emptyPageFacts(resultsHtml, query, form).ok, true);
  assert.equal(emptyPageFacts(resultsHtml.replace('class="bg-primary"','class="bg-secondary"'),query,form).ok,true);
  for (const html of [
    resultsHtml.replace('No flights available', 'Loading...'),
    resultsHtml.replace('<main>', '<main hidden>'), resultsHtml.replace('<main>', '<main aria-hidden="true">'),
    resultsHtml.replace('<main>', '<main style="display:none">'), resultsHtml.replace('<main>', '<main class="hidden">'),
    resultsHtml.replace('<html>', '<html><head><style>.vanish{display:none}</style></head>').replace('<main>','<main class="vanish">'),
    resultsHtml.replace('class="bg-primary"', ''), resultsHtml.replace('Thu, 24 Dec</div><div>--', 'Fri, 25 Dec</div><div>--'),
    resultsHtml.replace('Mumbai - Chennai', 'Delhi - Chennai'),
    resultsHtml.replace('</main>', '<div class="Pageloader_loaderCover__a"></div></main>'),
    resultsHtml.replace('</main>', '<div aria-label="flight card">QP1234</div></main>'),
    resultsHtml.replace('</main>', '<div role="alert">Access denied</div></main>'),
    resultsHtml.replace('</main>', '<div role="alert">Something went wrong, try again.</div></main>'),
    resultsHtml.replace('</main>', '<div role="alert">Server error</div></main>'),
    resultsHtml.replace('One Way: Mumbai - Chennai','<span hidden>One Way: Mumbai - Chennai</span>One Way: Delhi - Kolkata'),
    resultsHtml.replace('Thu, 24 Dec • 1 Guest(s)','<span hidden>Thu, 24 Dec • 1 Guest(s)</span>Fri, 25 Dec • 1 Guest(s)'),
    resultsHtml.replace('<div>Thu, 24 Dec</div><div>--','<span hidden>Thu, 24 Dec</span><div>Fri, 25 Dec</div><div>--'),
    resultsHtml.replace('No flights available','<span hidden>No flights available</span>Loading...'),
    resultsHtml.replace('<main>', '<footer>').replace('</main>', '</footer>')
  ]) assert.equal(emptyPageFacts(html, query, form).ok, false, html);
  assert.equal(formQueryFacts(formHtml.replace('24 Dec 2026','25 Dec 2026'),query),null);
  assert.equal(formQueryFacts(formHtml.replace('Mumbai (BOM)','Mumbai (NMI)'),query),null);
  assert.equal(formQueryFacts(formHtml.replace('value="ONE_WAY"','value="ROUND_TRIP"'),query),null);
});

test('bounded wait allows a late official empty page and rejects computed-hidden messages or perpetual loaders', async () => {
  let reads = 0, accessChecks = 0;
  const page = { content: async () => ++reads < 3 ? resultsHtml.replace('No flights available','Loading...') : resultsHtml,
    locator: () => ({evaluateAll: async () => true}) };
  const facts = await waitForEmptyResults(page, query, formQueryFacts(formHtml,query),
    {timeoutMs:100,intervalMs:1,checkAccess:async()=>{accessChecks++;}});
  assert.equal(facts.ok,true); assert.ok(reads>=3); assert.ok(accessChecks>=3);
  await assert.rejects(waitForEmptyResults({...page,locator:()=>({evaluateAll:async()=>false})},query,
    formQueryFacts(formHtml,query),{timeoutMs:5,intervalMs:1}), error=>error.code==='EMPTY_RESULTS');
  await assert.rejects(waitForEmptyResults(page,query,formQueryFacts(formHtml,query),
    {checkAccess:async()=>{throw Object.assign(new Error('HTTP 403'),{code:'ACCESS_DENIED'});}}),error=>error.code==='ACCESS_DENIED');
});

test('standalone verifier accepts exact hashed empty evidence and complete empty-only runs', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'akasa-empty-'));
  try {
    const directory = path.join(root,'01-BOM-MAA-2026-12-24');
    await writeEmptyFixture(directory);
    assert.equal((await verifySearch(directory,query)).ok,true);
    await fs.writeFile(path.join(root,'manifest.json'),JSON.stringify({id:'empty-run',status:'complete',searches:[query]}));
    assert.equal((await verifyRun(root)).ok,true);
    await fs.writeFile(path.join(root,'manifest.json'),JSON.stringify({id:'empty-run',status:'partial',searches:[query]}));
    assert.equal((await verifyRun(root)).ok,false);
  } finally {await fs.rm(root,{recursive:true,force:true});}
});

test('standalone verifier rejects tampering, malformed response, adjacent-day, hidden and denied empty claims', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'akasa-empty-negative-'));
  try {
    const mutations = [
      {airlineResponse:JSON.stringify({data:{...response.data,results:[{}]}})},
      {airlineResponse:JSON.stringify({data:{...response.data,faresAvailable:[{key:'fare'}]}})},
      {airlineResponse:'not JSON'}, {submittedRequest:JSON.stringify({...request,passengers:{types:[{type:'ADT',count:2}]}})},
      {formPage:formHtml.replace('24 Dec 2026','25 Dec 2026')},
      {resultPage:resultsHtml.replace('<main>','<main style="visibility:hidden">')},
      {resultPage:resultsHtml.replace('Thu, 24 Dec</div><div>--','Fri, 25 Dec</div><div>--')},
      {resultPage:resultsHtml.replace('No flights available','Loading...')},
      {result:{network:[{host:'prod-bl.qp.akasaair.com',path:'/api/ibe/availability/search',status:403}]}},
      {result:{fares:[{price:0}]}}, {result:{expectedJourneys:1}},
      {result:{sourcePage:'https://example.com/flight-search'}},
      {result:{collectedAt:'2027-01-01T12:30:00.000Z'}},
      {provenance:{requestStartedAt:'2026-11-23T12:29:40.050Z'}},
      {provenance:{responseReceivedAt:'2026-11-24T12:29:00.000Z'}},
      {provenance:{responseSha256:'0'.repeat(64)}}
    ];
    for (const [index,changes] of mutations.entries()) {
      const directory=path.join(root,String(index)); await writeEmptyFixture(directory,changes);
      assert.equal((await verifySearch(directory,query)).ok,false,JSON.stringify(changes));
    }
    const directory=path.join(root,'tampered'); await writeEmptyFixture(directory);
    await fs.appendFile(path.join(directory,'results.html'),'changed');
    assert.match((await verifySearch(directory,query)).errors.join(' '),/hash mismatch/);
    await writeEmptyFixture(directory);
    assert.match((await verifySearch(directory,{...query,destination:'BLR'})).errors.join(' '),/query does not match/);
  } finally {await fs.rm(root,{recursive:true,force:true});}
});

test('empty API results accept empty-trip wrappers and zero-padded single-digit Akasa dates', async () => {
  const emptyTrips = { data: { ...response.data, results: [{ trips: [] }] } };
  assert.equal(isEmptySearchResponse(emptyTrips), true);
  assert.equal(isEmptySearchResponse({ data: { ...response.data, results: [{ trips: [{}] }] } }), false);
  assert.equal(isEmptySearchResponse({ data: { ...response.data, results: [{ trips: [], extra: 1 }] } }), false);
  const singleDigitQuery = { origin: 'BOM', destination: 'MAA', travelDate: '2027-01-06' };
  const singleForm = formHtml.replace('24 Dec 2026', '06 Jan 2027');
  const form = formQueryFacts(singleForm, singleDigitQuery);
  assert.deepEqual(form, { originName: 'Mumbai', destinationName: 'Chennai' });
  const paddedResults = resultsHtml
    .replaceAll('Thu, 24 Dec', 'Wed, 06 Jan')
    .replace('class="bg-primary"', 'class="bg-secondary"');
  const paddedFacts = emptyPageFacts(paddedResults, singleDigitQuery, form);
  assert.equal(paddedFacts.ok, true);
  assert.equal(paddedFacts.selectedDay, 'Wed, 06 Jan');
  const unpaddedFacts = emptyPageFacts(paddedResults.replaceAll('Wed, 06 Jan', 'Wed, 6 Jan'), singleDigitQuery, form);
  assert.equal(unpaddedFacts.ok, true);
  assert.equal(unpaddedFacts.selectedDay, 'Wed, 6 Jan');
  assert.equal(emptyPageFacts(paddedResults.replace('Wed, 06 Jan • 1 Guest(s)', 'Thu, 07 Jan • 1 Guest(s)'),
    singleDigitQuery, form).ok, false);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'akasa-empty-trips-'));
  try {
    const dir = path.join(root, '01-BOM-MAA-2027-01-06');
    await writeEmptyFixture(dir, {
      airlineResponse: JSON.stringify(emptyTrips),
      submittedRequest: JSON.stringify({
        ...request,
        criteria: [{ ...request.criteria[0], dates: { beginDate: '2027-01-06T00:00:00' } }],
      }),
      formPage: singleForm,
      resultPage: paddedResults,
      provenance: { query: singleDigitQuery },
      result: { query: singleDigitQuery },
    });
    const verified = await verifySearch(dir, singleDigitQuery);
    assert.equal(verified.ok, true, verified.errors?.join('; '));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
