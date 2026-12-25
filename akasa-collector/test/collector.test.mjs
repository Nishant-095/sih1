import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parseArgs, matchesDateInput, marketsResponseFailure, waitForMarketsResponse,
  waitForBootstrapMarkets, isDatadogPreflightFailure, loadHomepageWithRecovery,
  classify, selectAirport } from '../src/collect.mjs';
import { matchPageCards, parseSearchResponse, rowTimes } from '../src/parse.mjs';

test('invalid route, date, and proxy input are rejected before a browser starts', () => {
  assert.throws(() => parseArgs(['--search', 'DEL:DEL:2026-10-02']));
  assert.throws(() => parseArgs(['--search', 'DEL:BOM:2026-02-30']));
  assert.throws(() => parseArgs(['--search', 'DEL:BOM:2026-10-02', '--proxy', 'http://user:pass@proxy:8080']));
  assert.throws(() => parseArgs(['--search', 'DEL:BOM:2026-10-02',
    '--search', 'BOM:MAA:2026-10-03']), /one collector session is limited to one route/i);
  assert.equal(parseArgs(['--search', 'DEL:BOM:2026-10-02', '--date-search-interval-ms', '45000'])
    .dateSearchIntervalMs, 45000);
});

test('background mode is parsed explicitly and keeps headless mode separate', () => {
  const parsed = parseArgs(['--search', 'DEL:BOM:2026-10-02', '--background']);
  assert.equal(parsed.mode, 'background');
  assert.equal(parsed.browser, 'chrome');
});

test('Akasa weekday prefix and September abbreviation validate against the exact date', () => {
  assert.equal(matchesDateInput('Mon, 28 Sep 2026', '2026-09-28'), true);
  assert.equal(matchesDateInput('Mon, 28 Sept 2026', '2026-09-28'), true);
  assert.equal(matchesDateInput('Wed, 11 Nov 2026', '2026-11-11'), true);
  assert.equal(matchesDateInput('Mon, 29 Sep 2026', '2026-09-28'), false);
  assert.equal(matchesDateInput('Mon, 28 Oct 2026', '2026-09-28'), false);
});

test('a picker closed by late form hydration reopens once without retyping or submitting', async () => {
  let clicks=0,types=0,waits=0,selected=false;
  const input={click:async()=>{clicks++;},fill:async()=>{},pressSequentially:async value=>{assert.equal(value,'BOM');types++;},
    getAttribute:async name=>{assert.equal(name,'aria-expanded');return 'false';},inputValue:async()=>selected?'Mumbai (BOM)':'BOM'};
  const option={filter(){return this;},first(){return this;},waitFor:async()=>{if(++waits===1)throw new Error('Hydration closed picker');},
    isVisible:async()=>false,click:async()=>{selected=true;}};
  const page={locator:selector=>selector.startsWith('input')?input:option};
  await selectAirport(page,'From','BOM',0);
  assert.equal(clicks,2);assert.equal(types,1);assert.equal(selected,true);
});

test('an open airport picker is never toggled closed while waiting for suggestions', async () => {
  let clicks=0,waits=0;
  const input={click:async()=>{clicks++;},fill:async()=>{},pressSequentially:async()=>{},getAttribute:async()=> 'true',
    inputValue:async()=> 'Mumbai (BOM)'};
  const option={filter(){return this;},first(){return this;},waitFor:async()=>{if(++waits===1)throw new Error('Suggestions pending');},
    isVisible:async()=>false,click:async()=>{}};
  await selectAirport({locator:selector=>selector.startsWith('input')?input:option},'From','BOM',0);
  assert.equal(clicks,1);
});

test('an exact ready option closed before clicking is recovered once without changing the query', async () => {
  let inputClicks=0,optionClicks=0,selected=false;
  const input={click:async()=>{inputClicks++;},fill:async()=>{},pressSequentially:async()=>{},
    getAttribute:async()=> 'false',inputValue:async()=> selected?'Chennai (MAA)':'MAA'};
  const option={filter(){return this;},first(){return this;},waitFor:async()=>{},
    click:async()=>{if(++optionClicks===1)throw new Error('Picker closed');selected=true;}};
  await selectAirport({locator:selector=>selector.startsWith('input')?input:option},'To','MAA',700);
  assert.equal(inputClicks,2);assert.equal(optionClicks,2);assert.equal(selected,true);
});

test('markets bootstrap accepts a denial response immediately instead of waiting for HTTP 200', async () => {
  const response = { url: () => 'https://prod-bl.qp.akasaair.com/api/nsk/v2/resources/markets',
    status: () => 401 };
  const page = { async waitForResponse(predicate, options) {
    assert.equal(options.timeout, 30000);
    assert.equal(predicate(response), true);
    return response;
  } };
  assert.equal(await waitForMarketsResponse(page), response);
});

test('markets bootstrap preserves denial codes and reports endpoint/status without guessing cause', () => {
  const endpoint = '/api/nsk/v2/resources/markets';
  const failure = status => marketsResponseFailure({ status: () => status });
  assert.deepEqual(failure(401), { code: 'SESSION_EXPIRED',
    detail: `Akasa returned HTTP 401 from ${endpoint}` });
  assert.deepEqual(failure(403), { code: 'ACCESS_DENIED',
    detail: `Akasa returned HTTP 403 from ${endpoint}` });
  assert.deepEqual(failure(429), { code: 'RATE_LIMITED',
    detail: `Akasa returned HTTP 429 from ${endpoint}` });
  assert.deepEqual(failure(503), { code: 'MARKETS_UNAVAILABLE',
    detail: `Akasa returned HTTP 503 from ${endpoint}` });
  assert.equal(failure(200), null);
});

test('booking API denial classification retains endpoint/status before the generic error detail', () => {
  const error = Object.assign(new Error('Airport suggestions unavailable'),
    { code: 'AIRPORT_PICKER_UNAVAILABLE' });
  const network = [{ host: 'prod-bl.qp.akasaair.com', path: '/api/nsk/v2/resources/markets',
    status: 401 }];
  assert.deepEqual(classify(error, network), { code: 'SESSION_EXPIRED',
    detail: 'Akasa returned HTTP 401 from /api/nsk/v2/resources/markets' });
  assert.deepEqual(classify(error, [...network, { ...network[0],
    path: '/api/ibe/resources/master-data', status: 403 }]), { code: 'ACCESS_DENIED',
    detail: 'Akasa returned HTTP 403 from /api/ibe/resources/master-data' });
});

test('booking bootstrap HTTP 503 is reported before the resulting empty airport picker', () => {
  const error = Object.assign(new Error('From airport BOM did not appear in Akasa suggestions'),
    { code: 'AIRPORT_PICKER_UNAVAILABLE' });
  for (const path of ['/api/ibe/token/generateToken', '/api/ibe/resources/master-data']) {
    const unavailable = { host: 'prod-bl.qp.akasaair.com', path, method: 'OPTIONS', status: 503 };
    assert.deepEqual(classify(error, [unavailable]), { code: 'SITE_NETWORK_FAILURE',
      detail: `Akasa returned HTTP 503 from ${path}` });
    assert.equal(classify(error, [unavailable, { ...unavailable, status: 429 }]).code,
      'RATE_LIMITED', 'An access limit must still prevent a retry');
    assert.equal(classify(error, [unavailable, { ...unavailable, status: 401 }]).code,
      'SESSION_EXPIRED');
    assert.equal(classify(error, [unavailable, { ...unavailable, status: 403 }]).code,
      'ACCESS_DENIED');
    assert.equal(classify(error, [{ ...unavailable, host: 'analytics.example.com' }]).code,
      'AIRPORT_PICKER_UNAVAILABLE', 'Unrelated services do not explain the booking failure');
  }
  assert.equal(classify(error, []).code, 'AIRPORT_PICKER_UNAVAILABLE');
});

test('nearby airport rows cannot be mistaken for exact-route fares', () => {
  const query = { origin: 'DEL', destination: 'BLR', travelDate: '2026-10-07' };
  const journey = { journeyKey: 'exact', routeMatches: true, flights: ['QP1574'],
    departureTime: '14:10', arrivalTime: '17:05', stops: 0,
    best: { key: 'priced', price: { displayedTotal: 8829 } } };
  const card = (index, from, flight, price) => ({ index,
    html: `<span>${from}</span><span>BLR</span>`,
    text: `${flight} 14:10 ${from} 17:05 BLR Starting ₹${price.toLocaleString('en-IN')}`,
    times: ['14:10', '17:05'] });
  const result = matchPageCards([journey], [card(0, 'DXN', 'QP1526', 8164),
    card(1, 'DEL', 'QP1574', 8829)], query, '2026-09-27T09:00:00Z');
  assert.equal(result.complete, true);
  assert.equal(result.nearbyRows, 1);
  assert.equal(result.fares[0].flight, 'QP1574');
});

test('a revised displayed arrival is kept distinct from the crossed-out airline time', () => {
  const query = { origin: 'BOM', destination: 'BLR', travelDate: '2026-09-28' };
  const journey = { journeyKey: 'revised', routeMatches: true, flights: ['QP1527'],
    departureTime: '07:35', arrivalTime: '09:35', stops: 0,
    best: { key: 'fare', price: { displayedTotal: 6914 } } };
  const html = '<span>BOM</span><span>BLR</span><h2>07:35</h2>' +
    '<h2>09:19</h2><h2 class="line-through">09:35</h2>Starting ₹6,914';
  const card = { index: 0, html, text: 'QP1527 07:35 BOM 09:19 09:35 BLR Starting ₹6,914',
    times: ['07:35', '09:19', '09:35'] };
  assert.deepEqual(rowTimes(html), { current: ['07:35', '09:19'],
    previousByField: [[], ['09:35']] });
  const result = matchPageCards([journey], [card], query, '2026-09-27T18:23:55Z');
  assert.equal(result.complete, true);
  assert.equal(result.fares[0].arrivalTime, '09:19');
  assert.equal(result.fares[0].airlineArrivalTime, '09:35');
  assert.equal(result.fares[0].scheduleDifference, 'PAGE_TIME_DIFFERS_FROM_AIRLINE_RESPONSE');
  assert.equal(matchPageCards([journey], [{ ...card, html: html.replace('line-through', 'normal') }],
    query, '2026-09-27T18:23:55Z').complete, false);
});

test('connecting journey price includes every segment and reconciles to the airline total', () => {
  const query = { origin: 'BOM', destination: 'HYD', travelDate: '2026-10-02' };
  const passenger = charges => ({ passengerType: 'ADT', multiplier: 1,
    serviceCharges: charges.map(([type, code, amount]) =>
      ({ type, code, amount, currencyCode: 'INR' })) });
  const response = { data: { currencyCode: 'INR', results: [{ trips: [{ date: '2026-10-02',
    journeysAvailableByMarket: [{ key: 'BOM|HYD', value: [{ journeyKey: 'connection',
      designator: { origin: 'BOM', destination: 'HYD', departure: '2026-10-02T10:00:00',
        arrival: '2026-10-02T15:00:00' },
      segments: [{ identifier: { carrierCode: 'QP', identifier: '1111' } },
        { identifier: { carrierCode: 'QP', identifier: '2222' } }],
      fares: [{ fareAvailabilityKey: 'fare' }] }] }] }] }],
    faresAvailable: [{ key: 'fare', value: { totals: { fareTotal: 3150 }, fares: [
      { passengerFares: [passenger([['FarePrice', null, 1000], ['TravelFee', 'WFE', 50],
        ['Tax', null, 100]])] },
      { passengerFares: [passenger([['FarePrice', null, 2000]])] }
    ] } }] } };
  const [journey] = parseSearchResponse(response, query);
  assert.deepEqual(journey.best.price && {
    base: journey.best.price.base, included: journey.best.price.includedTaxesAndFees,
    additional: journey.best.price.additionalWfe,
    displayed: journey.best.price.displayedTotal, full: journey.best.price.fullTotal
  }, { base: 3000, included: 100, additional: 50, displayed: 3100, full: 3150 });
  response.data.faresAvailable[0].value.totals.fareTotal = 3151;
  assert.equal(parseSearchResponse(response, query)[0].best, null);
});

test('Datadog RUM tracing preflight failures are distinguished from HTTP denials', () => {
  const preflightItem = {
    host: 'prod-bl.qp.akasaair.com',
    path: '/api/ibe/token/generateToken',
    status: null,
    corsError: 'HeaderDisallowedByPreflightResponse',
    requestShape: { headerNames: ['accept', 'traceparent', 'x-datadog-trace-id'] },
  };
  assert.equal(isDatadogPreflightFailure([preflightItem]), true);
  assert.equal(isDatadogPreflightFailure([preflightItem, {
    host: 'www.akasaair.com', path: '/_next/static/chunks/pages/_app.js', status: 403
  }]), false);
  assert.equal(isDatadogPreflightFailure([preflightItem, {
    host: 'prod-bl.qp.akasaair.com', path: '/api/nsk/v2/resources/markets', status: 429
  }]), false);
  assert.equal(isDatadogPreflightFailure([{
    ...preflightItem,
    requestShape: { headerNames: ['accept', 'content-type'] },
  }]), false);
});

test('waitForBootstrapMarkets exits promptly after markets requestfailed unless a response arrives', async () => {
  const emitter = new EventEmitter();
  const page = {
    on: (ev, fn) => emitter.on(ev, fn),
    off: (ev, fn) => emitter.off(ev, fn),
  };
  const failedWait = waitForBootstrapMarkets(page, 5000, 20);
  emitter.emit('requestfailed', { url: () => 'https://prod-bl.qp.akasaair.com/api/nsk/v2/resources/markets' });
  assert.equal(await failedWait, null);
  assert.equal(emitter.listenerCount('response'), 0);
  assert.equal(emitter.listenerCount('requestfailed'), 0);

  const okResponse = { url: () => 'https://prod-bl.qp.akasaair.com/api/nsk/v2/resources/markets', status: () => 200 };
  const okWait = waitForBootstrapMarkets(page, 5000, 40);
  emitter.emit('requestfailed', { url: () => 'https://prod-bl.qp.akasaair.com/api/nsk/v2/resources/markets' });
  emitter.emit('response', okResponse);
  assert.equal(await okWait, okResponse);
});

test('loadHomepageWithRecovery clears _dd_s, recovers once from sampled Datadog preflight, and stops on 403/429', async () => {
  const cleared = [];
  const events = [];
  const context = {
    clearCookies: async filter => { cleared.push(filter); },
  };
  const network = [];
  let gotoCount = 0;
  let resolveMarkets = null;
  const page = {
    goto: async () => {
      gotoCount++;
      if (gotoCount === 1) {
        network.push({
          host: 'prod-bl.qp.akasaair.com',
          path: '/api/ibe/token/generateToken',
          status: null,
          corsError: 'HeaderDisallowedByPreflightResponse',
          requestShape: { headerNames: ['accept', 'x-datadog-origin', 'traceparent'] },
        });
        resolveMarkets?.(null);
      } else {
        resolveMarkets?.({ status: () => 200 });
      }
      return { status: () => 200 };
    },
  };
  const markets = await loadHomepageWithRecovery({
    page, context, network,
    stageLog: async stage => events.push(['stage', stage]),
    log: async (ev, detail) => events.push([ev, detail]),
    query: { origin: 'BLR', destination: 'BOM', travelDate: '2026-12-05' },
    attempt: 1,
    waitForMarkets: () => new Promise(resolve => { resolveMarkets = resolve; }),
  });
  assert.equal(markets.status(), 200);
  assert.equal(gotoCount, 2);
  assert.equal(network.length, 0);
  assert.equal(cleared.length, 3);
  assert.equal(cleared[0].name, '_dd_s');
  assert.equal(events[0][1], 'homepage_loaded');
  assert.equal(events[1][0], 'bootstrap_recovery');

  // If HTTP 403 appears alongside CORS preflight, never reload; let classify report ACCESS_DENIED.
  let deniedLoads = 0;
  const deniedNetwork = [];
  await assert.rejects(() => loadHomepageWithRecovery({
    page: {
      goto: async () => {
        deniedLoads++;
        deniedNetwork.push(
          {
            host: 'prod-bl.qp.akasaair.com', path: '/api/ibe/token/generateToken', status: null,
            corsError: 'HeaderDisallowedByPreflightResponse', requestShape: { headerNames: ['traceparent'] },
          },
          { host: 'www.akasaair.com', path: '/_next/static/chunks/pages/_app.js', status: 403 },
        );
        return { status: () => 200 };
      },
    },
    context, network: deniedNetwork,
    stageLog: async () => {},
    query: { origin: 'BLR', destination: 'BOM', travelDate: '2026-12-05' },
    attempt: 1,
    waitForMarkets: async () => null,
  }), { code: 'MARKETS_UNAVAILABLE' });
  assert.equal(deniedLoads, 1);

  // Bounded retries still fail cleanly if every load gets sampled.
  let persistLoads = 0;
  const persistNetwork = [];
  await assert.rejects(() => loadHomepageWithRecovery({
    page: {
      goto: async () => {
        persistLoads++;
        persistNetwork.push({
          host: 'prod-bl.qp.akasaair.com', path: '/api/nsk/v2/resources/markets', status: null,
          corsError: 'HeaderDisallowedByPreflightResponse', requestShape: { headerNames: ['x-datadog-trace-id'] },
        });
        return { status: () => 200 };
      },
    },
    context,
    network: persistNetwork,
    stageLog: async () => {},
    query: { origin: 'BLR', destination: 'BOM', travelDate: '2026-12-05' },
    attempt: 1,
    waitForMarkets: async () => null,
  }), error => error.code === 'MARKETS_UNAVAILABLE' && /Datadog RUM tracing headers/.test(error.message));
  assert.equal(persistLoads, 3);
});

test('loadHomepageWithRecovery retries transient bootstrap 503 blips and stops immediately on denials', async () => {
  const { selectAirport } = await import('../src/collect.mjs');
  const events = [];
  const network = [];
  const context = { clearCookies: async () => {} };
  let loads = 0;
  let resolveMarkets = null;
  const page = {
    goto: async () => {
      loads++;
      if (loads === 1) {
        network.push({ host: 'prod-bl.qp.akasaair.com', path: '/api/ibe/token/generateToken', status: 503 });
        resolveMarkets?.({ status: () => 200 });
      } else if (loads === 2) {
        resolveMarkets?.({ status: () => 503 });
      } else {
        resolveMarkets?.({ status: () => 200 });
      }
      return { status: () => 200 };
    },
  };
  const markets = await loadHomepageWithRecovery({
    page, context, network,
    stageLog: async stage => events.push(['stage', stage]),
    log: async (ev, detail) => events.push([ev, detail]),
    query: { origin: 'BLR', destination: 'DEL', travelDate: '2026-12-15' },
    attempt: 1,
    waitForMarkets: () => new Promise(resolve => { resolveMarkets = resolve; }),
    settle: async () => {},
  });
  assert.equal(markets.status(), 200);
  assert.equal(loads, 3);
  assert.equal(events.filter(([ev]) => ev === 'bootstrap_recovery').length, 2);

  // 403 on markets never retries even if bootstrap 503 also occurred.
  let deniedLoads = 0;
  await assert.rejects(() => loadHomepageWithRecovery({
    page: {
      goto: async () => { deniedLoads++; return { status: () => 200 }; },
    },
    context, network: [{ host: 'prod-bl.qp.akasaair.com', path: '/api/ibe/token/generateToken', status: 503 }],
    stageLog: async () => {},
    query: { origin: 'BLR', destination: 'DEL', travelDate: '2026-12-15' },
    attempt: 1,
    waitForMarkets: async () => ({ status: () => 403 }),
    settle: async () => {},
  }), { code: 'ACCESS_DENIED' });
  assert.equal(deniedLoads, 1);

  // selectAirport recovers once if an early keystroke left errInvalidAirportSearch visible after clicking the option.
  let value = '';
  let hasInvalidError = false;
  let clearCount = 0;
  let pickCount = 0;
  const fakeInput = {
    click: async () => {},
    fill: async v => {
      value = v;
      if (v === '') {
        clearCount++;
        if (clearCount >= 2) hasInvalidError = false;
      }
    },
    pressSequentially: async text => {
      value = text;
      if (clearCount === 1) hasInvalidError = true;
    },
    inputValue: async () => value,
    getAttribute: async () => 'true',
    locator: () => ({
      getByText: () => ({ isVisible: async () => hasInvalidError }),
    }),
  };
  const fakeOption = {
    waitFor: async () => {},
    isVisible: async () => true,
    click: async () => {
      pickCount++;
      value = 'Bengaluru (BLR)';
    },
  };
  const fakePage = {
    locator: selector => {
      if (selector === 'input[name="From"]') return fakeInput;
      if (selector === '[role="listbox"] li[role="option"]') return { first: () => ({ waitFor: async () => {} }) };
      return { filter: () => ({ first: () => fakeOption }) };
    },
  };
  await selectAirport(fakePage, 'From', 'BLR', 0, { settle: async () => {} });
  assert.equal(value, 'Bengaluru (BLR)');
  assert.equal(pickCount, 2);
  assert.equal(hasInvalidError, false);
});
