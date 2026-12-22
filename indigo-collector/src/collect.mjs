#!/usr/bin/env node
import { chromium, firefox } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { loadProxyPool } from './proxy-pool.mjs';
import { currentContextExit, preflightProxyPool, probeProxyExit } from './proxy-egress.mjs';
import { flightHttpFault, flightSearchTransportFault, isBookingResource, isCriticalPageResource, isIndigoUrl, isNavigationTransportFailure, networkAccessFault, preferFlightTransportFailure, proxyConnectionFault, stalledFlightSearchFault, stalledResultsDocumentFault } from './faults.mjs';
import { isFlightSearchResponse, matchingFlightResponse } from './fare-response.mjs';
import { installTlsBridge } from './tls-bridge.mjs';
import { observeNetwork } from './network-diagnostics.mjs';
import { capturePageEvidence as evidence } from './page-evidence.mjs';
import { advanceStage, FailureCircuit, shouldTryBridge } from './reliability.mjs';
import { mayResetIndigoSession, resetIndigoSiteSession } from './session-recovery.mjs';
import { sourceFingerprint } from './source-fingerprint.mjs';
import { openFareDetails } from './fare-panel.mjs';
import { displayedCabinFares, resolveCabinCells, minimumCabinOffers, cabinKey } from './cabin-fares.mjs';
import { waitForBookingSession, browserEnvironment } from './booking-session.mjs';
import { RETRY_DELAY_MS, waitForRetry } from './retry-policy.mjs';
import { clickDateWithConfirmation } from './date-click.mjs';
import { recordRunFailure } from './run-failure.mjs';
import { assertVirtualDisplayEnv, backgroundDisplay } from './background-display.mjs';
import { flightSubmitButton, freshResultsMatch, openRouteEdit } from './route-edit.mjs';
import { DEFAULT_DATE_INTERVAL_MS } from './search-pacing.mjs';

const HOME = 'https://www.goindigo.in/';
const RESULTS_PATH = '/book/flight-select.html';
const AIRPORT = /^[A-Z]{3}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const now = () => new Date().toISOString();
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

function options(argv) {
  const opts = { searches: [], output: 'runs', profile: '.session', maxFlights: 5, allFlights: true,
    minIntervalMs: DEFAULT_DATE_INTERVAL_MS, interactionDelayMs: 0, retries: 2, headless: false, background: false,
    captchaHandoff: false,
    browserEngine: 'firefox', chromePath: null, cdpUrl: null, chromeHttp1: false,
    tlsBridge: false, autoTransport: false, flightHttp1Bridge: false,
    proxyPool: null, proxy: process.env.INDIGO_PROXY_SERVER || null,
    proxyUsername: process.env.INDIGO_PROXY_USERNAME || null,
    proxyPassword: process.env.INDIGO_PROXY_PASSWORD || null };
  const named = new Map([
    ['--search', 'searches'], ['--output', 'output'], ['--profile', 'profile'],
    ['--max-flights', 'maxFlights'], ['--min-interval-ms', 'minIntervalMs'],
    ['--interaction-delay-ms', 'interactionDelayMs'],
    ['--retries', 'retries'], ['--browser', 'browserEngine'],
    ['--chrome-path', 'chromePath'], ['--cdp-url', 'cdpUrl'],
    ['--proxy', 'proxy'], ['--proxy-pool', 'proxyPool'],
    ['--proxy-username', 'proxyUsername'], ['--proxy-password', 'proxyPassword']
  ]);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--headless') { opts.headless = true; continue; }
    if (argv[i] === '--background') { opts.background = true; continue; }
    if (argv[i] === '--all-flights') { opts.allFlights = true; continue; }
    if (argv[i] === '--chrome-http1') { opts.chromeHttp1 = true; continue; }
    if (argv[i] === '--tls-bridge') { opts.tlsBridge = true; continue; }
    if (argv[i] === '--flight-http1-bridge') { opts.flightHttp1Bridge = true; continue; }
    if (argv[i] === '--auto-transport') { opts.autoTransport = true; continue; }
    if (argv[i] === '--captcha-handoff') { opts.captchaHandoff = true; continue; }
    if (argv[i] === '--help') { opts.help = true; continue; }
    const key = named.get(argv[i]);
    if (!key || !argv[i + 1]) throw new Error(`Unknown or incomplete option: ${argv[i]}`);
    const value = argv[++i];
    if (key === 'searches') {
      const [origin, destination, travelDate, extra] = value.split(':');
      if (extra || !AIRPORT.test(origin || '') || !AIRPORT.test(destination || '') ||
          origin === destination || !DATE.test(travelDate || '') ||
          Number.isNaN(Date.parse(`${travelDate}T00:00:00Z`)) ||
          new Date(`${travelDate}T00:00:00Z`).toISOString().slice(0, 10) !== travelDate) {
        throw new Error(`Invalid search ${value}; use ORIGIN:DESTINATION:YYYY-MM-DD`);
      }
      opts.searches.push({ origin, destination, travelDate });
    } else {
      opts[key] = value;
      if (key === 'maxFlights') opts.allFlights = false;
    }
  }
  for (const key of ['maxFlights', 'minIntervalMs', 'interactionDelayMs', 'retries']) opts[key] = Number(opts[key]);
  if (!Number.isInteger(opts.maxFlights) || opts.maxFlights < 1 || opts.maxFlights > 100 ||
      !Number.isInteger(opts.minIntervalMs) || opts.minIntervalMs < 1000 ||
      !Number.isInteger(opts.interactionDelayMs) || opts.interactionDelayMs < 0 ||
      opts.interactionDelayMs > 5000 ||
      !Number.isInteger(opts.retries) || opts.retries < 0 || opts.retries > 3) {
    throw new Error('Invalid limits: max-flights 1..100, min-interval-ms >=1000, interaction-delay-ms 0..5000, retries 0..3');
  }
  if (opts.cdpUrl && opts.proxy && (opts.proxyUsername || opts.proxyPassword))
    throw new Error('An attached Chrome proxy must be configured without credentials');
  if (opts.background && opts.headless)
    throw new Error('--background and --headless are mutually exclusive');
  if (opts.background && opts.cdpUrl && process.env.INDIGO_BACKGROUND_DISPLAY_OWNER !== 'collect-with-chrome')
    throw new Error('--background cannot attach to an unmanaged CDP browser');
  if (opts.background && opts.cdpUrl && !process.env.INDIGO_VIRTUAL_DISPLAY_EVIDENCE)
    throw new Error('Managed background CDP is missing virtual display evidence');
  if (!['firefox', 'chromium'].includes(opts.browserEngine)) throw new Error('--browser must be firefox or chromium');
  if (opts.browserEngine === 'firefox' && (opts.chromePath || opts.cdpUrl))
    throw new Error('--chrome-path and --cdp-url require --browser chromium');
  if (opts.chromeHttp1 && opts.browserEngine !== 'chromium')
    throw new Error('--chrome-http1 requires chromium');
  if (opts.autoTransport && opts.tlsBridge)
    throw new Error('Choose --auto-transport or --tls-bridge, not both');
  if (opts.flightHttp1Bridge && !opts.tlsBridge)
    throw new Error('--flight-http1-bridge requires --tls-bridge');
  if (!opts.help && !opts.searches.length) throw new Error('At least one --search is required');
  return opts;
}

function help() {
  console.log(`Direct IndiGo fare collector

Usage: npm run collect -- --search DEL:BOM:2026-09-30 [--search DEL:BLR:2026-10-03]

Options:
  --output DIR             New timestamped run directory under DIR (default runs)
  --profile DIR            Persistent browser session (default .session)
  --all-flights            Verify every displayed route-matched starting fare (default)
  --max-flights N          Diagnostic limit on fare-detail panels (disables all-flights mode)
  --min-interval-ms N      Minimum gap between searches (default ${DEFAULT_DATE_INTERVAL_MS})
  --interaction-delay-ms N Pause between form actions and type airport codes slowly (0..5000, default 0)
  --retries N              Transient page retries (default 2)
  --browser ENGINE         firefox (default) or chromium
  --headless               Headless browser (headed is default)
  --background             Headed browser on an owned Linux Xvfb display
  --captcha-handoff        Pause once for a person to solve a visible CAPTCHA
  --chrome-path PATH       Use installed Chrome instead of bundled Chromium
  --chrome-http1           Disable HTTP/2 in launched Chrome; with CDP, assert it was launched that way
  --tls-bridge             Fetch failing IndiGo site assets with curl_cffi browser transport
  --flight-http1-bridge    Experimental: send the flight POST once over HTTP/1.1 with browser session headers
  --auto-transport         Retry a failed booking-widget transport once with the optional bridge
  --cdp-url URL            Attach to a user-launched Chrome CDP session
  --proxy URL              HTTP/SOCKS proxy server, configured before browser launch
  --proxy-pool FILE        Rotate between verified, distinct proxy exit IPs on transport failure
  --proxy-username USER    Proxy authentication username
  --proxy-password PASS    Proxy authentication password (prefer environment variable)

Never place proxy credentials in --proxy URL or share run evidence without review.`);
}

function redactUrl(raw) {
  try { const u = new URL(raw); return `${u.origin}${u.pathname}`; } catch { return '[invalid-url]'; }
}

function bridgeInstalled() {
  try {
    execFileSync(process.env.INDIGO_PYTHON || 'python3', ['-c', 'import curl_cffi'],
      { timeout: 4000, stdio: 'ignore' });
    return true;
  } catch { return false; }
}

async function writeJson(file, data) {
  const temporary = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  await fs.rename(temporary, file);
}

function classify(body, httpStatus) {
  if (httpStatus === 429) return { code: 'RATE_LIMITED', detail: 'HTTP 429' };
  if ([401, 403, 407].includes(httpStatus)) return { code: 'ACCESS_DENIED', detail: `HTTP ${httpStatus}` };
  if (/captcha|verify you are human|i am not a robot|security challenge/i.test(body))
    return { code: 'CAPTCHA', detail: 'Visible challenge text' };
  if (/access denied|request blocked|forbidden|unusual traffic|temporarily blocked/i.test(body))
    return { code: 'ACCESS_DENIED', detail: 'Visible access-block text' };
  if (/session (has )?(expired|timed out)|session timeout|your session has ended/i.test(body))
    return { code: 'SESSION_EXPIRED', detail: 'Visible session-expiry text' };
  if (/something went wrong\s*please contact our customer support team/i.test(body))
    return { code: 'SITE_ERROR', detail: 'IndiGo failover/error page' };
  return null;
}

async function visibleText(page) {
  return page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
}

async function pageFault(page, httpStatus, net, startIndex) {
  const textFault = classify(await visibleText(page), httpStatus);
  if (textFault && ['CAPTCHA', 'ACCESS_DENIED'].includes(textFault.code)) return textFault;
  const challenge = page.locator('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"]');
  if (await challenge.filter({ visible: true }).count())
    return { code: 'CAPTCHA', detail: 'Visible challenge iframe' };
  return networkAccessFault(net, startIndex) || textFault;
}

async function stopOnPageFault(page, net, startIndex) {
  const fault = await pageFault(page, null, net, startIndex);
  if (fault) throw Object.assign(new Error(fault.detail), { code: fault.code });
}

async function manualCaptchaHandoff(page, log) {
  if (!process.stdin.isTTY) {
    await log('captcha_handoff_unavailable', { reason: 'No interactive terminal' });
    return false;
  }
  await log('captcha_handoff', { detail: 'Solve the visible challenge in the browser, then press Enter here' });
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let timer;
  let outcome;
  try {
    outcome = await Promise.race([
      rl.question('Solve the CAPTCHA in the browser and press Enter (3 minute limit): ').then(() => 'entered'),
      new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), 180000); })
    ]);
  } finally {
    clearTimeout(timer);
    rl.close();
  }
  if (outcome === 'timeout') {
    await log('captcha_handoff_result', { solved: false, reason: 'timeout' });
    return false;
  }
  const fault = await pageFault(page, null, [], 0);
  const solved = !fault || !['CAPTCHA', 'ACCESS_DENIED'].includes(fault.code);
  await log('captcha_handoff_result', { solved, remainingFault: fault?.code || null });
  return solved;
}

async function waitForState(page, predicate, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const state = await predicate();
    if (state) return state;
    await sleep(100);
  }
  return null;
}

async function chooseAirport(page, kind, code, pause = async () => {}, typingDelayMs = 0,
  allowSelectedFastPath = false) {
  const button = page.getByRole('button', { name: new RegExp(`^${kind}City`) }).first();
  if ((await button.innerText()).includes(`, ${code}`)) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    await pause(`${kind}_open`);
    await button.click({ timeout: 12000 });
    const modernSearch = page.locator('input[role="searchbox"][placeholder="Search"]').filter({ visible: true }).first();
    const legacySearch = page.getByRole('combobox', { name: 'Start typing..' }).filter({ visible: true }).first();
    const input = legacySearch.or(modernSearch).first();
    let originalViewport = null;
    if (!await input.isVisible().catch(() => false)) {
      // This widget sometimes hides its search field in the desktop picker; mobile exposes it.
      originalViewport = page.viewportSize() || { width: 1440, height: 900 };
      await page.setViewportSize({ width: 430, height: 844 });
      const opened = await waitForState(page, () => input.isVisible().catch(() => false), 3500);
      if (!opened) {
        await button.click({ timeout: 12000 });
        await waitForState(page, () => input.isVisible().catch(() => false), 3500);
      }
    }
    try {
      if (!await input.isVisible().catch(() => false))
        throw Object.assign(new Error(`${kind} airport picker did not expose a search field`),
          { code: 'AIRPORT_PICKER_UNAVAILABLE' });
      const modernPicker = await input.getAttribute('role') === 'searchbox';
      await pause(`${kind}_type`);
      if (typingDelayMs) {
        await input.fill('');
        await input.pressSequentially(code, { delay: typingDelayMs });
      } else await input.fill(code);
      // Wait for filtered suggestions; the initially visible popular list can be stale.
      if (!modernPicker) await page.getByRole('status').filter({ hasText: /Suggestions Available/ }).first()
        .waitFor({ state: 'visible', timeout: 12000 });
      const item = page.getByRole('button', { name: new RegExp(`\\b${code}$`) })
        .or(page.getByRole('main', { name: 'Booking Widget' }).getByText(code, { exact: true }))
        .filter({ visible: true }).first();
      await item.waitFor({ state: 'visible', timeout: 12000 });
      await pause(`${kind}_select`);
      await item.click();
      if (allowSelectedFastPath) {
        const confirmed = await waitForState(page, async () => {
          const field = button.locator('.booking-widget-field').first();
          const label = await field.getAttribute('aria-label').catch(() => '');
          return label?.endsWith('Selected') &&
            (await field.innerText()).includes(`, ${code}`) || null;
        }, 5000);
        if (confirmed) {
          const close = page.getByRole('button', { name: 'Close panel' })
            .filter({ visible: true }).first();
          if (await close.count()) await close.click();
          return;
        }
      }
      // IndiGo keeps the input in edit mode until a field outside the popup is clicked.
      await pause(`${kind}_commit`);
      await page.getByRole('button', { name: /^departureDate/ }).first().click();
      const selected = await button.innerText();
      if (selected.includes(code)) return;
    } finally {
      if (originalViewport) await page.setViewportSize(originalViewport);
    }
  }
  throw new Error(`${kind} airport did not commit as ${code}`);
}

export async function selectedAirportCode(page, kind) {
  const field = page.getByRole('button', { name: new RegExp(`^${kind}City`) }).first();
  // The labelled booking-widget-field is nested inside the clickable wrapper.
  const selectedField = field.locator('.booking-widget-field').first();
  const label = await selectedField.getAttribute('aria-label').catch(() => '');
  if (!label?.endsWith('Selected')) return null;
  const value = await selectedField.locator('input[data-value]').first()
    .getAttribute('data-value').catch(() => null);
  if (value) {
    try { return JSON.parse(value).stationCode || null; } catch { /* Fall back to the visible label. */ }
  }
  return /,\s*([A-Z]{3})\b/.exec(await field.innerText().catch(() => ''))?.[1] || null;
}

function departureDateLabel(isoDate) {
  const date = new Date(`${isoDate}T12:00:00Z`);
  return `departureDate ${date.getUTCDate()} ` +
    `${date.toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' })} ${date.getUTCFullYear()}`;
}

export async function closeDepartureDatePicker(page, isoDate) {
  const expected = departureDateLabel(isoDate);
  const selectedField = page.getByRole('button', { name: /^departureDate/ }).last();
  const selectedLabel = async () => {
    if (!await selectedField.count()) return null;
    return selectedField.evaluate(el => el.getAttribute('aria-label')).catch(() => null);
  };
  if (await selectedLabel() !== expected) throw Object.assign(
    new Error(`Departure date is not confirmed as ${isoDate} before Search`),
    { code: 'FORM_UNCONFIRMED' });
  const field = page.locator('.search-widget-form-body__departure .booking-widget-field').first();
  const calendar = page.locator('.rdrMonthName').filter({ visible: true }).first();
  const fieldExists = await field.count() > 0;
  const open = (fieldExists && await field.evaluate(el => el.getAttribute('aria-expanded')).catch(() => null) === 'true') ||
    await calendar.isVisible().catch(() => false);
  if (open) {
    // Escape closes the desktop React date popover. The mobile-only "Close panel"
    // control can be present in the DOM while hidden, and toggling the field may
    // reopen the calendar after its selected date has been committed.
    await page.keyboard.press('Escape').catch(() => {});
    await calendar.waitFor({ state: 'hidden', timeout: 1800 }).catch(() => {});
  }
  if (await selectedLabel() !== expected) throw Object.assign(
    new Error(`Departure date changed while closing calendar for ${isoDate}`),
    { code: 'FORM_UNCONFIRMED' });
  // On some IndiGo layouts Escape leaves the calendar open while Search remains
  // unobstructed. Confirm standard Playwright pointer action can reach it; the
  // actual click is still deferred to the submit path below.
  const search = await flightSubmitButton(page);
  if (await search.filter({ visible: true }).count()) await search.click({ trial: true, timeout: 5000 });
}

export async function chooseDate(page, isoDate, pause = async () => {}) {
  const target = new Date(`${isoDate}T12:00:00Z`);
  const departure = page.getByRole('button', { name: /^departureDate/ }).first();
  const selectedLabel = async () => page.getByRole('button', { name: /^departureDate/ })
    .last().getAttribute('aria-label').catch(() => null);
  const labelFor = date => departureDateLabel(date.toISOString().slice(0, 10));
  const expected = departureDateLabel(isoDate);
  // The widget often starts with T+1 already selected; opening and advancing it can change a valid date.
  if (await selectedLabel() === expected) {
    // The airport commit can leave the selected-date calendar open over Search.
    // Escape dismisses it without selecting a different date.
    await closeDepartureDatePicker(page, isoDate);
    return;
  }
  const monthNames = page.locator('.rdrMonthName').filter({ visible: true });
  const headings = () => monthNames.allInnerTexts();
  const monthButton = (heading, date) => page.locator('.rdrMonth')
    .filter({ has: page.locator('.rdrMonthName').filter({ hasText: heading }) })
    .locator(`button.rdrDay:not(.rdrDayPassive):not(.rdrDayDisabled):has(.custom-calendar-day[data-date="${date}"])`)
    .filter({ visible: true }).first();
  await pause('date_open');
  if (!await monthNames.first().isVisible().catch(() => false)) await departure.click();
  await monthNames.first().waitFor({ state: 'visible', timeout: 10000 });
  const targetHeading = target.toLocaleString('en-GB',
    { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const monthOrdinal = heading => {
    const parsed = new Date(`1 ${heading} 12:00:00 GMT`);
    return Number.isNaN(parsed.getTime()) ? null : parsed.getUTCFullYear() * 12 + parsed.getUTCMonth();
  };
  const targetOrdinal = target.getUTCFullYear() * 12 + target.getUTCMonth();
  for (let n = 0; n < 13; n++) {
    const before = await headings();
    if (before.includes(targetHeading)) break;
    if (!before.length) throw Object.assign(new Error('Calendar month heading is unavailable'),
      { code: 'CALENDAR_NAVIGATION_FAILED' });
    const leftOrdinal = monthOrdinal(before[0]);
    if (leftOrdinal === null) throw Object.assign(new Error(`Unrecognised calendar heading ${before[0]}`),
      { code: 'CALENDAR_NAVIGATION_FAILED' });
    const direction = targetOrdinal < leftOrdinal ? 'Previous Month' : 'Next Month';
    await pause(direction === 'Previous Month' ? 'date_previous_month' : 'date_next_month');
    const arrow = page.getByRole('button', { name: direction }).filter({ visible: true }).first();
    await arrow.click({ timeout: 10000 });
    let changed = await waitForState(page, async () => {
      const after = await headings();
      return after.join('|') !== before.join('|') ? after : null;
    }, 4500);
    if (!changed) {
      if (direction === 'Previous Month') throw Object.assign(
        new Error(`Calendar stayed at ${before.join(' and ')} toward ${isoDate}`),
        { code: 'CALENDAR_NAVIGATION_FAILED' });
      // Some sessions ignore the arrow. Select the last day of the right-hand month,
      // then reopen the calendar so the picker starts from the new selected month.
      const right = before.at(-1);
      const parsed = new Date(`1 ${right} 12:00:00 GMT`);
      if (Number.isNaN(parsed.getTime())) throw Object.assign(
        new Error(`Unrecognised calendar heading ${right}`), { code: 'CALENDAR_NAVIGATION_FAILED' });
      const bridge = new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth() + 1, 0, 12));
      const bridgeIso = bridge.toISOString().slice(0, 10);
      if (bridgeIso >= isoDate) throw Object.assign(
        new Error(`Calendar showed ${before.join(' and ')} but not ${isoDate}`),
        { code: 'CALENDAR_NAVIGATION_FAILED' });
      await pause('date_bridge_month');
      await clickDateWithConfirmation({ page, isoDate: bridgeIso,
        expectedLabel: labelFor(bridge), selectedLabel,
        monthButton: () => monthButton(right, bridgeIso), clickTimeoutMs: 10000 });
      // Selecting the bridge day does not always close IndiGo's calendar.
      // Clicking an already open picker would close it and lose the next month.
      if (!await monthNames.first().isVisible().catch(() => false))
        await departure.click({ timeout: 10000 });
      await monthNames.first().waitFor({ state: 'visible', timeout: 10000 });
      changed = await headings();
    }
    if (changed.join('|') === before.join('|')) throw Object.assign(
      new Error(`Calendar stayed at ${before.join(' and ')} toward ${isoDate}`),
      { code: 'CALENDAR_NAVIGATION_FAILED' });
  }
  const visibleMonths = await headings();
  if (!visibleMonths.includes(targetHeading)) throw Object.assign(
    new Error(`Travel month ${targetHeading} did not appear; visible: ${visibleMonths.join(' and ')}`),
    { code: 'DATE_UNAVAILABLE' });
  await clickDateWithConfirmation({ page, isoDate, expectedLabel: expected,
    selectedLabel, monthButton: () => monthButton(targetHeading, isoDate), clickTimeoutMs: 10000 });
  await closeDepartureDatePicker(page, isoDate);
}

function money(text) {
  const m = String(text).match(/(?:₹|INR\s*)([\d,]+(?:\.\d{1,2})?)/i);
  return m ? Number(m[1].replaceAll(',', '')) : null;
}

async function rowInfo(row, query) {
  return row.evaluate((el, q) => {
    const text = selector => el.querySelector(selector)?.textContent?.trim() || null;
    const flights = [...el.querySelectorAll('.flight-number')].flatMap(e => e.textContent.match(/6E\s*\d{2,4}/g) || []);
    return {
      origin: q.origin, destination: q.destination, travelDate: q.travelDate,
      flights: [...new Set(flights.map(s => s.replace(/\s+/g, ' ').trim()))],
      departureAirport: text('.details-wrapper__flight-departure .city-text')?.slice(0, 3) || null,
      arrivalAirport: text('.details-wrapper__flight-arrival .city-text')?.slice(0, 3) || null,
      departureTime: text('.details-wrapper__flight-departure .time'),
      arrivalTime: text('.details-wrapper__flight-arrival .time'),
      journeyKey: el.getAttribute('data-journey-key'),
      rowLabel: el.getAttribute('aria-label'),
      rowHtml: el.outerHTML
    };
  }, query);
}

async function breakdown(page) {
  const dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible', timeout: 10000 });
  const detail = await dialog.evaluate(el => {
    const section = name => [...el.querySelectorAll('.srp-fare-details-accordian')]
      .find(e => e.querySelector('.heading')?.textContent?.trim() === name);
    const base = section('Base Airfare');
    const taxes = section('Taxes & Fees');
    return {
      baseText: base?.querySelector('.srp-fare-details-accordian-footer')?.textContent?.trim() || null,
      taxesText: taxes?.querySelector('.srp-fare-details-accordian-footer')?.textContent?.trim() || null,
      totalText: el.querySelector('.srp-fare-details-item-footer .totalprice')?.textContent?.trim() || null,
      note: el.querySelector('.srp-fare-details-item-footer .sub-text')?.textContent?.trim() || null,
      html: el.outerHTML
    };
  });
  return { ...detail, base: money(detail.baseText), taxesAndFees: money(detail.taxesText),
    total: money(detail.totalText), currency: 'INR' };
}

async function collectRows(page, query, dir, maxFlights, log, net, attemptNetStart, result,
  responseFares, responseEvidence, resultPageEvidence, persist) {
  const rows = page.locator('[role="row"][data-journey-key]');
  const count = await rows.count();
  result.visibleRowCount = count;
  let panelFailures = 0;
  let consecutiveRowErrors = 0;
  for (let i = 0; i < count && result.fares.length < maxFlights; i++) {
    const row = rows.nth(i);
    let info;
    try {
      await stopOnPageFault(page, net, attemptNetStart);
      info = await rowInfo(row, query);
      if (info.departureAirport !== query.origin || info.arrivalAirport !== query.destination) continue;
      if (!info.flights.length || !info.journeyKey || !info.departureTime || !info.arrivalTime) {
        result.errors.push({ row: i, cause: 'FLIGHT_IDENTITY_INCOMPLETE' }); continue;
      }
      const economy = row.getByRole('button', { name: /Economy Starts at/ }).first();
      if (!await economy.count()) continue;
      await economy.click({ timeout: 12000 });
      await stopOnPageFault(page, net, attemptNetStart);
      const selected = row.getByRole('radio', { checked: true }).first();
      if (!await selected.count()) await row.getByRole('radio').first().click();
      const fareBrand = (await row.getByRole('radio', { checked: true }).first().innerText()).split('\n')[0].trim();
      await openFareDetails(page);
      await stopOnPageFault(page, net, attemptNetStart);
      const price = await breakdown(page);
      if (!price.base || price.taxesAndFees === null || !price.total ||
          Math.abs(price.base + price.taxesAndFees - price.total) > 1) {
        throw new Error(`Invalid or inconsistent fare breakdown: ${JSON.stringify(price)}`);
      }
      const sourceJourney = responseFares.get(info.journeyKey);
      const sourceOffer = sourceJourney?.offers.find(offer =>
        offer.cabin === 'Economy' &&
        offer.currency === price.currency &&
        Math.abs(offer.base - price.base) <= 1 &&
        Math.abs(offer.taxesAndFees - price.taxesAndFees) <= 1 &&
        Math.abs(offer.total - price.total) <= 1);
      if (!sourceOffer || sourceJourney.flights.join(',') !== info.flights.join(','))
        throw new Error('Displayed flight or fare breakdown does not match IndiGo flight-search response');
      const screenshot = `fare-${String(result.fares.length + 1).padStart(3, '0')}.png`;
      const detailHtml = `fare-${String(result.fares.length + 1).padStart(3, '0')}-details.html`;
      const screenshotBytes = await page.screenshot({ path: path.join(dir, screenshot), timeout: 15000 });
      await fs.writeFile(path.join(dir, detailHtml), price.html, { mode: 0o600 });
      await page.getByRole('button', { name: 'FARE DETAILS Close' }).click();
      const quote = { ...info, rowHtml: undefined, collectedAt: now(), cabin: 'Economy', fareBrand,
        price: { currency: price.currency, base: price.base, taxesAndFees: price.taxesAndFees,
          total: price.total, displayedAs: 'selected fare before possible convenience fee',
          note: price.note },
        sourceOffer: { productClass: sourceOffer.productClass, responseFile: responseEvidence.file,
          responseSha256: responseEvidence.sha256 },
        evidence: { resultPage: resultPageEvidence.html,
          resultScreenshot: resultPageEvidence.screenshot,
          resultPageSha256: resultPageEvidence.htmlSha256,
          resultScreenshotSha256: resultPageEvidence.screenshotSha256,
          rowHtml: `fare-${String(result.fares.length + 1).padStart(3, '0')}-row.html`,
          detailHtml, detailScreenshot: screenshot,
          rowSha256: sha256(info.rowHtml), detailSha256: sha256(price.html),
          detailScreenshotSha256: sha256(screenshotBytes) } };
      await fs.writeFile(path.join(dir, quote.evidence.rowHtml), info.rowHtml, { mode: 0o600 });
      result.fares.push(quote);
      panelFailures = 0;
      consecutiveRowErrors = 0;
      await persist();
      await log('fare', { query, flights: quote.flights, total: quote.price.total, base: quote.price.base,
        taxesAndFees: quote.price.taxesAndFees });
      await sleep(800 + Math.floor(Math.random() * 400));
    } catch (error) {
      if (page.isClosed()) throw Object.assign(new Error('Results page closed during fare inspection'),
        { code: 'PAGE_CLOSED' });
      if (['ACCESS_DENIED', 'CAPTCHA', 'SESSION_EXPIRED', 'SESSION_INVALID',
        'RATE_LIMITED', 'SITE_ERROR'].includes(error.code)) throw error;
      result.errors.push({ row: i, journeyKey: info?.journeyKey, cause: error.message });
      await log('fare_error', { query, row: i, cause: error.message });
      consecutiveRowErrors++;
      if (error.code === 'FARE_DETAILS_UNAVAILABLE') {
        panelFailures++;
        result.evidence.push(await evidence(page, dir, `fare-panel-failure-row-${i}`));
        if (panelFailures >= 2) throw error;
      }
      if (consecutiveRowErrors >= 5) {
        result.evidence.push(await evidence(page, dir, `row-inspection-failure-${i}`));
        throw Object.assign(new Error(`Five consecutive fare rows could not be verified; last error: ${error.message}`),
          { code: 'ROW_INSPECTION_FAILURE' });
      }
      const litePopup = page.locator('#liteFarePopup');
      if (await litePopup.isVisible().catch(() => false))
        await litePopup.locator('#changeFare').click({ timeout: 5000 }).catch(() => {});
      await page.getByRole('dialog').getByRole('button', { name: /Close/ }).click().catch(() => {});
    }
  }
}

export async function collectAllRows(page, query, dir, log, net, attemptNetStart, result,
  responseFares, responseEvidence, resultPageEvidence, persist) {
  const rows = page.locator('[role="row"][data-journey-key]');
  const count = await rows.count();
  result.visibleRowCount = count;
  const expectedCabins = [...responseFares].flatMap(([journeyKey, journey]) =>
    [...minimumCabinOffers(journey).keys()].map(cabin => ({ journeyKey, cabin })));
  result.coverage = { expectedJourneys: responseFares.size, displayedEligibleRows: 0,
    expectedCabinFares: expectedCabins.length, capturedCabinFares: 0,
    captured: 0, excludedNearbyRows: 0, complete: false, missingJourneyKeys: [], missingCabins: [],
    responseFile: responseEvidence.file, responseSha256: responseEvidence.sha256 };
  await log('inventory_count', { query, displayedRows: count,
    expectedJourneys: responseFares.size, expectedCabinFares: expectedCabins.length });
  const captured = new Set(), capturedCabins = new Set();
  try {
    for (let i = 0; i < count; i++) {
      await stopOnPageFault(page, net, attemptNetStart);
      const row = rows.nth(i);
      const info = await rowInfo(row, query);
      const sourceJourney = responseFares.get(info.journeyKey);
      if (!sourceJourney || info.departureAirport !== query.origin ||
          info.arrivalAirport !== query.destination) {
        result.coverage.excludedNearbyRows++;
        continue;
      }
      result.coverage.displayedEligibleRows++;
      if (!info.flights.length || !info.departureTime || !info.arrivalTime ||
          sourceJourney.flights.join(',') !== info.flights.join(',')) {
        result.errors.push({ row: i, journeyKey: info.journeyKey, cause: 'FLIGHT_IDENTITY_INCOMPLETE' });
        continue;
      }
      const displayed = resolveCabinCells(await row.evaluate(displayedCabinFares), sourceJourney);
      const offers = minimumCabinOffers(sourceJourney);
      if (!offers.size) result.errors.push({ row: i, journeyKey: info.journeyKey, cause: 'CABIN_UNVERIFIED' });
      for (const cell of displayed) if (!offers.has(cell.cabin)) result.errors.push({
        row: i, journeyKey: info.journeyKey, cabin: cell.cabin,
        cause: 'DISPLAYED_CABIN_RESPONSE_MISSING' });
      for (const [cabin, offer] of offers) {
        const key = cabinKey(info.journeyKey, cabin);
        if (capturedCabins.has(key)) continue;
        const cells = displayed.filter(cell => cell.cabin === cabin);
        const cell = cells[0];
        if (cells.length !== 1 || Math.abs(cell.total - offer.total) > 1) {
          result.errors.push({ row: i, journeyKey: info.journeyKey, cabin,
            cause: 'PAGE_RESPONSE_CABIN_FARE_MISMATCH', displayedStart: cell?.total ?? null,
            responseStart: offer.total });
          continue;
        }
        const rowFile = `fare-${String(result.fares.length + 1).padStart(3, '0')}-row.html`;
        await fs.writeFile(path.join(dir, rowFile), info.rowHtml, { mode: 0o600 });
        const quote = { ...info, rowHtml: undefined, collectedAt: now(), cabin, fareBrand: 'Starting fare',
          price: { currency: 'INR', base: offer.base, taxesAndFees: offer.taxesAndFees,
            total: offer.total, displayedAs: 'lowest displayed cabin starting fare before possible convenience fee',
            note: 'Cabin and breakdown verified against the matching IndiGo flight-search response' },
          sourceOffer: { productClass: offer.productClass, cabin: offer.cabin,
            responseFile: responseEvidence.file, responseSha256: responseEvidence.sha256 },
          evidence: { mode: 'response_row', cabinLabel: cell.label, cabinSource: cell.cabinSource,
            cabinPriceText: cell.priceText,
            resultPage: resultPageEvidence.html, resultScreenshot: resultPageEvidence.screenshot,
            resultPageSha256: resultPageEvidence.htmlSha256,
            resultScreenshotSha256: resultPageEvidence.screenshotSha256,
            rowHtml: rowFile, rowSha256: sha256(info.rowHtml) } };
        result.fares.push(quote);
        captured.add(info.journeyKey); capturedCabins.add(key);
        result.coverage.captured = captured.size;
        result.coverage.capturedCabinFares = capturedCabins.size;
        await persist();
        await log('fare', { query, cabin, flights: quote.flights, total: quote.price.total,
          base: quote.price.base, taxesAndFees: quote.price.taxesAndFees,
          captured: captured.size, expected: responseFares.size,
          capturedCabinFares: capturedCabins.size, expectedCabinFares: expectedCabins.length });
      }
    }
  } finally {
    result.coverage.captured = captured.size;
    result.coverage.capturedCabinFares = capturedCabins.size;
    result.coverage.missingJourneyKeys = [...responseFares.keys()].filter(key => !captured.has(key));
    result.coverage.missingCabins = expectedCabins.filter(item => !capturedCabins.has(cabinKey(item.journeyKey, item.cabin)));
    result.coverage.complete = result.coverage.missingJourneyKeys.length === 0 &&
      result.coverage.missingCabins.length === 0 && result.errors.length === 0;
    await persist();
  }
  await log('inventory_complete', { query, ...result.coverage });
  if (!result.coverage.complete)
    throw Object.assign(new Error(`Verified ${capturedCabins.size}/${expectedCabins.length} cabin fares across ${captured.size}/${responseFares.size} journeys`),
      { code: 'COVERAGE_INCOMPLETE' });
}

export async function collectSearches(argv = process.argv.slice(2), runtime = null) {
  const opts = options(argv);
  if (runtime && opts.background)
    throw new Error('Background display mode requires a one-shot browser session');
  let directDisplay = null;
  let virtualDisplayEvidence = null;
  if (opts.background && opts.cdpUrl) {
    try { virtualDisplayEvidence = JSON.parse(process.env.INDIGO_VIRTUAL_DISPLAY_EVIDENCE); }
    catch { throw new Error('Managed background CDP has invalid virtual display evidence'); }
    const pid = Number(virtualDisplayEvidence?.pid);
    if (virtualDisplayEvidence?.kind !== 'virtual' || virtualDisplayEvidence?.driver !== 'Xvfb' ||
        virtualDisplayEvidence?.owned !== true || !Number.isInteger(pid) || pid < 1 ||
        !/^:\d+$/.test(virtualDisplayEvidence?.display || ''))
      throw new Error('Managed background CDP evidence is incomplete');
    if (process.platform === 'linux') {
      if (process.env.DISPLAY !== virtualDisplayEvidence.display ||
          Number(process.env.AIRFARE_XVFB_PID) !== pid ||
          process.env.AIRFARE_VIRTUAL_DISPLAY !== virtualDisplayEvidence.display)
        throw new Error('Managed background CDP environment does not match its display evidence');
      const command = await fs.readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
      if (!command.includes('Xvfb')) throw new Error('Managed background display process is not live');
    }
  }
  const routeProxy = process.env.AIRFARE_CHROME_PROXY_SERVER ?
    await import('../../central-panel/bridge/proxy-observation.mjs') : null;
  if (routeProxy) opts.profile = routeProxy.profileForRoute(opts.profile);
  if (runtime) opts.cdpUrl = 'worker-owned';
  if (opts.help) { help(); return; }
  const runId = `${now().replaceAll(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  const root = path.resolve(opts.output, runId);
  await fs.mkdir(root, { recursive: true });
  const runLog = path.join(root, 'events.ndjson');
  const manifest = { runId, startedAt: now(), source: HOME, sourceType: 'DIRECT_AIRLINE_WEBSITE',
    evidenceProtocolVersion: 1,
    sourceFingerprint: await sourceFingerprint(),
    requestedSearches: opts.searches,
    profile: path.resolve(opts.profile), browserEngine: opts.browserEngine,
    browserMode: opts.cdpUrl ? (opts.background ? 'virtual-display-cdp' :
      opts.headless ? 'headless-cdp' : 'headed-cdp') :
      opts.background ? 'background' : opts.headless ? 'headless' : 'headed',
    browserDisplay: opts.background ? 'virtual' : opts.headless ? 'headless' : 'headed',
    nativeHeadless: opts.background ? false : opts.headless,
    chromeHttp1: opts.chromeHttp1, tlsBridge: opts.tlsBridge,
    autoTransport: opts.autoTransport, flightHttp1Bridge: opts.flightHttp1Bridge,
    interactionDelayMs: opts.interactionDelayMs, minIntervalMs: opts.minIntervalMs,
    fareCaptureMode: opts.allFlights ? 'all_cabin_starting_fares_v1' : 'fare_panels_v1',
    searches: [], status: 'running' };
  const log = async (event, fields = {}) => {
    const record = { at: now(), event, ...fields };
    await fs.appendFile(runLog, JSON.stringify(record) + '\n');
    if (runtime?.onEvent) await runtime.onEvent(record);
    else console.log(JSON.stringify(record));
  };
  await writeJson(path.join(root, 'manifest.json'), manifest);
  let browser, context, pool, anchorPage, setupComplete = false;
  let reusablePage = null;
  const assetCache = new Map();
  const failureCircuit = new FailureCircuit(2);
  const strategyByProxy = new Map();
  let signalShutdown = null;
  let backgroundSignalHandler = null;
  try {
    if (opts.background && !opts.cdpUrl) {
      directDisplay = await backgroundDisplay({ env: process.env, prefix: 'INDIGO' });
      assertVirtualDisplayEnv(directDisplay.env);
      virtualDisplayEvidence = directDisplay.evidence;
      manifest.virtualDisplay = virtualDisplayEvidence;
      await writeJson(path.join(root, 'virtual-display.json'), virtualDisplayEvidence);
      await log('virtual_display_started', { display: directDisplay.display,
        pid: directDisplay.pid, driver: 'Xvfb' });
      backgroundSignalHandler = signal => {
        signalShutdown ??= (async () => {
          manifest.status = 'interrupted';
          for (const result of manifest.searches) {
            if (result.status !== 'running') continue;
            result.status = 'interrupted';
            result.finishedAt = now();
            result.cause = { code: 'USER_CANCELLED', detail: 'Collection stopped by signal' };
          }
          await context?.close().catch(() => {});
          await anchorPage?.close().catch(() => {});
          await browser?.close().catch(() => {});
          await directDisplay.close().catch(() => {});
          manifest.virtualDisplay = directDisplay.evidence;
          manifest.finishedAt = now();
          await writeJson(path.join(root, 'virtual-display.json'), directDisplay.evidence);
          await writeJson(path.join(root, 'manifest.json'), manifest);
          process.exit(signal === 'SIGINT' ? 130 : 143);
        })().catch(() => process.exit(signal === 'SIGINT' ? 130 : 143));
      };
      process.once('SIGTERM', backgroundSignalHandler);
      process.once('SIGINT', backgroundSignalHandler);
    } else if (opts.background) {
      manifest.virtualDisplay = virtualDisplayEvidence;
      await writeJson(path.join(root, 'virtual-display.json'), virtualDisplayEvidence);
    }
    pool = await loadProxyPool(opts);
    if (opts.proxyPool) pool = await preflightProxyPool(pool, opts, log);
    manifest.proxyPool = pool.snapshot();
    manifest.ipRotationEnabled = Boolean(opts.proxyPool);
    const autoBridgeAvailable = opts.autoTransport && bridgeInstalled();
    if (opts.autoTransport) await log('transport_capability',
      { browser: true, bridge: autoBridgeAvailable });
    if (runtime) {
      await runtime.initialize();
      browser = runtime.browser;
      context = runtime.context;
      manifest.browserSession = { id: runtime.id, chromePid: runtime.chrome.pid,
        searchNumber: ++runtime.searchCount, reused: runtime.searchCount > 1 };
      await log('browser_session', manifest.browserSession);
    } else if (opts.cdpUrl) {
      browser = await chromium.connectOverCDP(opts.cdpUrl);
      context = browser.contexts()[0];
      if (!context) throw new Error('CDP browser has no context');
      // Keep a tab alive between searches. Some standalone Chrome sessions exit
      // when the just-collected search tab is their last open tab.
      anchorPage = await context.newPage();
    }
    setupComplete = true;
    let lastSearch = 0;
    let sessionResetUsed = false;
    let resultsRoute = null;
    for (let index = 0; index < opts.searches.length; index++) {
      const query = opts.searches[index];
      const dir = path.join(root, `${String(index + 1).padStart(2, '0')}-${query.origin}-${query.destination}-${query.travelDate}`);
      await fs.mkdir(dir, { recursive: true });
      const result = { query, startedAt: now(), collectedAt: null, status: 'running', cause: null,
        fares: [], evidence: [], errors: [], attempts: [] };
      manifest.searches.push(result);
      await writeJson(path.join(root, 'manifest.json'), manifest);
      const net = [];
      let noncriticalNetworkCount = 0;
      const recordNetwork = item => {
        if (!isBookingResource(item.url)) {
          if (noncriticalNetworkCount >= 500) return;
          noncriticalNetworkCount++;
        }
        net.push(item);
      };
      const pageErrors = [];
      let stopBatch = false;
      let handoffUsed = false;
      let pinnedProxyId = null;
      try {
        for (let attempt = 0; attempt <= opts.retries; attempt++) {
          let page, selectedProxy, closeTlsBridge, diagnostics;
          const listeners = [];
          const listen = (name, handler) => { page.on(name, handler); listeners.push([name, handler]); };
          const attemptRecord = { number: attempt + 1, startedAt: now(), stage: 'starting',
            stages: [], strategy: null, proxyId: null, qualification: null, failure: null };
          result.attempts.push(attemptRecord);
          const stage = async name => {
            advanceStage(attemptRecord, name);
            await log('search_stage', { query, attempt: attempt + 1, stage: name,
              proxyId: attemptRecord.proxyId });
            await writeJson(path.join(dir, 'result.json'), result);
          };
          const pause = async action => {
            if (!opts.interactionDelayMs) return;
            const milliseconds = opts.interactionDelayMs +
              Math.floor(Math.random() * Math.max(1, Math.floor(opts.interactionDelayMs * 0.4)));
            await log('interaction_pause', { query, attempt: attempt + 1, action, milliseconds });
            await sleep(milliseconds);
          };
          const attemptNetStart = net.length;
          const responseReads = [];
          const flightResponses = [];
          let captureFlightResponses = false;
          const armedFlightRequests = new WeakSet();
          const failureResponseReads = [];
          const flightHttpFaults = [];
          const pendingResources = new Map();
          const bridgeFailures = [];
          try {
            let choice = pool.choose(pinnedProxyId);
            if (!choice.entry) {
              await log('proxy_cooldown', { waitMs: choice.waitMs, health: pool.snapshot() });
              await sleep(Math.min(choice.waitMs + 50, 300000));
              choice = pool.choose();
            }
            if (!choice.entry) throw Object.assign(new Error('All configured proxies remain in cooldown'), { code: 'PROXY_POOL_UNAVAILABLE' });
            selectedProxy = choice.entry;
            pinnedProxyId = selectedProxy.id;
            result.proxyId = selectedProxy.id;
            attemptRecord.proxyId = selectedProxy.id;
            attemptRecord.strategy = opts.tlsBridge ||
              (opts.autoTransport && strategyByProxy.get(selectedProxy.id) === 'bridge') ?
              'bridge' : 'browser';
            if (!opts.cdpUrl && !context) {
              const launch = { headless: opts.headless, viewport: { width: 1440, height: 900 },
                locale: 'en-IN', timezoneId: 'Asia/Kolkata' };
              if (opts.browserEngine === 'chromium') launch.args = ['--disable-setuid-sandbox'];
              if (opts.chromePath) launch.executablePath = opts.chromePath;
              if (opts.background) {
                launch.env = directDisplay?.env || process.env;
                if (opts.browserEngine === 'chromium') launch.args = [...(launch.args || []), '--ozone-platform=x11'];
              }
              if (opts.chromeHttp1) launch.args = [...(launch.args || []), '--disable-http2'];
              if (selectedProxy.proxy) launch.proxy = selectedProxy.proxy;
              const profile = pool.entries.length === 1 ? path.resolve(manifest.profile, opts.browserEngine) :
                path.resolve(manifest.profile, `proxy-${selectedProxy.id}`, opts.browserEngine);
              const engine = opts.browserEngine === 'firefox' ? firefox : chromium;
              context = await engine.launchPersistentContext(profile, launch);
            }
            if (selectedProxy.proxy) {
              let observedExit;
              try {
                // A CDP attachment cannot configure Chrome. Confirm that its actual exit
                // matches a separate browser using the requested proxy before site access.
                if (opts.cdpUrl && !selectedProxy.exitIp && !routeProxy)
                  selectedProxy.exitIp = await probeProxyExit(selectedProxy, opts);
                if (routeProxy) {
                  const proof = await routeProxy.verifyBrowserProxy(context);
                  observedExit = proof.verified_exit_ip;
                } else observedExit = await currentContextExit(context);
              } catch (error) { throw Object.assign(new Error(`Proxy exit check failed: ${error.message}`),
                { code: error.code === 'PROXY_EXIT_CHANGED' ? 'PROXY_EXIT_CHANGED' : 'PROXY_EGRESS_UNVERIFIED' }); }
              if (selectedProxy.exitIp && observedExit !== selectedProxy.exitIp)
                throw Object.assign(new Error(`Proxy exit changed from ${selectedProxy.exitIp} to ${observedExit}`),
                  { code: 'PROXY_EXIT_CHANGED' });
              selectedProxy.exitIp = observedExit;
              selectedProxy.verifiedAt = now();
              result.proxyExitIp = observedExit;
              await log('proxy_exit_verified', { proxyId: selectedProxy.id, exitIp: observedExit });
            }
            if (attemptRecord.strategy === 'bridge') closeTlsBridge = await installTlsBridge(context, selectedProxy.proxy, log,
              failure => bridgeFailures.push(failure), assetCache,
              { flightHttp1: opts.flightHttp1Bridge });
            if (runtime?.closing) throw Object.assign(new Error('Browser worker is shutting down'), { code: 'COLLECTION_CANCELLED' });
            page = runtime?.page && !runtime.page.isClosed() ? runtime.page :
              reusablePage && !reusablePage.isClosed() ? reusablePage : await context.newPage();
            if (!runtime) reusablePage = page;
            if (runtime) {
              runtime.page = page;
            }
            await page.setViewportSize({ width: 1440, height: 900 });
            diagnostics = await observeNetwork(page);
            const navigatorWebdriver = await page.evaluate(() => navigator.webdriver).catch(() => null);
            const navigatorUserAgent = await page.evaluate(() => navigator.userAgent).catch(() => null);
            attemptRecord.navigatorWebdriver = navigatorWebdriver;
            await log('browser_automation_signal', { query, attempt: attempt + 1,
              navigatorWebdriver, navigatorUserAgent });
            await stage('browser_ready');
            listen('request', request => {
              if (captureFlightResponses && isFlightSearchResponse(request.url())) {
                armedFlightRequests.add(request);
                // Anchor the next date's interval to the actual flight POST;
                // homepage navigation can delay its request after the click.
                if (request.method() === 'POST') lastSearch = Date.now();
              }
              if (!isCriticalPageResource(request.url(), request.resourceType())) return;
              const item = { at: now(), proxyId: selectedProxy.id,
                started: true, resourceType: request.resourceType(), url: redactUrl(request.url()) };
              pendingResources.set(request, item);
              recordNetwork(item);
            });
            listen('requestfinished', request => pendingResources.delete(request));
            listen('response', response => {
              const url = response.url();
              if (isIndigoUrl(url)) {
                const item = { at: now(), proxyId: selectedProxy.id, status: response.status(),
                  resourceType: response.request().resourceType(), url: redactUrl(url) };
                recordNetwork(item);
              }
              if (armedFlightRequests.has(response.request()) && isFlightSearchResponse(url) && response.status() === 200) {
                responseReads.push(response.text().then(body => {
                  flightResponses.push({ body, sourceUrl: redactUrl(url), capturedAt: now() });
                }).catch(error => {
                  pageErrors.push({ at: now(), proxyId: selectedProxy.id,
                    message: `Flight-search response body unavailable: ${error.message}` });
                }));
              } else if (armedFlightRequests.has(response.request()) && isFlightSearchResponse(url) && [401, 403, 429].includes(response.status())) {
                const status = response.status();
                const file = `flight-search-http-${status}-attempt-${attempt + 1}-${failureResponseReads.length + 1}.bin`;
                failureResponseReads.push(response.body().then(async body => {
                  const saved = body.subarray(0, 65536);
                  const fault = flightHttpFault(status, saved.toString('utf8'));
                  if (fault) flightHttpFaults.push(fault);
                  await fs.writeFile(path.join(dir, file), saved, { mode: 0o600 });
                  result.evidence.push({ file, status, sourceUrl: redactUrl(url),
                    contentType: response.headers()['content-type'] || null,
                    bytes: saved.length, truncated: body.length > saved.length,
                    sha256: sha256(saved), capturedAt: now() });
                  await log('flight_http_failure_evidence', { status, file, bytes: saved.length });
                }).catch(error => {
                  pageErrors.push({ at: now(), proxyId: selectedProxy.id,
                    message: `Flight-search HTTP ${status} body unavailable: ${error.message}` });
                }));
              }
            });
            listen('requestfailed', request => {
              pendingResources.delete(request);
              if (isIndigoUrl(request.url())) recordNetwork({ at: now(), proxyId: selectedProxy.id,
                failed: request.failure()?.errorText, resourceType: request.resourceType(),
                url: redactUrl(request.url()) });
            });
            listen('pageerror', error => {
              if (pageErrors.length < 50) pageErrors.push({ at: now(), proxyId: selectedProxy.id,
                message: error.message });
            });
            const editCurrentResults = resultsRoute === `${query.origin}-${query.destination}` &&
              page.url().includes(RESULTS_PATH);
            let homeStatus = null;
            if (editCurrentResults) {
              const editFault = await pageFault(page, null, net, attemptNetStart);
              if (editFault) throw Object.assign(new Error(editFault.detail), { code: editFault.code });
              await openRouteEdit(page);
              await stage('edit_widget_ready');
            } else {
              const response = await page.goto(HOME, { waitUntil: 'domcontentloaded', timeout: 45000 });
              homeStatus = response?.status() ?? null;
              await stage('homepage_loaded');
              const homeState = await waitForState(page, async () => {
                const fault = await pageFault(page, homeStatus, net, attemptNetStart);
                if (fault) return { fault };
                if (await page.getByRole('main', { name: 'Booking Widget' }).getByRole('button', { name: /^sourceCity/ }).count()) return { ready: true };
                return null;
              }, 20000);
              result.evidence.push(await evidence(page, dir, `home-attempt-${attempt + 1}`));
              if (homeState?.fault) {
                const { code, detail } = homeState.fault;
                throw Object.assign(new Error(detail), { code });
              }
              if (!homeState?.ready) throw Object.assign(new Error('Booking widget did not render within 20 seconds'), { code: 'BOOKING_WIDGET_UNAVAILABLE' });
              await stage('widget_ready');
            }
            attemptRecord.qualification = { at: now(), homeStatus, widgetVisible: true,
              reusedResultsPage: editCurrentResults,
              proxyExitIp: selectedProxy.exitIp || null,
              widgetResources: net.slice(attemptNetStart).filter(item =>
                /\/bw-(?:main|additional)\.json|\/v1\/setting\/indigowidgets/.test(item.url))
                .map(({ url, status, failed }) => ({ url, status: status || null, failed: failed || null })) };
            const cookie = page.getByRole('button', { name: 'Accept Essential Only' });
            if (await cookie.count()) {
              await pause('cookie_choice');
              await cookie.click().catch(() => {});
            }
            const typingDelayMs = opts.interactionDelayMs ?
              Math.max(80, Math.min(300, Math.floor(opts.interactionDelayMs / 6))) : 0;
            if (await selectedAirportCode(page, 'source') !== query.origin)
              await chooseAirport(page, 'source', query.origin, pause, typingDelayMs,
                opts.headless);
            if (await selectedAirportCode(page, 'destination') !== query.destination)
              await chooseAirport(page, 'destination', query.destination, pause, typingDelayMs);
            // The existing results widget confirms the exact date itself;
            // follow-up edits do not need the initial form's action delays.
            await chooseDate(page, query.travelDate, editCurrentResults ? undefined : pause);
            const selectedOrigin = await selectedAirportCode(page, 'source');
            const selectedDestination = await selectedAirportCode(page, 'destination');
            if (selectedOrigin !== query.origin || selectedDestination !== query.destination)
              throw Object.assign(new Error(`Form route did not match query: selected ${selectedOrigin || 'none'}-${selectedDestination || 'none'}`),
                { code: 'FORM_MISMATCH' });
            await stage('route_date_confirmed');
            result.evidence.push(await evidence(page, dir, `filled-search-attempt-${attempt + 1}`));
            if (!editCurrentResults) await pause('review_before_search');
            const readiness = await waitForBookingSession(page, pendingResources,
              () => pageFault(page, null, net, attemptNetStart));
            attemptRecord.browserEnvironment = await browserEnvironment(page);
            await log('booking_session_ready', { query, ...readiness,
              browserEnvironment: attemptRecord.browserEnvironment });
            await stopOnPageFault(page, net, attemptNetStart);
            const gap = opts.minIntervalMs - (Date.now() - lastSearch);
            if (gap > 0) {
              await log('search_pacing', { query, intervalMs: opts.minIntervalMs,
                waitMs: gap, nextSearchAt: new Date(lastSearch + opts.minIntervalMs).toISOString(),
                detail: `Waiting ${Math.ceil(gap / 1000)} seconds before the next date search` });
              await sleep(gap);
            }
            await stopOnPageFault(page, net, attemptNetStart);
            await closeDepartureDatePicker(page, query.travelDate);
            lastSearch = Date.now();
            await log('search_start', { query, proxyId: selectedProxy.id,
              strategy: attemptRecord.strategy, attempt: attempt + 1 });
            captureFlightResponses = true;
            await (await flightSubmitButton(page)).click();
            await log('search_submitted', { query, atUrl: redactUrl(page.url()) });
            await stage('search_submitted');
            const state = await waitForState(page, async () => {
              const fault = await pageFault(page, null, net, attemptNetStart);
              if (fault) return { fault };
              const matchedResponse = matchingFlightResponse(flightResponses, query);
              if (matchedResponse && await freshResultsMatch(page, query, matchedResponse.fares))
                return { results: true, matchedResponse };
              return null;
            }, 45000);
            const resultPageEvidence = await evidence(page, dir, `results-attempt-${attempt + 1}`);
            result.evidence.push(resultPageEvidence);
            if (state?.fault) throw Object.assign(new Error(state.fault.detail), { code: state.fault.code });
            if (state?.empty) throw Object.assign(new Error('IndiGo displayed an empty result state'), { code: 'EMPTY_RESULTS' });
            if (!state?.results) throw Object.assign(new Error(`No validated result state at ${redactUrl(page.url())}`), { code: 'RESULTS_UNVERIFIED' });
            if (!resultPageEvidence.html || !resultPageEvidence.screenshot)
              throw Object.assign(new Error('Results page HTML or screenshot could not be saved'),
                { code: 'EVIDENCE_CAPTURE_FAILED' });
            await stage('results_rendered');
            await Promise.allSettled(responseReads);
            // The prior result rows can remain visible while the edit search is
            // loading. Require both this submit's exact response and its date
            // in the rendered header, plus a visible row from that response.
            const matched = state?.matchedResponse || matchingFlightResponse(flightResponses, query);
            if (!matched) throw Object.assign(new Error('Results appeared without a readable matching IndiGo flight-search response'),
              { code: 'FARE_RESPONSE_UNVERIFIED' });
            const { response: flightResponse, fares: responseFares } = matched;
            if (!responseFares.size) throw Object.assign(new Error('IndiGo response contained no route-matched fares with a valid price breakdown'),
              { code: 'FARE_RESPONSE_UNVERIFIED' });
            const responseFile = `flight-search-attempt-${attempt + 1}.json`;
            await fs.writeFile(path.join(dir, responseFile), flightResponse.body, { mode: 0o600 });
            const responseEvidence = { file: responseFile, sha256: sha256(flightResponse.body),
              capturedAt: flightResponse.capturedAt,
              sourceUrl: flightResponse.sourceUrl };
            result.evidence.push(responseEvidence);
            await stage('airline_response_verified');
            if (opts.allFlights)
              await collectAllRows(page, query, dir, log, net, attemptNetStart, result,
                responseFares, responseEvidence, resultPageEvidence,
                () => writeJson(path.join(dir, 'result.json'), result));
            else
              await collectRows(page, query, dir, opts.maxFlights, log, net, attemptNetStart, result,
                responseFares, responseEvidence, resultPageEvidence,
                () => writeJson(path.join(dir, 'result.json'), result));
            if (!result.fares.length) throw Object.assign(new Error('Rows existed, but no route-matched fare with a valid breakdown was captured'), { code: 'PARSER_UNVERIFIED' });
            await stage('fare_verified');
            result.status = result.errors.length ? 'partial' : 'ok';
            result.cause = null;
            pool.success(selectedProxy.id);
            failureCircuit.reset(selectedProxy.id);
            await stage('complete');
            await log('search_complete', { query, status: result.status, fares: result.fares.length });
            resultsRoute = `${query.origin}-${query.destination}`;
            reusablePage = page;
            break;
          } catch (error) {
            await Promise.race([Promise.allSettled(failureResponseReads), sleep(5000)]);
            const code = error.code ||
              (/ERR_CERT_|SEC_ERROR_UNKNOWN_ISSUER|SSL_ERROR_BAD_CERT/.test(error.message) ?
                'TLS_TRUST_FAILURE' : error.name === 'TimeoutError' ? 'TIMEOUT' : 'SEARCH_ERROR');
            const failedResources = net.slice(attemptNetStart).filter(item => item.failed &&
              isCriticalPageResource(item.url, item.resourceType) &&
              item.proxyId === selectedProxy?.id).slice(-5);
            const proxyConnectionFailure = proxyConnectionFault(failedResources, Boolean(selectedProxy?.proxy));
            const stalledResources = [...pendingResources.values()].slice(-10);
            const bridgeCertFailure = bridgeFailures.find(item =>
              /CertificateVerifyError|self.signed certificate|certificate verify failed|curl: \(60\)/i.test(item.message));
            const browserCertFailure = failedResources.find(item =>
              /ERR_CERT_|SEC_ERROR_|SSL_ERROR_/i.test(item.failed || ''));
            let actualCode = bridgeCertFailure || browserCertFailure ? 'TLS_TRUST_FAILURE' :
              (isNavigationTransportFailure(error.message) ?
                'SITE_NETWORK_FAILURE' :
              ['BOOKING_WIDGET_UNAVAILABLE', 'TIMEOUT'].includes(code) &&
              (failedResources.length || stalledResources.length) ? 'SITE_NETWORK_FAILURE' : code);
            const observedFault = page ? await pageFault(page, null, net, attemptNetStart).catch(() => null) : null;
            const diagnosticFault = networkAccessFault((diagnostics?.events || [])
              .filter(item => item.kind === 'response_status' && item.method !== 'OPTIONS'), 0);
            if (observedFault && ['ACCESS_DENIED', 'CAPTCHA', 'SESSION_EXPIRED', 'RATE_LIMITED'].includes(observedFault.code))
              actualCode = observedFault.code;
            const flightHttpFaultSeen = flightHttpFaults.at(-1);
            if (flightHttpFaultSeen?.code === 'SESSION_INVALID') actualCode = 'SESSION_INVALID';
            const bridgeFlightFailure = bridgeFailures.findLast(item => item.path === '/v2/flight/search');
            if (bridgeFlightFailure && !['ACCESS_DENIED', 'CAPTCHA', 'SESSION_EXPIRED', 'SESSION_INVALID',
              'RATE_LIMITED', 'TLS_TRUST_FAILURE'].includes(actualCode)) actualCode = 'SITE_NETWORK_FAILURE';
            const flightTransportFault = flightSearchTransportFault(net, attemptNetStart);
            actualCode = preferFlightTransportFailure(actualCode, flightTransportFault);
            const stalledFlightFault = stalledFlightSearchFault(stalledResources);
            if (['EMPTY_RESULTS', 'RESULTS_UNVERIFIED'].includes(actualCode) && stalledFlightFault)
              actualCode = stalledFlightFault.code;
            const resultsDocumentFault = stalledResultsDocumentFault(stalledResources);
            if (actualCode === 'RESULTS_UNVERIFIED' && resultsDocumentFault)
              actualCode = resultsDocumentFault.code;
            if (diagnosticFault && flightHttpFaultSeen?.code !== 'SESSION_INVALID')
              actualCode = diagnosticFault.code;
            if (runtime?.closing) actualCode = 'COLLECTION_CANCELLED';
            else if (proxyConnectionFailure && ![
              'ACCESS_DENIED', 'CAPTCHA', 'SESSION_EXPIRED', 'SESSION_INVALID',
              'RATE_LIMITED', 'TLS_TRUST_FAILURE'
            ].includes(actualCode)) actualCode = proxyConnectionFailure.code;
            result.cause = { code: actualCode,
              detail: proxyConnectionFailure && actualCode === proxyConnectionFailure.code ? proxyConnectionFailure.detail :
                flightHttpFaultSeen && actualCode === flightHttpFaultSeen.code ? flightHttpFaultSeen.detail :
                diagnosticFault && actualCode === diagnosticFault.code ? diagnosticFault.detail :
                observedFault && actualCode === observedFault.code ? observedFault.detail :
                bridgeFlightFailure && actualCode === 'SITE_NETWORK_FAILURE' ?
                  `IndiGo flight search HTTP/1.1 bridge failed: ${bridgeFlightFailure.message}` :
                flightTransportFault && actualCode === flightTransportFault.code ? flightTransportFault.detail :
                stalledFlightFault && actualCode === stalledFlightFault.code ? stalledFlightFault.detail :
                resultsDocumentFault && actualCode === resultsDocumentFault.code ? resultsDocumentFault.detail :
                bridgeCertFailure ? `Bridge certificate validation failed at ${bridgeCertFailure.path}: ${bridgeCertFailure.message}` :
                browserCertFailure ? `Browser certificate validation failed at ${browserCertFailure.url}: ${browserCertFailure.failed}` : error.message,
              stageUrl: page ? redactUrl(page.url()) : null, proxyId: selectedProxy?.id || null,
              failedResources, stalledResources, bridgeFailures: bridgeFailures.slice(-5), attempt: attempt + 1 };
            const failureAt = now();
            result.cause.failedAt = failureAt;
            result.cause.failedAtStage = attemptRecord.stage;
            if (diagnosticFault?.retryAfterSeconds !== undefined)
              result.cause.retryAfterSeconds = diagnosticFault.retryAfterSeconds;
            attemptRecord.failure = { at: failureAt, failedAtStage: attemptRecord.stage,
              code: actualCode, detail: result.cause.detail };
            await writeJson(path.join(dir, 'result.json'), result);
            if (page) result.evidence.push(await evidence(page, dir, `failure-attempt-${attempt + 1}`));
            else if (['PROXY_EGRESS_UNVERIFIED', 'PROXY_EXIT_CHANGED'].includes(actualCode)) {
              const captureErrorFile = `failure-capture-error-attempt-${attempt + 1}.json`;
              const proxyServer = selectedProxy?.proxy?.server || '';
              const captureError = { at: failureAt, stage: attemptRecord.stage,
                attempt: attempt + 1, code: actualCode,
                error: { name: error.name || 'Error', message: result.cause.detail },
                proxyId: selectedProxy?.id || null,
                proxyServerSha256: proxyServer ? sha256(proxyServer) : null,
                searchPageCreated: false, searchPageEvidence: null,
                egressCheckMayHaveUsedTemporaryPage: true };
              const captureErrorText = JSON.stringify(captureError, null, 2) + '\n';
              await fs.writeFile(path.join(dir, captureErrorFile), captureErrorText, { mode: 0o600 });
              result.evidence.push({ captureErrorFile,
                captureErrorSha256: sha256(captureErrorText), type: 'attempt_failure_capture',
                capturedAt: failureAt });
            }
            await log('search_failure', { query, ...result.cause });
            if (actualCode === 'CAPTCHA' && opts.captchaHandoff && !opts.headless && !handoffUsed && page) {
              handoffUsed = true;
              if (await manualCaptchaHandoff(page, log)) {
                attempt--;
                continue;
              }
            }
            if (page && context && mayResetIndigoSession({ code: actualCode,
                resetUsed: sessionResetUsed, attempt, retries: opts.retries,
                browserEngine: opts.browserEngine, cdpUrl: opts.cdpUrl,
                deferRetry: opts.retries === 0,
                launcherOwned: process.env.INDIGO_LAUNCHER_OWNED === '1' })) {
              sessionResetUsed = true;
              try {
                const clearedOrigins = await resetIndigoSiteSession(context, page, net);
                await log('session_reset', { query, reason: actualCode, clearedOrigins,
                  attempt: attempt + 1 });
                if (attempt < opts.retries) {
                  await log('backoff', { milliseconds: RETRY_DELAY_MS, reason: actualCode });
                  await waitForRetry(RETRY_DELAY_MS, { isCancelled: () => Boolean(runtime?.closing) });
                  continue;
                }
                // The central queue owns the next attempt. Prepare an invalid
                // owned session now, then release its browser during cooldown.
                await log('session_reset_deferred', { query, reason: actualCode,
                  retryAfterSeconds: RETRY_DELAY_MS / 1000 });
              } catch (resetError) {
                if (resetError.code === 'COLLECTION_CANCELLED') throw resetError;
                result.cause.resetFailure = resetError.message;
                await log('session_reset_failed', { query, reason: actualCode,
                  detail: resetError.message });
              }
            }
            if (['ACCESS_DENIED', 'CAPTCHA', 'SESSION_EXPIRED', 'SESSION_INVALID', 'RATE_LIMITED'].includes(actualCode)) {
              stopBatch = true;
              result.status = ['SESSION_EXPIRED', 'SESSION_INVALID'].includes(actualCode) ? 'failed' : 'blocked';
              break;
            }
            const transportFailure = ['SITE_NETWORK_FAILURE', 'PROXY_EGRESS_UNVERIFIED',
              'PROXY_EXIT_CHANGED'].includes(actualCode) ||
              (actualCode === 'TLS_TRUST_FAILURE' && pool.entries.length > 1) ||
              (actualCode === 'TIMEOUT' && /page\.goto|net::|NS_ERROR/.test(error.message));
            if (selectedProxy && transportFailure) {
              const cooldownMs = pool.transportFailure(selectedProxy.id);
              pinnedProxyId = null;
              await log(selectedProxy.proxy ? 'proxy_transport_failure' : 'direct_transport_failure',
                { proxyId: selectedProxy.id, cooldownMs });
            }
            if (selectedProxy && opts.autoTransport && attempt < opts.retries &&
                shouldTryBridge(result.cause, attemptRecord.strategy, autoBridgeAvailable,
                  attemptRecord.stage)) {
              strategyByProxy.set(selectedProxy.id, 'bridge');
              await log('transport_strategy_changed', { proxyId: selectedProxy.id,
                from: 'browser', to: 'bridge', reason: 'booking widget transport failure' });
            }
            const circuit = selectedProxy && failureCircuit.record(selectedProxy.id, result.cause);
            if (circuit?.open && pool.entries.length === 1) {
              result.status = result.fares.length ? 'partial' : 'failed';
              result.cause.circuit = circuit;
              stopBatch = true;
              await log('circuit_open', { proxyId: selectedProxy.id, ...circuit });
              break;
            }
            if (['EMPTY_RESULTS', 'PARSER_UNVERIFIED', 'FARE_RESPONSE_UNVERIFIED',
                'FORM_MISMATCH', 'SITE_ERROR', 'COVERAGE_INCOMPLETE', 'COLLECTION_CANCELLED'].includes(actualCode) ||
                (actualCode === 'TLS_TRUST_FAILURE' && pool.entries.length === 1) ||
                result.fares.length || attempt === opts.retries) {
              result.status = result.fares.length ? 'partial' : 'failed'; break;
            }
            const delay = RETRY_DELAY_MS;
            await log('backoff', { milliseconds: delay, reason: actualCode });
            await waitForRetry(delay, { isCancelled: () => Boolean(runtime?.closing) });
          } finally {
            attemptRecord.finishedAt = now();
            const diagnosticFile = `network-diagnostics-attempt-${attemptRecord.number}.json`;
            if (diagnostics) {
              await diagnostics.close();
              const diagnostic = { available: diagnostics.available,
                reason: diagnostics.reason || null, events: diagnostics.events };
              const diagnosticText = JSON.stringify(diagnostic, null, 2) + '\n';
              await fs.writeFile(path.join(dir, diagnosticFile), diagnosticText, { mode: 0o600 });
              result.evidence.push({ file: diagnosticFile, type: 'network_diagnostics',
                sha256: sha256(diagnosticText), capturedAt: now() });
            }
            for (const [name, handler] of listeners) page?.off(name, handler);
            if (!runtime && attemptRecord.failure) {
              await page?.close().catch(() => {});
              reusablePage = null;
              resultsRoute = null;
            }
            await closeTlsBridge?.().catch(() => {});
            if (!opts.cdpUrl && attemptRecord.failure) {
              await context?.close().catch(() => {});
              context = null;
            }
          }
        }
      } finally {
        result.collectedAt = now();
        await writeJson(path.join(dir, 'network.json'), net);
        await writeJson(path.join(dir, 'page-errors.json'), pageErrors);
        await writeJson(path.join(dir, 'result.json'), result);
        manifest.proxyPool = pool.snapshot();
        await writeJson(path.join(root, 'manifest.json'), manifest);
      }
      if (stopBatch) {
        await log('batch_stopped', { reason: result.cause?.code, after: query });
        for (let remaining = index + 1; remaining < opts.searches.length; remaining++) {
          const skippedQuery = opts.searches[remaining];
          const skippedDir = path.join(root,
            `${String(remaining + 1).padStart(2, '0')}-${skippedQuery.origin}-${skippedQuery.destination}-${skippedQuery.travelDate}`);
          await fs.mkdir(skippedDir, { recursive: true });
          const skipped = { query: skippedQuery, startedAt: null, collectedAt: now(),
            status: 'skipped', cause: { code: 'BATCH_STOPPED', after: query,
              reason: result.cause?.code || 'UNKNOWN' }, fares: [], evidence: [], errors: [], attempts: [] };
          manifest.searches.push(skipped);
          await writeJson(path.join(skippedDir, 'result.json'), skipped);
          await log('search_skipped', { query: skippedQuery, reason: skipped.cause });
        }
        break;
      }
    }
    manifest.status = manifest.searches.every(r => r.status === 'ok') ? 'ok' :
      manifest.searches.some(r => r.status === 'blocked') ? 'blocked' :
      manifest.searches.some(r => r.status === 'ok' || r.status === 'partial') ? 'partial' : 'failed';
  } catch (error) {
    await recordRunFailure({ root, manifest, queries: opts.searches, error, log, setupComplete });
  } finally {
    if (backgroundSignalHandler) {
      process.off('SIGTERM', backgroundSignalHandler);
      process.off('SIGINT', backgroundSignalHandler);
    }
    if (!opts.cdpUrl) await context?.close().catch(() => {});
    if (!runtime) {
      await anchorPage?.close().catch(() => {});
      await browser?.close().catch(() => {});
    }
    await directDisplay?.close().catch(() => {});
    if (directDisplay) {
      manifest.virtualDisplay = directDisplay.evidence;
      await writeJson(path.join(root, 'virtual-display.json'), directDisplay.evidence);
    }
    manifest.finishedAt = now();
    await writeJson(path.join(root, 'manifest.json'), manifest);
    if (!runtime) {
      console.log(`RUN_DIR=${root}`);
      process.exitCode = manifest.status === 'ok' ? 0 : 2;
    }
  }
  return { runRoot: root, status: manifest.status, exitCode: manifest.status === 'ok' ? 0 : 2 };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  collectSearches().catch(error => { console.error(error.stack || error.message); process.exitCode = 2; });
