import test from 'node:test';
import assert from 'node:assert/strict';
import { flightHttpFault, flightSearchTransportFault, isCriticalPageResource, isIndigoUrl, isNavigationTransportFailure, networkAccessFault, preferFlightTransportFailure, proxyConnectionFault, stalledFlightSearchFault, stalledResultsDocumentFault } from '../src/faults.mjs';

test('an invalid flight-search token is a session fault, not generic denial', () => {
  assert.equal(flightHttpFault(401, JSON.stringify({ errors: {
    code: 'core:Token:Invalid', message: 'core:Token:Invalid' } }))?.code, 'SESSION_INVALID');
  assert.equal(flightHttpFault(401, '{"error":"denied"}')?.code, 'ACCESS_DENIED');
  assert.equal(flightHttpFault(403, '')?.code, 'ACCESS_DENIED');
});

test('a denied flight-search request stops collection', () => {
  const fault = networkAccessFault([{ status: 403,
    url: 'https://api-prod-flight-skyplus6e.goindigo.in/v2/flight/search' }], 0);
  assert.equal(fault?.code, 'ACCESS_DENIED');
});

test('current v3 flight-search denial and server errors are recognized', () => {
  const url = 'https://api-prod-skyplus.goindigo.in/flightsearch/v3/flight/search';
  assert.equal(networkAccessFault([{ status: 403, url }], 0)?.code, 'ACCESS_DENIED');
  assert.equal(networkAccessFault([{ status: 503, url }], 0)?.code, 'SITE_NETWORK_FAILURE');
  assert.equal(flightSearchTransportFault([{ failed: 'ERR_RESET', url }], 0)?.code, 'SITE_NETWORK_FAILURE');
  assert.equal(stalledFlightSearchFault([{ resourceType: 'fetch', url }])?.code, 'SITE_NETWORK_FAILURE');
});

test('a later successful response supersedes a stale retry denial for the same request', () => {
  const url = 'https://api-prod-skyplus.goindigo.in/flightsearch/v3/flight/search';
  assert.equal(networkAccessFault([
    { requestId: 'retry', status: 403, url },
    { requestId: 'retry', status: 200, url }
  ], 0), null);
});

test('a denied airport search stops collection', () => {
  const fault = networkAccessFault([{ status: 403,
    url: 'https://api-prod-skyplus.goindigo.in/bookingwidgetsearchengine/search' }], 0);
  assert.equal(fault?.code, 'ACCESS_DENIED');
});

test('a reset flight-search request is a network failure, not an empty result', () => {
  const fault = flightSearchTransportFault([{ failed: 'NS_ERROR_NET_RESET',
    url: 'https://api-prod-flight-skyplus6e.goindigo.in/v2/flight/search' }], 0);
  assert.equal(fault?.code, 'SITE_NETWORK_FAILURE');
  assert.match(fault?.detail, /NS_ERROR_NET_RESET/);
});

test('an observed critical-site tunnel failure with a selected proxy is a proxy connection failure', () => {
  // Captured from proxyscrape-in-5 attempt 1, 2026-11-28: the booking shell's
  // critical clientlib script failed before the widget rendered.
  const captured = { failed: 'net::ERR_TUNNEL_CONNECTION_FAILED', resourceType: 'script',
    url: 'https://www.goindigo.in/etc.clientlibs/skyplus6ev2/clientlibs/clientlib-site/resources/5563/5563.9695ba41647b3ba8.js' };
  const fault = proxyConnectionFault([captured], true);
  assert.equal(fault?.code, 'PROXY_CONNECTION_FAILED');
  assert.match(fault?.detail, /ERR_TUNNEL_CONNECTION_FAILED/);
  assert.match(fault?.detail, /www\.goindigo\.in\/etc\.clientlibs\/skyplus6ev2/);
  assert.doesNotMatch(fault?.detail, /\?/);
});

test('tunnel failures without a selected proxy are not attributed to a proxy', () => {
  const captured = { failed: 'net::ERR_TUNNEL_CONNECTION_FAILED', resourceType: 'script',
    url: 'https://www.goindigo.in/etc.clientlibs/skyplus6ev2/clientlibs/clientlib-site/resources/5563/client.js' };
  assert.equal(proxyConnectionFault([captured], false), null);
});

test('generic HTTP/2, reset, timeout, certificate, and noncritical proxy failures are not proxy-classified', () => {
  const url = 'https://www.goindigo.in/etc.clientlibs/skyplus6ev2/clientlibs/clientlib-site/resources/5563/client.js';
  for (const failed of ['net::ERR_HTTP2_PROTOCOL_ERROR', 'net::ERR_CONNECTION_RESET',
    'net::ERR_TIMED_OUT', 'net::ERR_CERT_AUTHORITY_INVALID']) {
    assert.equal(proxyConnectionFault([{ failed, resourceType: 'script', url }], true), null, failed);
  }
  assert.equal(proxyConnectionFault([{ failed: 'net::ERR_TUNNEL_CONNECTION_FAILED',
    resourceType: 'image', url }], true), null);
});

test('a closed results page does not hide an observed flight transport failure', () => {
  const flightFault = { code: 'SITE_NETWORK_FAILURE', detail: 'flight POST failed' };
  assert.equal(preferFlightTransportFailure('SEARCH_ERROR', flightFault), 'SITE_NETWORK_FAILURE');
  assert.equal(preferFlightTransportFailure('EMPTY_RESULTS', flightFault), 'SITE_NETWORK_FAILURE');
  assert.equal(preferFlightTransportFailure('EMPTY_RESULTS', null), 'EMPTY_RESULTS');
  assert.equal(preferFlightTransportFailure('ACCESS_DENIED', flightFault), 'ACCESS_DENIED');
  assert.equal(preferFlightTransportFailure('CAPTCHA', flightFault), 'CAPTCHA');
});

test('a stalled IndiGo results document is a transport failure, not an empty result', () => {
  const fault = stalledResultsDocumentFault([{ resourceType: 'document',
    url: 'https://www.goindigo.in/content/skyplus6e/in/en/book/flight-select.html' }]);
  assert.equal(fault?.code, 'SITE_NETWORK_FAILURE');
  assert.equal(stalledResultsDocumentFault([{ resourceType: 'document',
    url: 'https://example.com/book/flight-select.html' }]), null);
});

test('a pending IndiGo flight request is a transport failure, not an empty result', () => {
  const pending = { resourceType: 'fetch',
    url: 'https://api-prod-flight-skyplus6e.goindigo.in/v2/flight/search' };
  assert.equal(stalledFlightSearchFault([pending])?.code, 'SITE_NETWORK_FAILURE');
  assert.equal(stalledFlightSearchFault([{ ...pending,
    url: 'https://example.com/v2/flight/search' }]), null);
});

test('HTTP 429 is rate limiting rather than an access block', () => {
  const fault = networkAccessFault([{ status: 429,
    url: 'https://api-prod-flight-skyplus6e.goindigo.in/v2/flight/search' }], 0);
  assert.equal(fault?.code, 'RATE_LIMITED');
});

test('a rate limit fault carries only a parsed Retry-After delay', () => {
  const url = 'https://api-prod-flight-skyplus6e.goindigo.in/v2/flight/search';
  const base = { status: 429, url, at: '2026-11-27T00:00:00.000Z' };
  assert.equal(networkAccessFault([{ ...base, responseMeta: { 'retry-after': '900' } }], 0)?.retryAfterSeconds, 900);
  assert.equal(networkAccessFault([{ ...base, responseMeta: { 'retry-after': 'Fri, 27 Nov 2026 00:15:00 GMT' } }], 0)?.retryAfterSeconds, 900);
  assert.equal('retryAfterSeconds' in networkAccessFault([{ ...base, responseMeta: { 'retry-after': 'secret-invalid' } }], 0), false);
  assert.equal('retryAfterSeconds' in networkAccessFault([{ ...base }], 0), false);
});

test('a failed session refresh is recorded as expiry', () => {
  const fault = networkAccessFault([{ status: 401,
    url: 'https://api-prod-session-skyplus6e.goindigo.in/v1/token/refresh' }], 0);
  assert.equal(fault?.code, 'SESSION_EXPIRED');
  const validateFault = networkAccessFault([{ status: 401,
    url: 'https://api-prod-session-skyplus6e.goindigo.in/login/v2/token/validate' }], 0);
  assert.equal(validateFault?.code, 'SESSION_EXPIRED');
});

test('an unrelated chat 403 does not block fare collection', () => {
  const fault = networkAccessFault([{ status: 403,
    url: 'https://6ewai.goindigo.in/sse/api/auth/guest' }], 0);
  assert.equal(fault, null);
});

test('a flight-search denial takes precedence over session expiry', () => {
  const fault = networkAccessFault([
    { status: 401, url: 'https://api-prod-session-skyplus6e.goindigo.in/v1/token/refresh' },
    { status: 403, url: 'https://api-prod-flight-skyplus6e.goindigo.in/v2/flight/search' }
  ], 0);
  assert.equal(fault?.code, 'ACCESS_DENIED');
});

test('a matching path on another domain is not an IndiGo booking resource', () => {
  const fault = networkAccessFault([{ status: 403,
    url: 'https://example.com/booking/remoteEntry.js' }], 0);
  assert.equal(fault, null);
});

test('an analytics URL mentioning IndiGo is not an IndiGo response', () => {
  assert.equal(isIndigoUrl('https://www.google.com/ccm/collect?url=https://www.goindigo.in/'), false);
});

test('tracks site code needed to render the booking form but ignores chat', () => {
  assert.equal(isCriticalPageResource('https://www.goindigo.in/etc.clientlibs/skyplus6ev2/clientlibs/clientlib-site/resources/5510/5510.js', 'script'), true);
  assert.equal(isCriticalPageResource('https://6ewai.goindigo.in/web-assets/chat.js', 'script'), false);
});

test('navigation disconnects and DNS/reset errors classify as transient transport failures', () => {
  for (const code of ['ERR_INTERNET_DISCONNECTED', 'ERR_NETWORK_CHANGED', 'ERR_NAME_NOT_RESOLVED',
    'ERR_HTTP2_PROTOCOL_ERROR', 'ERR_CONNECTION_RESET', 'NS_ERROR_NET_RESET']) {
    assert.equal(isNavigationTransportFailure(`page.goto: net::${code} at https://www.goindigo.in/`), true, code);
  }
  assert.equal(isNavigationTransportFailure('locator.click: Target closed'), false);
});
