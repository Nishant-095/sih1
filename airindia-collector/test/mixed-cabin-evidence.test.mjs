import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { extractCardsFromHtml, matchFaresToCards, parseSearchResponse,
  selectMatchingResponse } from '../src/parse.mjs';
import { verifySearch } from '../src/verify.mjs';

const query = { origin: 'BLR', destination: 'HYD', travelDate: '2026-11-25' };
const first = 'SEG-AI2852-BLRBOM-2026-11-25-1020';
const second = 'SEG-AI2531-BOMHYD-2026-11-25-1505';
const sha256 = body => crypto.createHash('sha256').update(body).digest('hex');

// Sanitized subset of the failed native-headless search. The API offered
// Premium Economy + Economy and the same page card explicitly said Mixed Classes.
function response(availability = [
  { flightId: second, cabin: 'eco' },
  { flightId: first, cabin: 'ecoPremium' }
]) {
  return JSON.stringify({ status: 'SUCCESS', hasError: false,
    dictionaries: { flight: {
      [first]: { departure: { locationCode: 'BLR', dateTime: '2026-11-25T10:20:00+05:30' },
        arrival: { locationCode: 'BOM', dateTime: '2026-11-25T12:25:00+05:30' },
        marketingAirlineCode: 'AI', marketingFlightNumber: '2852', operatingAirlineCode: 'AI' },
      [second]: { departure: { locationCode: 'BOM', dateTime: '2026-11-25T15:05:00+05:30' },
        arrival: { locationCode: 'HYD', dateTime: '2026-11-25T16:40:00+05:30' },
        marketingAirlineCode: 'AI', marketingFlightNumber: '2531', operatingAirlineCode: 'AI' }
    } },
    responsePayload: [{ airBoundGroups: [{ boundDetails: {
      originLocationCode: 'BLR', destinationLocationCode: 'HYD',
      segments: [{ flightId: first }, { flightId: second }]
    }, airBounds: [{ fareFamilyCode: 'ECO', availabilityDetails: availability,
      aiUnitPrice: { value: 40098, currencyCode: 'INR' },
      prices: { totalPrices: [{ currencyCode: 'INR', base: 30000, totalTaxes: 10098, total: 40573 }] }
    }] }] }]
  });
}

const page = `<div class="ai-pb-flight-item">
  <span class="ai-pb-flight-id">AI 2852</span><span class="ai-pb-flight-id">AI 2531</span>
  <span class="ai-pb-departure-city-code">BLR</span><span class="ai-pb-arrival-city-code">HYD</span>
  <span class="ai-pb-departure-time">10:20</span><span class="ai-pb-arrival-time">16:40</span>
  <div role="button" aria-label="SELECT_CABIN economy">
    <span class="ai-pb-payment-and-class-info">Mixed Classes</span>
    <span class="ai-pb-actual-price-currency-code">INR</span><span class="ai-pb-actual-price">40,098</span>
  </div>
  <div role="button" aria-label="SELECT_CABIN premium economy">
    <span class="ai-pb-payment-and-class-info ai-pb-hidden-content">Mixed Classes</span>
    <span class="ai-pb-actual-price-currency-code">INR</span><span class="ai-pb-actual-price">41,693</span>
  </div>
</div>`;

test('matches a mixed-cabin connection to its explicitly marked page card and keeps each segment cabin', () => {
  const fares = parseSearchResponse(response(), query);
  assert.equal(fares[0].cabin, 'mixed');
  assert.deepEqual(fares[0].segmentCabins, [
    { flight: 'AI 2852', origin: 'BLR', destination: 'BOM', cabin: 'premium economy' },
    { flight: 'AI 2531', origin: 'BOM', destination: 'HYD', cabin: 'economy' }
  ]);
  const cards = extractCardsFromHtml(page);
  assert.equal(cards[0].cabin, 'mixed');
  assert.equal(cards[0].displayedTotal, 40098);
  assert.equal(matchFaresToCards(fares, cards, query), true);
  assert.equal(selectMatchingResponse([{ body: response() }], cards, query).fares.length, 1);
});

test('a hidden or absent Mixed Classes label cannot verify a mixed-cabin fare', () => {
  const fares = parseSearchResponse(response(), query);
  for (const marker of [
    '', '<span class="ai-pb-payment-and-class-info ai-pb-hidden-content">Mixed Classes</span>',
    '<div hidden><span class="ai-pb-payment-and-class-info">Mixed Classes</span></div>',
    '<div aria-hidden="true"><span class="ai-pb-payment-and-class-info">Mixed Classes</span></div>',
    '<span style="display: none" class="ai-pb-payment-and-class-info">Mixed Classes</span>',
    '<div style="visibility:hidden"><span class="ai-pb-payment-and-class-info">Mixed Classes</span></div>'
  ]) {
    const cards = extractCardsFromHtml(page.replace(
      '<span class="ai-pb-payment-and-class-info">Mixed Classes</span>', marker));
    assert.equal(cards[0].cabin, 'economy');
    assert.throws(() => matchFaresToCards(fares, cards, query),
      error => error.code === 'RESULTS_UNVERIFIED');
  }
});

test('a Mixed Classes marker does not legitimize an unknown selectable cabin', () => {
  const cards = extractCardsFromHtml(page.replace('SELECT_CABIN economy', 'SELECT_CABIN unknown'));
  assert.equal(cards[0].displayedTotal, null);
  assert.throws(() => matchFaresToCards(parseSearchResponse(response(), query), cards, query),
    error => error.code === 'RESULTS_UNVERIFIED');
});

test('hidden selectable cabins and their ancestors cannot supply the minimum price', () => {
  const hiddenAttributes = ['hidden', 'aria-hidden="true"', 'class="ai-pb-hidden-content"',
    'style="display: none"', 'style="color:red; visibility:hidden !important"'];
  for (const attributes of hiddenAttributes) {
    const cheap = `<div role="button" aria-label="SELECT_CABIN economy" ${attributes}>
      <span class="ai-pb-actual-price-currency-code">INR</span><span class="ai-pb-actual-price">100</span>
    </div>`;
    const wrappedCheap = `<section ${attributes}>
      <div role="button" aria-label="SELECT_CABIN economy">
        <span class="ai-pb-actual-price-currency-code">INR</span><span class="ai-pb-actual-price">100</span>
      </div></section>`;
    for (const extra of [cheap, wrappedCheap]) {
      const index = page.lastIndexOf('</div>');
      const cards = extractCardsFromHtml(page.slice(0, index) + extra + page.slice(index));
      assert.equal(cards[0].displayedTotal, 40098, attributes);
      assert.equal(cards[0].cabin, 'mixed');
      assert.equal(matchFaresToCards(parseSearchResponse(response(), query), cards, query), true);
    }
  }
});

test('hidden duplicate flight cards are excluded while offscreen positioning remains eligible', () => {
  for (const attributes of ['hidden', 'aria-hidden="true"', 'class="ai-pb-hidden-content"',
    'style="display:none"', 'style="visibility:hidden"']) {
    const cards = extractCardsFromHtml(`<section ${attributes}>${page}</section>${page}`);
    assert.equal(cards.length, 1, attributes);
    assert.equal(matchFaresToCards(parseSearchResponse(response(), query), cards, query), true);
  }
  for (const style of ['position:absolute;top:100000px', 'position:absolute;left:-10000px',
    'transform:translateX(-10000px)']) {
    const positioned = page.replace('role="button" aria-label="SELECT_CABIN economy"',
      `role="button" aria-label="SELECT_CABIN economy" style="${style}"`);
    const cards = extractCardsFromHtml(positioned);
    assert.equal(cards[0].displayedTotal, 40098, style);
    assert.equal(matchFaresToCards(parseSearchResponse(response(), query), cards, query), true);
  }
});

test('rejects unknown, missing, extra, duplicate, or incorrectly mapped cabin availability', () => {
  for (const availability of [
    [{ flightId: first, cabin: 'ecoPremium' }, { flightId: second, cabin: 'unmapped' }],
    [{ flightId: first, cabin: 'ecoPremium' }],
    [{ flightId: first, cabin: 'ecoPremium' }, { flightId: second, cabin: 'eco' }, { flightId: 'extra', cabin: 'eco' }],
    [{ flightId: first, cabin: 'ecoPremium' }, { flightId: first, cabin: 'eco' }],
    [{ flightId: first, cabin: 'ecoPremium' }, { flightId: 'unrelated', cabin: 'eco' }],
    [null, { flightId: second, cabin: 'eco' }]
  ]) assert.throws(() => parseSearchResponse(response(availability), query),
    error => error.code === 'AIRLINE_SCHEMA_UNVERIFIED');
});

test('a hidden Mixed Classes label on the selected uniform-cabin card is not used', () => {
  const uniform = response([{ flightId: first, cabin: 'eco' }, { flightId: second, cabin: 'eco' }]);
  const fares = parseSearchResponse(uniform, query);
  assert.equal(fares[0].cabin, 'economy');
  assert.equal(Object.hasOwn(fares[0], 'segmentCabins'), false);
  const hiddenPage = page.replace('class="ai-pb-payment-and-class-info"',
    'class="ai-pb-payment-and-class-info ai-pb-hidden-content"');
  assert.equal(matchFaresToCards(fares, extractCardsFromHtml(hiddenPage), query), true);
  assert.throws(() => matchFaresToCards(fares, extractCardsFromHtml(page), query),
    error => error.code === 'RESULTS_UNVERIFIED');
});

test('saved evidence verification checks mixed cabin, segment cabins, page marker, amounts and hashes', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'airindia-mixed-cabin-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const evidence = {};
  for (const [key, body] of Object.entries({ airlineResponse: response(), resultPage: page,
    resultScreenshot: 'saved screenshot bytes' })) {
    evidence[key] = `${key}.dat`;
    evidence[`${key}Sha256`] = sha256(body);
    await fs.writeFile(path.join(directory, evidence[key]), body);
  }
  const result = { status: 'ok', fareEvidenceVersion: 2, responseEvidenceVersion: 1,
    collectedAt: '2026-11-24T06:09:00.558Z', query,
    fares: parseSearchResponse(response(), query), evidence,
    airlineResponseProvenance: { protocol: 'https:', host: 'api.airindia.com', path: '/flight-booking/v5/air-bounds',
      status: 200, method: 'POST', contentType: 'application/json',
      submittedAt: '2026-11-24T06:08:12.000Z', requestStartedAt: '2026-11-24T06:08:15.000Z',
      at: '2026-11-24T06:08:16.000Z', bodySha256: evidence.airlineResponseSha256 }
  };
  const valid = await verifySearch(directory, result);
  assert.equal(valid.ok, true, valid.errors.join('; '));
  assert.equal(valid.provenanceVerified, true);
  for (const tamper of [
    value => { value.fares[0].cabin = 'economy'; },
    value => { value.fares[0].segmentCabins.reverse(); },
    value => { value.fares[0].segmentCabins[0].cabin = 'economy'; },
    value => { delete value.fares[0].segmentCabins; },
    value => { value.fares[0].price.displayedTotal++; },
    value => { value.evidence.resultPageSha256 = 'invalid'; }
  ]) {
    const candidate = structuredClone(result);
    tamper(candidate);
    assert.equal((await verifySearch(directory, candidate)).ok, false);
  }
});

test('legacy mixed-cabin records may omit additive cabin metadata but cannot alter present or core fields', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'airindia-legacy-mixed-cabin-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const evidence = {};
  for (const [key, body] of Object.entries({ airlineResponse: response(), resultPage: page,
    resultScreenshot: 'saved screenshot bytes' })) {
    evidence[key] = `${key}.dat`;
    evidence[`${key}Sha256`] = sha256(body);
    await fs.writeFile(path.join(directory, evidence[key]), body);
  }
  for (const omitCabin of [true, false]) {
    const legacy = { status: 'ok', query, fares: parseSearchResponse(response(), query), evidence };
    delete legacy.fares[0].segmentCabins;
    if (omitCabin) delete legacy.fares[0].cabin;
    const valid = await verifySearch(directory, legacy, { allowLegacy: true });
    assert.equal(valid.ok, true, valid.errors.join('; '));
    assert.equal(valid.provenanceVerified, false);
    assert.equal((await verifySearch(directory, legacy)).ok, false,
      'A record without response provenance still requires explicit legacy opt-in');

    const version2 = structuredClone(legacy);
    version2.fareEvidenceVersion = 2;
    assert.equal((await verifySearch(directory, version2, { allowLegacy: true })).ok, false,
      'Version 2 records must retain exact segment cabin metadata');
    for (const tamper of [
      value => { value.fares[0].price.displayedTotal++; },
      value => { value.fares[0].cabin = 'economy'; },
      value => { value.fares[0].segmentCabins = [{ flight: 'AI 2852', origin: 'BLR', destination: 'BOM', cabin: 'economy' }]; },
      value => { value.fares[0].unexpected = 'not an airline field'; }
    ]) {
      const candidate = structuredClone(legacy);
      tamper(candidate);
      assert.equal((await verifySearch(directory, candidate, { allowLegacy: true })).ok, false);
    }
  }
});
