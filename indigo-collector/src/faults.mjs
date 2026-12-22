import { safeParseRetryAfter } from './retry-policy.mjs';

const BOOKING_RESOURCE = /\/booking\/|\/bookingwidgetsearchengine\/search|\/bw-(?:main|additional)\.json|\/book\/flight-select|\/v1\/setting\/indigowidgets|\/(?:login\/v\d+\/token\/validate|v\d+\/token\/refresh)/;

const SESSION_TOKEN_PATH = /\/(?:login\/v\d+\/token\/validate|v\d+\/token\/refresh)$/;

function isFlightSearchUrl(url) {
  try {
    const parsed = new URL(url);
    return (parsed.hostname === 'api-prod-flight-skyplus6e.goindigo.in' && parsed.pathname === '/v2/flight/search') ||
      (parsed.hostname === 'api-prod-skyplus.goindigo.in' && parsed.pathname === '/flightsearch/v3/flight/search');
  } catch { return false; }
}

export function isIndigoUrl(url) {
  try {
    const hostname = new URL(url).hostname;
    return hostname === 'goindigo.in' || hostname.endsWith('.goindigo.in');
  } catch {
    return false;
  }
}

export function isBookingResource(url) {
  try {
    const parsed = new URL(url);
    if (!isIndigoUrl(url)) return false;
    return BOOKING_RESOURCE.test(parsed.pathname) || isFlightSearchUrl(url) ||
      /^api-prod-flight-[a-z0-9-]+\.goindigo\.in$/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

export function isCriticalPageResource(url, resourceType) {
  if (isBookingResource(url)) return true;
  try {
    const parsed = new URL(url);
    return (resourceType === 'script' || resourceType === 'stylesheet') &&
      parsed.hostname === 'www.goindigo.in' &&
      parsed.pathname.startsWith('/etc.clientlibs/skyplus6ev2/clientlibs/clientlib-site/resources/');
  } catch {
    return false;
  }
}

export function networkAccessFault(net, startIndex) {
  const relevant = net.slice(startIndex).filter(item => Number.isFinite(item.status) && isBookingResource(item.url));
  // For CDP events, retain only the latest status per request. ExtraInfo and
  // responseReceived can report the same response, and retries can reuse a URL.
  const latest = new Map();
  for (const item of relevant) latest.set(item.requestId || Symbol(), item);
  const responses = [...latest.values()];
  const denied = responses.find(item => [401, 403].includes(item.status) &&
    !SESSION_TOKEN_PATH.test(new URL(item.url).pathname));
  if (denied)
    return { code: 'ACCESS_DENIED', detail: `IndiGo booking resource HTTP ${denied.status}: ${denied.url}` };
  const expired = responses.find(item => [401, 403].includes(item.status) &&
    SESSION_TOKEN_PATH.test(new URL(item.url).pathname));
  if (expired)
    return { code: 'SESSION_EXPIRED', detail: `IndiGo session refresh HTTP ${expired.status}: ${expired.url}` };
  const throttled = responses.find(item => item.status === 429);
  if (throttled) {
    const retryAfterSeconds = safeParseRetryAfter(throttled.responseMeta?.['retry-after'], throttled.at);
    return { code: 'RATE_LIMITED', detail: `IndiGo booking resource HTTP 429: ${throttled.url}`,
      ...(retryAfterSeconds === null ? {} : { retryAfterSeconds }) };
  }
  const serverError = responses.find(item => item.status >= 500 && item.status <= 599 && isFlightSearchUrl(item.url));
  if (serverError) return { code: 'SITE_NETWORK_FAILURE', detail: `IndiGo flight search HTTP ${serverError.status}: ${serverError.url}` };
  return null;
}

export function flightHttpFault(status, body) {
  if (status === 429) return { code: 'RATE_LIMITED', detail: 'IndiGo flight search HTTP 429' };
  if (status === 401) {
    try {
      const error = JSON.parse(body)?.errors;
      if (/core:Token:Invalid/i.test(`${error?.code || ''} ${error?.message || ''}`))
        return { code: 'SESSION_INVALID', detail: 'IndiGo flight-search token invalid (HTTP 401)' };
    } catch { /* A non-JSON 401 remains an access denial. */ }
  }
  if ([401, 403].includes(status))
    return { code: 'ACCESS_DENIED', detail: `IndiGo flight search HTTP ${status}` };
  return null;
}

export function flightSearchTransportFault(net, startIndex) {
  const failed = net.slice(startIndex).find(item => {
    if (!item.failed || !isIndigoUrl(item.url)) return false;
    try {
      const url = new URL(item.url);
      return isFlightSearchUrl(url.href);
    } catch { return false; }
  });
  return failed ? { code: 'SITE_NETWORK_FAILURE',
    detail: `IndiGo flight search request failed: ${failed.failed} at ${failed.url}` } : null;
}

export function proxyConnectionFault(resources, proxyConfigured) {
  if (!proxyConfigured) return null;
  const failureCodes = /(?:^|:)(ERR_(?:TUNNEL_CONNECTION_FAILED|PROXY_CONNECTION_FAILED|NO_SUPPORTED_PROXIES))\b/i;
  const item = resources.find(resource => resource?.failed &&
    failureCodes.test(String(resource.failed)) &&
    isCriticalPageResource(resource.url, resource.resourceType));
  if (!item) return null;
  let safeUrl = '[invalid-url]';
  try {
    const url = new URL(item.url);
    safeUrl = `${url.origin}${url.pathname}`;
  } catch { /* Keep the safe placeholder. */ }
  const code = String(item.failed).match(failureCodes)?.[1]?.toUpperCase();
  return { code: 'PROXY_CONNECTION_FAILED',
    detail: `Configured proxy connection failed (${code}) for critical IndiGo resource ${safeUrl}` };
}

export function preferFlightTransportFailure(code, flightFault) {
  return flightFault && ['EMPTY_RESULTS', 'RESULTS_UNVERIFIED', 'SEARCH_ERROR', 'TIMEOUT'].includes(code) ?
    flightFault.code : code;
}

export function stalledFlightSearchFault(resources) {
  const stalled = resources.find(item => {
    if (item.resourceType !== 'fetch' || !isIndigoUrl(item.url)) return false;
    try {
      const url = new URL(item.url);
      return isFlightSearchUrl(url.href);
    } catch { return false; }
  });
  return stalled ? { code: 'SITE_NETWORK_FAILURE',
    detail: `IndiGo flight search request did not receive a response before the result timeout: ${stalled.url}` } : null;
}

export function isNavigationTransportFailure(message) {
  return /page\.goto:.*(?:NS_ERROR_NET_RESET|NS_ERROR_FAILURE|ERR_CONNECTION_RESET|ERR_HTTP2_PROTOCOL_ERROR|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_NAME_NOT_RESOLVED|ERR_TIMED_OUT|ERR_CONNECTION_REFUSED|ERR_CONNECTION_ABORTED|ERR_CONNECTION_FAILED|ERR_ADDRESS_UNREACHABLE|ERR_NETWORK_IO_SUSPENDED)/s.test(String(message || ''));
}

export function stalledResultsDocumentFault(resources) {
  const stalled = resources.find(item => item.resourceType === 'document' &&
    isIndigoUrl(item.url) && new URL(item.url).pathname.endsWith('/book/flight-select.html'));
  return stalled ? { code: 'SITE_NETWORK_FAILURE',
    detail: `IndiGo results document did not finish loading: ${stalled.url}` } : null;
}
