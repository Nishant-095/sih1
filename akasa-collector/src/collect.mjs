#!/usr/bin/env node
import { newSearchPage, keepOnlySearchPage, prepareSearchProfile } from './browser-tabs.mjs';
import { observeBookingNetwork } from './network-diagnostics.mjs';
import { launchBrowser as launchOrdinaryChrome } from './chrome-session.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { parseSearchResponse, matchPageCards } from './parse.mjs';
import { verifySearch } from './verify.mjs';
import { chromeExecutable } from './browser-path.mjs';
import { emptyPageFacts, formQueryFacts, isEmptySearchResponse, verifySubmittedQuery,
  waitForEmptyResults } from './empty-results.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = 'https://www.akasaair.com/flight-booking';
const BOOKING_HOST = 'prod-bl.qp.akasaair.com';
const SEARCH_PATH = '/api/ibe/availability/search';
const MARKETS_PATH = '/api/nsk/v2/resources/markets';
const DATADOG_COOKIE = '_dd_s';
const DATADOG_COOKIE_DOMAIN = /(?:^|\.)akasaair\.com$/;
const DATADOG_HEADER_NAME = /^(?:x-datadog-|traceparent$|tracestate$)/i;
const MAX_DATADOG_BOOTSTRAP_LOADS = 3;
const DENIAL = new Set(['CAPTCHA', 'ACCESS_DENIED', 'RATE_LIMITED', 'SESSION_EXPIRED']);
const RETRYABLE = new Set(['TIMEOUT', 'SITE_NETWORK_FAILURE', 'MARKETS_UNAVAILABLE',
  'FORM_UNCONFIRMED', 'RESULTS_UNVERIFIED', 'AIRPORT_PICKER_UNAVAILABLE']);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const stamp = () => new Date().toISOString();
const hash = value => crypto.createHash('sha256').update(value).digest('hex');

export function parseArgs(args) {
  const options = { searches: [], browser: 'chrome', mode: 'headless', output: path.join(root, 'runs'),
    profile: null, proxy: null, proxyUser: null, proxyPassword: null,
    interactionDelayMs: 700, minIntervalMs: 10000, dateSearchIntervalMs: 10000, retries: 1 };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--headed') { options.mode = 'headed'; continue; }
    if (arg === '--headless') { options.mode = 'headless'; continue; }
    if (arg === '--background') { options.mode = 'background'; continue; }
    const value = args[++index];
    if (!value) throw new Error(`${arg} requires a value`);
    if (arg === '--search') {
      const match = /^([A-Z]{3}):([A-Z]{3}):(\d{4}-\d{2}-\d{2})$/.exec(value.toUpperCase());
      if (!match || match[1] === match[2] ||
          Number.isNaN(Date.parse(`${match[3]}T00:00:00Z`)) ||
          new Date(`${match[3]}T00:00:00Z`).toISOString().slice(0, 10) !== match[3])
        throw new Error(`Invalid search ${value}; use DEL:BOM:YYYY-MM-DD`);
      options.searches.push({ origin: match[1], destination: match[2], travelDate: match[3] });
    } else if (arg === '--output') options.output = path.resolve(value);
    else if (arg === '--profile') options.profile = path.resolve(value);
    else if (arg === '--proxy') options.proxy = value;
    else if (arg === '--proxy-user') options.proxyUser = value;
    else if (arg === '--proxy-password') options.proxyPassword = value;
    else if (arg === '--interaction-delay-ms') options.interactionDelayMs = Number(value);
    else if (arg === '--min-interval-ms') options.minIntervalMs = Number(value);
    else if (arg === '--date-search-interval-ms') options.dateSearchIntervalMs = Number(value);
    else if (arg === '--retries') options.retries = Number(value);
    else throw new Error(`Unknown option ${arg}`);
  }
  if (!options.searches.length) throw new Error('At least one --search is required');
  if (options.searches.length > 54) throw new Error('One run is limited to 54 searches');
  if (new Set(options.searches.map(query => `${query.origin}-${query.destination}`)).size > 1)
    throw new Error('One collector session is limited to one route; run each route separately');
  if (!Number.isInteger(options.interactionDelayMs) || options.interactionDelayMs < 0 ||
      options.interactionDelayMs > 10000) throw new Error('Invalid interaction delay');
  if (!Number.isInteger(options.minIntervalMs) || options.minIntervalMs < 0 ||
      options.minIntervalMs > 3600000) throw new Error('Invalid search interval');
  if (!Number.isInteger(options.dateSearchIntervalMs) || options.dateSearchIntervalMs < 1000 ||
      options.dateSearchIntervalMs > 3600000) throw new Error('Invalid date search interval');
  if (!Number.isInteger(options.retries) || options.retries < 0 || options.retries > 2)
    throw new Error('Retries must be 0, 1, or 2');
  if (options.proxy) {
    const url = new URL(options.proxy);
    if (!['http:', 'https:', 'socks5:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash)
      throw new Error('Proxy must be a plain HTTP, HTTPS, or SOCKS5 server URL');
  } else if (options.proxyUser || options.proxyPassword) {
    throw new Error('Proxy credentials require --proxy');
  }
  return options;
}

async function sourceFingerprint() {
  const files = ['src/collect.mjs', 'src/parse.mjs', 'src/verify.mjs', 'src/empty-results.mjs', 'src/browser-path.mjs', 'src/browser-tabs.mjs', 'src/background-display.mjs', 'src/network-diagnostics.mjs', 'src/chrome-session.mjs', 'src/user-agent-profile.mjs',
    'src/web-jobs.mjs', 'src/browser-admission.mjs', 'package-lock.json'];
  const contents = await Promise.all(files.map(file => fs.readFile(path.join(root, file))));
  return hash(Buffer.concat(contents));
}

async function writeJson(file, value) {
  await fs.writeFile(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}

async function savePage(page, directory, label) {
  const html = await page.content().catch(() => null);
  const screenshot = await page.screenshot({ fullPage: true, timeout: 15000 })
    .catch(() => page.screenshot({ fullPage: false, timeout: 5000 }).catch(() => null));
  if (html) await fs.writeFile(path.join(directory, `${label}.html`), html, { mode: 0o600 });
  if (screenshot) await fs.writeFile(path.join(directory, `${label}.png`), screenshot, { mode: 0o600 });
  return { html: html ? `${label}.html` : null, htmlSha256: html ? hash(html) : null,
    screenshot: screenshot ? `${label}.png` : null,
    screenshotSha256: screenshot ? hash(screenshot) : null };
}

export function classify(error, network, pageText = '') {
  if (/captcha|verify you are human|security challenge/i.test(pageText))
    return { code: 'CAPTCHA', detail: 'Akasa showed a challenge' };
  if (/access denied|request blocked|forbidden/i.test(pageText))
    return { code: 'ACCESS_DENIED', detail: 'Akasa showed an access block' };
  const booking = network.filter(item => item.host === 'prod-bl.qp.akasaair.com' &&
    /^\/api\/(ibe|nsk)\//.test(item.path));
  // A 200 homepage can still have its Next.js bootstrap denied. Without those
  // scripts the markets request is never sent; preserve the actual access block
  // instead of reporting a retryable missing markets response. Fonts, images,
  // analytics and ordinary asset 404s do not establish a booking access block.
  const bootstrap = network.filter(item => item.host === 'www.akasaair.com' &&
    /^\/_next\/static\/(?:chunks\/.*\.js|css\/.*\.css)$/.test(item.path));
  const deniedResponse = status => booking.find(item => item.status === status);
  const detail = response => `Akasa returned HTTP ${response.status} from ${response.path}`;
  const rateLimited = deniedResponse(429) || bootstrap.find(item => item.status === 429);
  if (rateLimited) return { code: 'RATE_LIMITED', detail: detail(rateLimited) };
  const accessDenied = deniedResponse(403) || bootstrap.find(item => item.status === 403);
  if (accessDenied) return { code: 'ACCESS_DENIED', detail: detail(accessDenied) };
  const unauthorized = deniedResponse(401);
  if (unauthorized) return { code: 'SESSION_EXPIRED', detail: detail(unauthorized) };
  const rejected = booking.find(item => item.status >= 400 && item.status < 500);
  if (rejected) return { code: 'SEARCH_REQUEST_REJECTED', detail: detail(rejected) };
  // A failed token/master-data preflight can leave the airport list empty even
  // when markets loaded. Keep the observed upstream error instead of blaming
  // the picker; the existing bounded network retry policy applies. Denials
  // above always take precedence and never enter that retry path.
  const unavailable = booking.find(item => item.status >= 500 && item.status < 600);
  if (unavailable) return { code: 'SITE_NETWORK_FAILURE', detail: detail(unavailable) };
  if (error.code) return { code: error.code, detail: error.message };
  if (/ERR_CERT_|CERTIFICATE_VERIFY_FAILED|certificate authority/i.test(error.message))
    return { code: 'TLS_TRUST_FAILURE', detail: error.message };
  if (/Timeout|timeout/i.test(error.message))
    return { code: 'TIMEOUT', detail: error.message };
  if (network.some(item => item.failed))
    return { code: 'SITE_NETWORK_FAILURE', detail: error.message };
  return { code: 'SEARCH_FAILED', detail: error.message };
}

function checkAccess(pageText, network) {
  const cause = classify(new Error('Page access check'), network, pageText);
  if (DENIAL.has(cause.code)) throw Object.assign(new Error(cause.detail), { code: cause.code });
}

export async function dismissCookieNotice(page, { waitMs = 0 } = {}) {
  const notice = page.locator('.ReactModal__Content[aria-labelledby="cookieNotice"]');
  if (waitMs) await notice.waitFor({state:'visible',timeout:waitMs}).catch(()=>{});
  if (!await notice.isVisible().catch(()=>false)) return false;
  // Close the site's cookie notice without choosing optional cookie consent.
  await notice.locator('button[name="Close"][aria-label="Close"]').click({timeout:3000});
  await notice.waitFor({state:'hidden',timeout:3000});
  return true;
}

async function chooseAirportOption(page, input, field, code, delayMs) {
  await input.click();
  // Wait briefly for hydrated market suggestions before typing so React does
  // not latch an early errInvalidAirportSearch while markets are still empty.
  if (typeof page.waitForFunction === 'function')
    await page.waitForFunction(() =>
      document.querySelectorAll('[role="listbox"] li[role="option"]').length > 0,
    null, { timeout: 5000 }).catch(() => {});
  await input.fill('');
  await input.pressSequentially(code, { delay: Math.max(75, Math.min(180, delayMs / 5)) });
  const option = page.locator(`li[id="option-${code}"][role="option"], li[id="${code}"]`)
    .filter({ visible: true }).first();
  // The booking form can finish hydrating after its markets request. That
  // replaces the focused input and closes the picker while preserving its
  // typed value. Reopen the same picker once before declaring it unavailable;
  // this never submits a flight search or reloads an access-denied page.
  try { await option.waitFor({ state: 'visible', timeout: 2500 }); }
  catch {
    if (!await option.isVisible().catch(() => false) &&
        await input.getAttribute('aria-expanded') === 'false') await input.click();
  }
  await option.waitFor({ state: 'visible', timeout: 9500 }).catch(() => {
    throw Object.assign(new Error(`${field} airport ${code} did not appear in Akasa suggestions`),
      { code: 'AIRPORT_PICKER_UNAVAILABLE' });
  });
  // Select as soon as the exact option is ready. The current site's focusout
  // handler can close an otherwise ready dropdown during a fixed pause.
  try { await option.click({ timeout: 2500 }); }
  catch (error) {
    if (await input.getAttribute('aria-expanded') !== 'false' ||
        await input.inputValue() !== code) throw error;
    await input.click();
    await option.click({ timeout: 5000 });
  }
}

export async function selectAirport(page, field, code, delayMs, { settle = sleep } = {}) {
  const input = page.locator(`input[name="${field}"]`);
  const fieldError = typeof input.locator === 'function'
    ? input.locator('xpath=..').getByText(/Please enter a valid airport\/city name|errInvalidAirportSearch/i)
    : null;
  for (let pickAttempt = 1; pickAttempt <= 2; pickAttempt++) {
    await chooseAirportOption(page, input, field, code, delayMs);
    if (!await fieldError?.isVisible?.().catch(() => false) || pickAttempt === 2) break;
    // Akasa's onItemClick does not clear errInvalidAirportSearch left over
    // from an early keystroke; clearing a non-empty value triggers onChange("").
    await settle(Math.max(400, delayMs));
  }
  const value = await input.inputValue();
  if (!value.endsWith(`(${code})`))
    throw Object.assign(new Error(`${field} airport displayed ${value || 'nothing'} instead of ${code}`),
      { code: 'FORM_UNCONFIRMED' });
  if (await fieldError?.isVisible?.().catch(() => false))
    throw Object.assign(new Error(`${field} airport kept invalid-airport validation error for ${value}`),
      { code: 'FORM_UNCONFIRMED' });
}

function dayLabel(isoDate) {
  const date = new Date(`${isoDate}T12:00:00Z`);
  const day = date.getUTCDate();
  const suffix = day % 10 === 1 && day !== 11 ? 'st' :
    day % 10 === 2 && day !== 12 ? 'nd' : day % 10 === 3 && day !== 13 ? 'rd' : 'th';
  const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(date);
  const month = new Intl.DateTimeFormat('en-US', { month: 'long', timeZone: 'UTC' }).format(date);
  return `Choose ${weekday}, ${month} ${day}${suffix}, ${date.getUTCFullYear()}`;
}

export function matchesDateInput(value, isoDate) {
  const match = String(value).match(/(?:^|,\s*)(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
  if (!match) return false;
  const date = new Date(`${isoDate}T12:00:00Z`);
  const month = new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' }).format(date);
  return Number(match[1]) === date.getUTCDate() &&
    match[2].slice(0, 3).toLowerCase() === month.slice(0, 3).toLowerCase() &&
    Number(match[3]) === date.getUTCFullYear();
}

export function marketsResponseFailure(response) {
  const status = response.status();
  const detail = `Akasa returned HTTP ${status} from ${MARKETS_PATH}`;
  if (status === 401) return { code: 'SESSION_EXPIRED', detail };
  if (status === 403) return { code: 'ACCESS_DENIED', detail };
  if (status === 429) return { code: 'RATE_LIMITED', detail };
  if (status !== 200) return { code: 'MARKETS_UNAVAILABLE', detail };
  return null;
}

export function isDatadogPreflightFailure(network = []) {
  if (!Array.isArray(network) || !network.length) return false;
  // Never treat genuine HTTP 4xx/5xx denials or bootstrap blocks as a Datadog header preflight issue.
  const hasHttpError = network.some(item => item.status >= 400 &&
    (item.host === BOOKING_HOST || (item.host === 'www.akasaair.com' &&
      /^\/_next\/static\/(?:chunks\/.*\.js|css\/.*\.css)$/.test(item.path || ''))));
  if (hasHttpError) return false;
  return network.some(item => item.host === BOOKING_HOST &&
    item.corsError === 'HeaderDisallowedByPreflightResponse' &&
    Array.isArray(item.requestShape?.headerNames) &&
    item.requestShape.headerNames.some(name => DATADOG_HEADER_NAME.test(name)));
}

export async function clearDatadogSessionCookie(context) {
  // Akasa's Datadog RUM SDK stores session sampling in _dd_s; when sampled (rum=1)
  // it injects tracing headers onto prod-bl requests that prod-bl CORS rejects.
  await context?.clearCookies?.({ name: DATADOG_COOKIE, domain: DATADOG_COOKIE_DOMAIN }).catch(() => {});
}

export async function waitForMarketsResponse(page, timeoutMs = 30000) {
  return page.waitForResponse(response => response.url().includes(MARKETS_PATH),
    { timeout: timeoutMs }).catch(() => null);
}

export async function waitForBootstrapMarkets(page, timeoutMs = 30000, settleMs = 1200) {
  let timer = null;
  let settleTimer = null;
  let finish;
  const onResponse = response => {
    if (response.url().includes(MARKETS_PATH)) finish(response);
  };
  const onFailed = request => {
    if (request.url().includes(MARKETS_PATH) && !settleTimer)
      settleTimer = setTimeout(() => finish(null), settleMs);
  };
  try {
    return await new Promise(resolve => {
      let settled = false;
      finish = value => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      timer = setTimeout(() => finish(null), timeoutMs);
      page.on('response', onResponse);
      page.on('requestfailed', onFailed);
    });
  } finally {
    clearTimeout(timer);
    clearTimeout(settleTimer);
    page.off('response', onResponse);
    page.off('requestfailed', onFailed);
  }
}

function hasBootstrapDenial(network = []) {
  return Array.isArray(network) && network.some(item =>
    (item.host === BOOKING_HOST && /^\/api\/(?:ibe|nsk)\//.test(item.path || '') &&
      [401, 403, 429].includes(item.status)) ||
    (item.host === 'www.akasaair.com' &&
      /^\/_next\/static\/(?:chunks\/.*\.js|css\/.*\.css)$/.test(item.path || '') &&
      [403, 429].includes(item.status)));
}

function hasBootstrap5xx(network = []) {
  return !hasBootstrapDenial(network) && Array.isArray(network) && network.some(item =>
    item.host === BOOKING_HOST && /^\/api\/(?:ibe|nsk)\//.test(item.path || '') &&
    item.status >= 500 && item.status < 600);
}

export async function loadHomepageWithRecovery({ page, context, network, stageLog, log, query, attempt,
    waitForMarkets = waitForBootstrapMarkets, settle = sleep }) {
  for (let loadAttempt = 1; loadAttempt <= MAX_DATADOG_BOOTSTRAP_LOADS; loadAttempt++) {
    await clearDatadogSessionCookie(context);
    const markets = waitForMarkets(page);
    const home = await page.goto(HOME, { waitUntil: 'domcontentloaded', timeout: 45000 });
    if (loadAttempt === 1) await stageLog?.('homepage_loaded');
    if (home?.status() === 403) throw Object.assign(new Error('Akasa homepage returned 403'),
      { code: 'ACCESS_DENIED' });
    if (home?.status() === 429) throw Object.assign(new Error('Akasa homepage returned 429'),
      { code: 'RATE_LIMITED' });
    const marketsResponse = await markets;
    const marketsFailure = marketsResponse ? marketsResponseFailure(marketsResponse) : null;
    if (marketsFailure && [401, 403, 429].includes(marketsResponse.status()))
      throw Object.assign(new Error(marketsFailure.detail), marketsFailure);
    const bootstrap5xx = hasBootstrap5xx(network) || (marketsResponse && marketsResponse.status() >= 500) ||
      (home?.status() >= 500 && !hasBootstrapDenial(network));
    if (marketsResponse && !marketsFailure && !bootstrap5xx) return marketsResponse;
    const datadogBlocked = isDatadogPreflightFailure(network);
    if ((datadogBlocked || bootstrap5xx) && !hasBootstrapDenial(network) && loadAttempt < MAX_DATADOG_BOOTSTRAP_LOADS) {
      const reason = datadogBlocked ? 'datadog_preflight_cors' : 'bootstrap_5xx';
      await log?.('bootstrap_recovery', { query, attempt, loadAttempt, reason });
      if (bootstrap5xx) await settle(1500 * loadAttempt);
      network.length = 0;
      await clearDatadogSessionCookie(context);
      continue;
    }
    if (marketsFailure) throw Object.assign(new Error(marketsFailure.detail), marketsFailure);
    const detail = datadogBlocked
      ? `No response arrived from ${MARKETS_PATH} (Datadog RUM tracing headers rejected by CORS preflight)`
      : `No response arrived from ${MARKETS_PATH}`;
    throw Object.assign(new Error(detail), { code: 'MARKETS_UNAVAILABLE' });
  }
}

async function selectDate(page, isoDate, delayMs) {
  await page.locator('input[name="DepartureDate"]').click();
  const day = page.locator(`[role="gridcell"][aria-label="${dayLabel(isoDate)}"]:not(.react-datepicker__day--outside-month)`);
  const month = page.locator('.react-datepicker__current-month').filter({ visible: true }).first();
  for (let step = 0; step < 13 && !await day.isVisible().catch(() => false); step++) {
    const before = await month.innerText().catch(() => null);
    await page.locator('.react-datepicker__navigation--next').first().click({ timeout: 5000 })
      .catch(() => { throw Object.assign(new Error(`Akasa next-month control was unavailable at ${before}`),
        { code: 'CALENDAR_NAVIGATION_FAILED' }); });
    await page.waitForFunction(previous => {
      const heading = document.querySelector('.react-datepicker__current-month');
      return heading && heading.textContent !== previous;
    }, before, { timeout: 3500 }).catch(() => {
      throw Object.assign(new Error(`Akasa calendar did not advance from ${before}`),
        { code: 'CALENDAR_NAVIGATION_FAILED' });
    });
    await sleep(delayMs);
  }
  if (!await day.isVisible().catch(() => false))
    throw Object.assign(new Error(`Akasa calendar did not show ${isoDate}`), { code: 'DATE_UNAVAILABLE' });
  await day.click();
  const value = await page.locator('input[name="DepartureDate"]').inputValue();
  if (!matchesDateInput(value, isoDate)) throw Object.assign(new Error(`Departure date mismatch: ${value}`),
    { code: 'FORM_UNCONFIRMED' });
}

export async function openEditDateControls(page, query, delayMs = 0, { timeoutMs = 15000 } = {}) {
  const edit = page.getByRole('button', { name: 'Modify', exact: true }).filter({ visible: true }).first();
  await edit.waitFor({ state: 'visible', timeout: timeoutMs });
  await edit.click({ timeout: 10000 });
  const from = page.locator('input[name="From"]');
  await from.waitFor({ state: 'visible', timeout: 10000 });
  await selectDate(page, query.travelDate, delayMs);
  const origin = await from.inputValue();
  const destination = await page.locator('input[name="To"]').inputValue();
  if (!origin.endsWith(`(${query.origin})`) || !destination.endsWith(`(${query.destination})`))
    throw Object.assign(new Error(`Akasa edit form changed route: ${origin} to ${destination}`),
      { code: 'FORM_UNCONFIRMED' });
  const search = page.locator('button[name="Search Flights"]').filter({ visible: true }).last();
  if (await search.count()) return search;
  return page.getByRole('button', { name: 'Modify', exact: true }).filter({ visible: true }).last();
}

async function loadCards(page, expected) {
  const locator = page.locator('[aria-label="flight card"]');
  await locator.first().waitFor({ state: 'visible', timeout: 30000 });
  let stagnant = 0, previous = -1;
  for (let attempt = 0; attempt < 8; attempt++) {
    const count = await locator.count();
    if (count >= expected) break;
    if (count === previous) stagnant++; else stagnant = 0;
    if (stagnant >= 2) break;
    previous = count;
    await locator.last().scrollIntoViewIfNeeded();
    await sleep(900);
  }
  const cards = [];
  for (const [index, element] of (await locator.all()).entries())
    cards.push({ index, text: await element.innerText(),
      times: (await element.locator('h2').allTextContents()).map(value => value.trim()),
      html: await element.evaluate(node => node.outerHTML) });
  return cards;
}

async function collectAttempt(context, query, directory, options, log, attempt, routePage = null) {
  const attemptStartedAt = stamp();
  const page = routePage || await newSearchPage(context);
  const network = [];
  const diagnostics = await observeBookingNetwork(context, page, network);
  let stage = 'browser_ready';
  const stageLog = async value => { stage = value; await log('stage', { query, attempt, stage: value }); };
  await stageLog('browser_ready');
  const siteUrl = url => {
    try { const parsed = new URL(url); return parsed.hostname.endsWith('akasaair.com') ?
      { host: parsed.hostname, path: parsed.pathname } : null; } catch { return null; }
  };
  const onResponse = response => {
    const site = siteUrl(response.url());
    if (!site) return;
    const record = { at: stamp(), ...site, method: response.request().method(),
      status: response.status() };
    if (record.status >= 400) network.push(record);
  };
  const onRequestFailed = request => {
    const site = siteUrl(request.url());
    if (site) network.push({ at: stamp(), ...site, method: request.method(),
      failed: request.failure()?.errorText || 'unknown' });
  };
  page.on('response', onResponse);
  page.on('requestfailed', onRequestFailed);
  let requestStartedAt = null;
  let request = null;
  try {
    let submit;
    if (routePage) {
      await stageLog('edit_widget_ready');
      submit = await openEditDateControls(page, query, options.interactionDelayMs);
    } else {
      await loadHomepageWithRecovery({ page, context, network, stageLog, log, query, attempt });
      await page.locator('input[name="From"]').waitFor({ state: 'visible', timeout: 15000 });
      await stageLog('markets_ready');
      await dismissCookieNotice(page, {waitMs:2000});
      await savePage(page, directory, `home-attempt-${attempt}`);
      await sleep(options.interactionDelayMs);
      await selectAirport(page, 'From', query.origin, options.interactionDelayMs);
      await dismissCookieNotice(page);
      await selectAirport(page, 'To', query.destination, options.interactionDelayMs);
      await selectDate(page, query.travelDate, options.interactionDelayMs);
      submit = page.locator('button[name="Search Flights"]');
    }
    const from = await page.locator('input[name="From"]').inputValue();
    const to = await page.locator('input[name="To"]').inputValue();
    const disabled = await submit.isDisabled();
    if (!from.endsWith(`(${query.origin})`) || !to.endsWith(`(${query.destination})`) || disabled) {
      const pageText = await page.locator('body').innerText().catch(() => '');
      const validation = pageText.match(/Please enter a valid airport\/city name|errInvalidAirportSearch/gi) || [];
      throw Object.assign(new Error(`Akasa did not confirm route/date: From=${from || 'empty'}, ` +
        `To=${to || 'empty'}, searchDisabled=${disabled}, airportErrors=${validation.length}`),
      { code: 'FORM_UNCONFIRMED' });
    }
    await stageLog('form_confirmed');
    const formEvidence = await savePage(page, directory, `form-attempt-${attempt}`);
    const formCapturedAt = stamp();
    checkAccess(await page.locator('body').innerText(), network);
    const responseWait = page.waitForResponse(response => {
      const site = siteUrl(response.url());
      return site?.host === 'prod-bl.qp.akasaair.com' && site.path === SEARCH_PATH &&
        response.request().method() === 'POST';
    }, { timeout: 65000 }).catch(() => null);
    let submittedAt = null;
    await submit.click();
    await stageLog('search_submitted');
    const outcome = await Promise.race([responseWait.then(response => ({response})),
      diagnostics.failure.then(failure => ({failure}))]);
    if (outcome.failure) throw Object.assign(new Error(`Akasa returned HTTP ${outcome.failure.status} from ${outcome.failure.path}`),
      { code: outcome.failure.status >= 500 ? 'SITE_NETWORK_FAILURE' : 'SEARCH_REQUEST_REJECTED' });
    const response = outcome.response;
    const responseReceivedAt = stamp();
    if (!response) {
      const detail = isDatadogPreflightFailure(network)
        ? 'No Akasa flight-search response arrived (Datadog RUM tracing headers rejected by CORS preflight)'
        : 'No Akasa flight-search response arrived';
      throw Object.assign(new Error(detail), { code: 'SITE_NETWORK_FAILURE' });
    }
    request = response.request();
    requestStartedAt = new Date(request.timing().startTime).toISOString();
    if (response.status() === 403) throw Object.assign(new Error('Akasa flight search returned 403'),
      { code: 'ACCESS_DENIED' });
    if (response.status() === 429) throw Object.assign(new Error('Akasa flight search returned 429'),
      { code: 'RATE_LIMITED' });
    if (response.status() === 401) throw Object.assign(new Error('Akasa flight search returned 401'),
      { code: 'SESSION_EXPIRED' });
    if (response.status() !== 200) throw Object.assign(new Error(`Akasa flight search returned ${response.status()}`),
      { code: 'SITE_NETWORK_FAILURE' });
    submittedAt = requestStartedAt;
    const body = await response.text().catch(() => null);
    if (!body) throw Object.assign(new Error('Akasa flight response body could not be read'),
      { code: 'FARE_RESPONSE_UNVERIFIED' });
    const received = { body };
    await fs.writeFile(path.join(directory, `flight-search-attempt-${attempt}.json`), body,
      { mode: 0o600 });
    const journeys = parseSearchResponse(body, query);
    if (!journeys.length) {
      const requestBody = request.postData();
      const requestFile = `flight-request-attempt-${attempt}.json`;
      if (requestBody) await fs.writeFile(path.join(directory, requestFile), requestBody, { mode: 0o600 });
      const formHtml = formEvidence.html ? await fs.readFile(path.join(directory, formEvidence.html), 'utf8') : '';
      const form = formQueryFacts(formHtml, query);
      // Wait for the official terminal page state before considering success.
      // Empty API data can arrive while the result page is still a loader.
      if (!isEmptySearchResponse(body) || !form || !requestBody)
        throw Object.assign(new Error('Akasa empty response lacks exact submitted-query provenance'),
          { code: 'EMPTY_RESULTS' });
      await stageLog('airline_response_verified');
      await page.waitForURL(/\/flight-search(?:[/?#]|$)/, { timeout: 30000 });
      const emptyState = await waitForEmptyResults(page, query, form, {
        checkAccess: async () => {
          await dismissCookieNotice(page);
          checkAccess(await page.locator('body').innerText(), network);
        } });
      await stageLog('results_rendered');
      const pageEvidence = await savePage(page, directory, `results-attempt-${attempt}`);
      if (!pageEvidence.html || !pageEvidence.screenshot || !formEvidence.html || !formEvidence.screenshot)
        throw Object.assign(new Error('Empty result page or submitted-form evidence is incomplete'),
          { code: 'EVIDENCE_CAPTURE_FAILED' });
      const savedPage = await fs.readFile(path.join(directory, pageEvidence.html), 'utf8');
      if (!emptyPageFacts(savedPage, query, form).ok)
        throw Object.assign(new Error('Akasa empty state changed before evidence capture'), { code: 'EMPTY_RESULTS' });
      if (!verifySubmittedQuery(requestBody, query))
        throw Object.assign(new Error('Akasa empty response lacks exact submitted-query provenance'), { code: 'EMPTY_RESULTS' });
      checkAccess(await page.locator('body').innerText(), network);
      const collectedAt = stamp();
      const provenanceFile = `empty-proof-attempt-${attempt}.json`;
      const provenance = { query, attemptStartedAt, formCapturedAt, submittedAt,
        requestStartedAt, responseReceivedAt,
        resultsCapturedAt: collectedAt, requestMethod: request.method(),
        requestUrl: `${new URL(response.url()).origin}${SEARCH_PATH}`, responseStatus: response.status(),
        requestSha256: hash(requestBody), responseSha256: hash(body),
        formSha256: formEvidence.htmlSha256, resultPageSha256: pageEvidence.htmlSha256,
        passengers: { adults: 1, children: 0, infants: 0 } };
      const provenanceBody = JSON.stringify(provenance, null, 2) + '\n';
      await fs.writeFile(path.join(directory, provenanceFile), provenanceBody, { mode: 0o600 });
      options._routePage = page;
      return { status: 'empty', stage, cause: null, query, collectedAt,
        expectedJourneys: 0, pageRows: 0, nearbyRows: 0, fares: [], issues: [],
        emptyReason: 'NO_FLIGHTS_AVAILABLE', emptyState,
        emptyEvidence: { resultPage: pageEvidence.html, resultPageSha256: pageEvidence.htmlSha256,
          resultScreenshot: pageEvidence.screenshot, resultScreenshotSha256: pageEvidence.screenshotSha256,
          airlineResponse: `flight-search-attempt-${attempt}.json`, airlineResponseSha256: hash(body),
          submittedRequest: requestFile, submittedRequestSha256: hash(requestBody),
          requestMethod: request.method(), requestUrl: `${new URL(response.url()).origin}${SEARCH_PATH}`,
          responseStatus: response.status(), formPage: formEvidence.html,
          formPageSha256: formEvidence.htmlSha256, formScreenshot: formEvidence.screenshot,
          formScreenshotSha256: formEvidence.screenshotSha256,
          provenance: provenanceFile, provenanceSha256: hash(provenanceBody) },
        sourcePage: page.url(), network, attempt, requestStartedAt };
    }
    await stageLog('airline_response_verified');
    await page.waitForURL(/\/flight-search/, { timeout: 30000 });
    const cards = await loadCards(page, journeys.length);
    await stageLog('results_rendered');
    const pageEvidence = await savePage(page, directory, `results-attempt-${attempt}`);
    if (!pageEvidence.html || !pageEvidence.screenshot)
      throw Object.assign(new Error('Result page evidence is incomplete'),
        { code: 'EVIDENCE_CAPTURE_FAILED' });
    const matched = matchPageCards(journeys, cards, query, stamp());
    const requestBody = request.postData();
    if (!requestBody || !verifySubmittedQuery(requestBody, query))
      throw Object.assign(new Error('Akasa fare response lacks exact submitted route/date provenance'),
        { code: 'FARE_RESPONSE_UNVERIFIED' });
    const requestFile = `flight-request-attempt-${attempt}.json`;
    await fs.writeFile(path.join(directory, requestFile), requestBody, { mode: 0o600 });
    const savedForm = formEvidence.html ? await fs.readFile(path.join(directory, formEvidence.html), 'utf8') : '';
    if (!formQueryFacts(savedForm, query))
      throw Object.assign(new Error('Akasa submitted form does not confirm the exact route and date'),
        { code: 'FORM_UNCONFIRMED' });
    for (const card of cards)
      await fs.writeFile(path.join(directory, `row-${String(card.index + 1).padStart(3, '0')}.html`),
        card.html, { mode: 0o600 });
    const fares = matched.fares.map(fare => ({ ...fare,
      evidence: { resultPage: pageEvidence.html,
        resultPageSha256: pageEvidence.htmlSha256,
        resultScreenshot: pageEvidence.screenshot,
        resultScreenshotSha256: pageEvidence.screenshotSha256,
        rowHtml: `row-${String(fare.rowIndex + 1).padStart(3, '0')}.html`,
        rowHtmlSha256: hash(cards[fare.rowIndex].html),
        airlineResponse: `flight-search-attempt-${attempt}.json`,
        airlineResponseSha256: hash(received.body),
        submittedRequest: requestFile,
        submittedRequestSha256: hash(requestBody),
        formPage: formEvidence.html,
        formPageSha256: formEvidence.htmlSha256 } }));
    const status = matched.complete ? 'ok' : 'partial';
    if (!matched.complete) await stageLog('verification_partial');
    options._routePage = page;
    return { status, stage, cause: matched.complete ? null :
      { code: 'RESULTS_UNVERIFIED', detail: 'Some airline journeys could not be matched to displayed cards' },
      query, collectedAt: stamp(), requestStartedAt, expectedJourneys: matched.expectedJourneys,
      pageRows: matched.pageRows, nearbyRows: matched.nearbyRows,
      fares, issues: matched.issues,
      sourcePage: page.url(), network, attempt };
  } catch (error) {
    if (isDatadogPreflightFailure(network)) await clearDatadogSessionCookie(context);
    const text = await page.locator('body').innerText().catch(() => '');
    const cause = classify(error, network, text);
    // Do not reuse a broken or error-state page for subsequent route-batch dates.
    options._routePage = null;
    const failureEvidence = await savePage(page, directory, `failure-attempt-${attempt}`);
    await log('failure', { query, attempt, stage, cause, network });
    return { status: DENIAL.has(cause.code) ? 'blocked' : 'failed', stage, cause,
      query, collectedAt: stamp(), requestStartedAt, fares: [], issues: [], network,
      failureEvidence, attempt };
  } finally {
    page.off('response', onResponse);
    page.off('requestfailed', onRequestFailed);
    await diagnostics.close();
    await keepOnlySearchPage(context, page);
  }
}

export async function launchBrowser(profile, options) {
  if (options.mode === 'background' && (options.browser ?? 'chrome') !== 'chrome')
    throw new Error('Virtual display mode requires Chrome.');
  const proxy = process.env.AIRFARE_CHROME_PROXY_SERVER ?
    await import('../../central-panel/bridge/proxy-observation.mjs') : null;
  profile = proxy?.profileForRoute(profile) || profile;
  if (options.mode === 'headless' && !options.proxy)
    return launchOrdinaryChrome(profile, {browser:'chrome', mode:'headless',
      browserLauncher:'cdp', userAgentProfile:'chrome-compatible'});
  if (options.mode === 'background')
    return launchOrdinaryChrome(profile, {browser:'chrome', mode:'background',
      ...(options.proxy ? { proxy: { server: options.proxy,
        ...(options.proxyUser ? { username: options.proxyUser } : {}),
        ...(options.proxyPassword ? { password: options.proxyPassword } : {}) } } : {})});
  await prepareSearchProfile(profile);
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: chromeExecutable(),
    args: [...(proxy?.browserProxyArgs() || []), '--disable-setuid-sandbox'],
    headless: options.mode === 'headless', viewport: { width: 1440, height: 900 },
    ...(options.proxy ? { proxy: { server: options.proxy,
      ...(options.proxyUser ? { username: options.proxyUser } : {}),
      ...(options.proxyPassword ? { password: options.proxyPassword } : {}) } } : {})
  });
  try { await proxy?.verifyBrowserProxy(context); } catch (error) { await context.close(); throw error; }
  return {context, profile, close:()=>context.close()};
}

export async function collect(options) {
  const id = `${stamp().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  const runDir = path.join(options.output, id);
  await fs.mkdir(runDir, { recursive: true, mode: 0o700 });
  const manifest = { id, startedAt: stamp(), finishedAt: null,
    source: HOME, sourceFingerprint: await sourceFingerprint(),
    browserMode: options.mode, browserDisplay: options.mode === 'background' ? 'virtual' : options.mode,
    nativeHeadless: options.mode === 'headless', profile: options.profile || path.join(root, '.session',
      options.mode === 'headless' && !options.proxy ? 'headless-cdp-v1' : options.mode),
    proxyConfigured: Boolean(options.proxy || process.env.AIRFARE_CHROME_PROXY_SERVER),
    proxyServer: options.proxy || null,
    interactionDelayMs: options.interactionDelayMs, minIntervalMs: options.minIntervalMs,
    dateSearchIntervalMs: options.dateSearchIntervalMs,
    searches: options.searches, status: 'running' };
  await writeJson(path.join(runDir, 'manifest.json'), manifest);
  console.log(`RUN_DIR=${runDir}`);
  const log = async (event, detail) => {
    const query = detail.query;
    const routeIndex = query ? options.searches.filter(item => item.origin === query.origin &&
      item.destination === query.destination).findIndex(item => item.travelDate === query.travelDate) + 1 : null;
    const batchIndex = query ? options.searches.findIndex(item => item.origin === query.origin &&
      item.destination === query.destination && item.travelDate === query.travelDate) + 1 : null;
    const record = { at: stamp(), event, ...(query ? { batchIndex, routeBatchIndex: routeIndex } : {}), ...detail };
    await fs.appendFile(path.join(runDir, 'events.ndjson'), JSON.stringify(record) + '\n',
      { mode: 0o600 });
    console.log(JSON.stringify(record));
  };
  let context, browserSession;
  let lastSearchAt = 0;
  try {
    browserSession = await launchBrowser(manifest.profile, options);
    manifest.profile = browserSession.profile || manifest.profile;
    context = browserSession.context;
    manifest.browserVersion = context.browser()?.version() || null;
    manifest.browserProcess = browserSession.processEvidence || null;
    if (browserSession.virtualDisplay) {
      manifest.virtualDisplay = browserSession.virtualDisplay.evidence;
      await writeJson(path.join(runDir, 'virtual-display.json'), browserSession.virtualDisplay.evidence);
    }
    await writeJson(path.join(runDir, 'manifest.json'), manifest);
  } catch (error) {
    await browserSession?.close().catch(() => {});
    if (browserSession?.virtualDisplay) {
      manifest.virtualDisplay = browserSession.virtualDisplay.evidence;
      await writeJson(path.join(runDir, 'virtual-display.json'), manifest.virtualDisplay);
    }
    const code = 'BROWSER_START_FAILED';
    await log('browser_failure', { cause: { code, detail: error.message } });
    for (const [index, query] of options.searches.entries()) {
      const directory = path.join(runDir,
        `${String(index + 1).padStart(2, '0')}-${query.origin}-${query.destination}-${query.travelDate}`);
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      await writeJson(path.join(directory, 'result.json'), { query, status: 'failed',
        collectedAt: stamp(), fares: [], cause: { code, detail: error.message } });
    }
    manifest.status = 'failed'; manifest.finishedAt = stamp();
    await writeJson(path.join(runDir, 'manifest.json'), manifest);
    return { runDir, manifest };
  }
  try {
    for (const [index, query] of options.searches.entries()) {
      const directory = path.join(runDir,
        `${String(index + 1).padStart(2, '0')}-${query.origin}-${query.destination}-${query.travelDate}`);
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      let result;
      for (let attempt = 1; attempt <= options.retries + 1; attempt++) {
        const requestedGap = index > 0 ? Math.max(options.minIntervalMs, options.dateSearchIntervalMs) : options.minIntervalMs;
        const gap = requestedGap - (Date.now() - lastSearchAt);
        if (gap > 0) await sleep(gap);
        await log('search_start', { query, attempt, batchIndex: index + 1,
          routeBatchIndex: options.searches.filter(item => item.origin === query.origin &&
            item.destination === query.destination).findIndex(item => item.travelDate === query.travelDate) + 1 });
        result = await collectAttempt(context, query, directory, options, log, attempt, options._routePage || null);
        lastSearchAt = Date.parse(result.requestStartedAt) || Date.now();
        if (['ok', 'empty', 'partial'].includes(result.status) ||
            DENIAL.has(result.cause?.code) || !RETRYABLE.has(result.cause?.code) ||
            attempt > options.retries) break;
        const backoffMs = Math.min(12000, 2000 * 2 ** (attempt - 1));
        await log('backoff', { query, attempt, cause: result.cause.code, backoffMs });
        await sleep(backoffMs);
      }
      await writeJson(path.join(directory, 'result.json'), result);
      if (['ok', 'empty'].includes(result.status)) {
        try {
          const check = await verifySearch(directory);
          if (!check.ok) {
            result.status = 'failed';
            result.cause = { code: 'EVIDENCE_VERIFICATION_FAILED', detail: check.errors.join('; ') };
            result.fares = [];
            await writeJson(path.join(directory, 'result.json'), result);
          }
          await log('evidence_checked', { query, ok: check.ok, errors: check.errors });
          if (check.ok) await log('stage', { query, attempt: result.attempt, stage: 'complete' });
        } catch (error) {
          result.status = 'failed';
          result.cause = { code: 'EVIDENCE_VERIFICATION_FAILED', detail: error.message };
          result.fares = [];
          await writeJson(path.join(directory, 'result.json'), result);
          await log('evidence_checked', { query, ok: false, errors: [error.message] });
        }
      }
      result.batchIndex = index + 1;
      result.routeBatchIndex = options.searches.filter(item => item.origin === query.origin &&
        item.destination === query.destination).findIndex(item => item.travelDate === query.travelDate) + 1;
      await writeJson(path.join(directory, 'result.json'), result);
      await log('search_finished', { query, batchIndex: result.batchIndex,
        routeBatchIndex: result.routeBatchIndex, status: result.status, cause: result.cause,
        fareCount: result.fares.length, expectedJourneys: result.expectedJourneys ?? null });
      if (DENIAL.has(result.cause?.code)) {
        manifest.status = 'blocked';
        for (const [remainingIndex, remainingQuery] of options.searches.entries()) {
          if (remainingIndex <= index) continue;
          const skipped = path.join(runDir, `${String(remainingIndex + 1).padStart(2, '0')}-` +
            `${remainingQuery.origin}-${remainingQuery.destination}-${remainingQuery.travelDate}`);
          await fs.mkdir(skipped, { recursive: true, mode: 0o700 });
          await writeJson(path.join(skipped, 'result.json'), { query: remainingQuery,
            collectedAt: stamp(), status: 'skipped', fares: [],
            cause: { code: 'BATCH_STOPPED', detail: `Not submitted after ${result.cause.code}` } });
        }
        break;
      }
    }
  } finally {
    await browserSession.close().catch(() => {});
    if (browserSession.virtualDisplay) {
      manifest.virtualDisplay = browserSession.virtualDisplay.evidence;
      await writeJson(path.join(runDir, 'virtual-display.json'), manifest.virtualDisplay);
    }
  }
  if (manifest.status !== 'blocked') {
    const results = await Promise.all(options.searches.map(async (query, index) => {
      const file = path.join(runDir, `${String(index + 1).padStart(2, '0')}-` +
        `${query.origin}-${query.destination}-${query.travelDate}`, 'result.json');
      return JSON.parse(await fs.readFile(file));
    }));
    manifest.status = results.every(result => ['ok', 'empty'].includes(result.status)) ? 'complete' : 'partial';
  }
  manifest.finishedAt = stamp();
  await writeJson(path.join(runDir, 'manifest.json'), manifest);
  return { runDir, manifest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await collect(parseArgs(process.argv.slice(2)));
    console.log(`RUN_STATUS=${result.manifest.status}`);
    if (result.manifest.status !== 'complete') process.exitCode = 2;
  } catch (error) { console.error(error.stack || error.message); process.exitCode = 2; }
}
