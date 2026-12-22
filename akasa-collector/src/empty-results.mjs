import { parseHTML } from 'linkedom';

const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
const noFlights = /\b(?:no flights? (?:(?:are|were) )?(?:available|found)|(?:could not|couldn't|cannot|can't) find (?:any )?flights?|we (?:do not|don't) have (?:any )?flights?)\b/i;

// Empty results contain no journey designators. Bind them to the actual POST,
// rather than inferring the requested day from an adjacent calendar tile.
export function verifySubmittedQuery(body, query) {
  let payload;
  try { payload = typeof body === 'string' ? JSON.parse(body) : body; }
  catch { return false; }
  if (!Array.isArray(payload?.criteria) || payload.criteria.length !== 1) return false;
  const { stations, dates } = payload.criteria[0] || {};
  const oneCode = (codes, code) => Array.isArray(codes) && codes.length === 1 && codes[0] === code;
  const types = payload.passengers?.types;
  return oneCode(stations?.originStationCodes, query.origin) &&
    oneCode(stations?.destinationStationCodes, query.destination) &&
    dates?.beginDate === `${query.travelDate}T00:00:00` &&
    (dates.endDate === undefined || dates.endDate === dates.beginDate) &&
    Object.keys(dates).every(key => ['beginDate', 'endDate'].includes(key)) &&
    Array.isArray(types) && types.filter(item => item?.type === 'ADT').length === 1 &&
    types.every(item => item && ['ADT','CHD','INF'].includes(item.type) &&
      item.count === (item.type === 'ADT' ? 1 : 0)) &&
    new Set(types.map(item => item.type)).size === types.length &&
    payload.codes?.currencyCode === 'INR' && !payload.codes?.promotionCode &&
    !payload.promoEngineCode && !payload.offerCode;
}

export function isEmptySearchResponse(body) {
  try {
    const payload = typeof body === 'string' ? JSON.parse(body) : body;
    const data = payload?.data;
    const emptyResultsArray = Array.isArray(data?.results) && (
      data.results.length === 0 ||
      data.results.every(entry => entry && typeof entry === 'object' && !Array.isArray(entry) &&
        Object.keys(entry).length === 1 && Array.isArray(entry.trips) && entry.trips.length === 0)
    );
    return Boolean(data && typeof data === 'object' && !Array.isArray(data) &&
      Object.keys(payload).every(key => ['data', 'error', 'errors'].includes(key)) &&
      Object.keys(data).every(key => ['currencyCode', 'currentSourceOrganization', 'faresAvailable',
        'includeTaxesAndFees', 'promotionCode', 'results', 'validPromoEngineCode', 'error', 'errors'].includes(key)) &&
      emptyResultsArray &&
      Array.isArray(data.faresAvailable) && data.faresAvailable.length === 0 &&
      (data.currencyCode === null || data.currencyCode === 'INR') &&
      typeof data.includeTaxesAndFees === 'boolean' &&
      typeof data.validPromoEngineCode === 'boolean' &&
      [payload.errors, payload.error, data.errors, data.error].every(value =>
        value === undefined || value === null || (Array.isArray(value) && value.length === 0)));
  } catch { return false; }
}

export function matchesDepartureDate(value, isoDate) {
  const match = normalize(value).match(/(?:^|,\s*)(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
  if (!match) return false;
  const date = new Date(`${isoDate}T12:00:00Z`);
  if (!Number.isFinite(date.getTime())) return false;
  const month = new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' }).format(date);
  return Number(match[1]) === date.getUTCDate() &&
    match[2].slice(0, 3).toLowerCase() === month.toLowerCase() && Number(match[3]) === date.getUTCFullYear();
}

export function formQueryFacts(html, query) {
  const { document } = parseHTML(html);
  const input = name => [...document.querySelectorAll(`input[name="${name}"]`)];
  const from = input('From'), to = input('To'), departure = input('DepartureDate');
  const oneWay = [...document.querySelectorAll('input[type="radio"][value="ONE_WAY"][checked]')];
  if (from.length !== 1 || to.length !== 1 || departure.length !== 1 ||
      !from[0].getAttribute('value')?.endsWith(`(${query.origin})`) ||
      !to[0].getAttribute('value')?.endsWith(`(${query.destination})`) ||
      !matchesDepartureDate(departure[0].getAttribute('value'), query.travelDate) ||
      oneWay.length !== 1 || !['oneway','booking-trip-type'].includes(oneWay[0].getAttribute('name')) ||
      document.querySelector('input[type="radio"][value="ROUND_TRIP"][checked]')) return null;
  return { originName: normalize(from[0].getAttribute('value').replace(/\s*\([A-Z]{3}\)$/, '')),
    destinationName: normalize(to[0].getAttribute('value').replace(/\s*\([A-Z]{3}\)$/, '')) };
}

function hidden(node, cssHidden = []) {
  for (let current = node; current; current = current.parentElement) {
    if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEADER', 'NAV', 'FOOTER'].includes(current.tagName) ||
        current.hasAttribute('hidden') || current.getAttribute('aria-hidden') === 'true' ||
        current.classList.contains('hidden') || current.classList.contains('invisible') ||
        /(?:^|;)\s*(?:display\s*:\s*none\b|visibility\s*:\s*(?:hidden|collapse)\b|opacity\s*:\s*0(?:\s|;|$))/i.test(current.getAttribute('style') || '') ||
        cssHidden.some(selector => { try { return current.matches(selector); } catch { return false; } })) return true;
  }
  return false;
}

function visibleTextOf(node, cssHidden) {
  const parts=[];
  const visit=current=>{
    if(current.nodeType===3) {
      if(current.parentElement&&!hidden(current.parentElement,cssHidden))parts.push(current.textContent);
      return;
    }
    if(current.nodeType===1&&hidden(current,cssHidden))return;
    for(const child of current.childNodes||[])visit(child);
  };
  visit(node);
  return normalize(parts.join(' '));
}

function displayDaysFor(isoDate) {
  const date = new Date(`${isoDate}T12:00:00Z`);
  return [...new Set(['2-digit', 'numeric'].map(day =>
    new Intl.DateTimeFormat('en-GB', { weekday: 'short', day, month: 'short', timeZone: 'UTC' })
      .format(date).replace(/^(\w+)\s+/, '$1, ')))];
}

export function emptyPageFacts(html, query, form) {
  const { document } = parseHTML(html);
  const cssHidden = [];
  for (const style of document.querySelectorAll('style')) {
    try {
      for (const rule of style.sheet?.cssRules || []) {
        if (rule.selectorText && (rule.style?.display === 'none' ||
            ['hidden', 'collapse'].includes(rule.style?.visibility) || rule.style?.opacity === '0'))
          cssHidden.push(rule.selectorText);
      }
    } catch { /* Browser-computed visibility is also mandatory at collection. */ }
  }
  const visible = selector => [...document.querySelectorAll(selector)].filter(node => !hidden(node, cssHidden));
  const text = node => visibleTextOf(node, cssHidden);
  const loaders = visible('[class*="Pageloader_loaderCover"], [class*="ShimmerLoader_shimmerBox"], [role="progressbar"], [aria-busy="true"]');
  const cards = visible('[aria-label="flight card"]');
  const visibleText = text(document.body || document);
  const errorState = /\b(?:access denied|request blocked|forbidden|captcha|verify you are human|security challenge|something went wrong|server error|try again|session expired|too many requests|rate limit|temporarily unavailable|unable to (?:load|fetch)|no flights? found to match your filters)\b/i.test(visibleText);
  const displayDays = displayDaysFor(query.travelDate);
  const headerNodes = visible('[id="sectionFlightSearchHeader"]').filter(node =>
    text(node).includes(`One Way: ${form.originName} - ${form.destinationName}`));
  const selected = visible('[role="tab"]').filter(node => node.classList.contains('bg-primary') ||
    node.classList.contains('bg-secondary') || node.getAttribute('aria-selected') === 'true');
  const matchesHeader = day => headerNodes.filter(node => text(node).includes(`${day} • 1 Guest(s)`));
  const matchesSelected = day => selected.length > 0 && selected.every(node =>
    text(node) === `${day}--` || text(node) === `${day} --`);
  const displayDay = displayDays.find(day => matchesHeader(day).length > 0 && matchesSelected(day)) || displayDays[0];
  const headers = matchesHeader(displayDay);
  const selectedCorrect = matchesSelected(displayDay);
  const candidates = visible('h1,h2,h3,h4,p,div,span').filter(node =>
    noFlights.test(text(node)) &&
    ![...node.children].some(child => noFlights.test(text(child))));
  const messages = candidates.filter(node => {
    const value = text(node);
    return value.length <= 600 && !/captcha|access denied|forbidden|try again|something went wrong|server error/i.test(value) &&
      !node.closest('[role="tab"], [role="tablist"]');
  });
  return { ok: headers.length > 0 && selectedCorrect && !loaders.length && !cards.length && messages.length > 0 && !errorState,
    messages: messages.map(text), selectedDay: displayDay,
    headers: headers.length, selectedDays: selected.map(text),
    loaders: loaders.length, cards: cards.length, errorState };
}

// Browser-computed visibility is checked as well as the independent saved-HTML
// checks. A loader disappearing or API [] by itself never proves no flights.
export async function waitForEmptyResults(page, query, form, { timeoutMs = 30000, intervalMs = 250, checkAccess = async () => {} } = {}) {
  const deadline = Date.now() + timeoutMs;
  let facts;
  do {
    await checkAccess();
    const html = await page.content();
    facts = emptyPageFacts(html, query, form);
    if (facts.ok) {
      const rendered = await page.locator('h1,h2,h3,h4,p,div,span').evaluateAll((nodes, messages) =>
        nodes.some(node => messages.includes((node.innerText || '').replace(/\s+/g, ' ').trim()) &&
          node.getBoundingClientRect().width > 0 && node.getBoundingClientRect().height > 0 &&
          getComputedStyle(node).visibility === 'visible'), facts.messages);
      const renderedHeader = await page.locator('[id="sectionFlightSearchHeader"]').evaluateAll((nodes, expected) =>
        nodes.some(node => node.getBoundingClientRect().width > 0 && node.getBoundingClientRect().height > 0 &&
          getComputedStyle(node).visibility === 'visible' &&
          (node.innerText || '').replace(/\s+/g, ' ').includes(expected.route) &&
          (node.innerText || '').replace(/\s+/g, ' ').includes(expected.day)),
      {route:`One Way: ${form.originName} - ${form.destinationName}`,day:`${facts.selectedDay} • 1 Guest(s)`});
      const renderedDay = await page.locator('[role="tab"]').evaluateAll((nodes, day) => {
        const selected=nodes.filter(node => (node.classList.contains('bg-primary') || node.classList.contains('bg-secondary') || node.getAttribute('aria-selected') === 'true') &&
          node.getBoundingClientRect().width > 0 && node.getBoundingClientRect().height > 0 && getComputedStyle(node).visibility === 'visible');
        return selected.length > 0 && selected.every(node => [day+'--',day+' --'].includes((node.innerText || '').replace(/\s+/g, ' ').trim()));
      },facts.selectedDay);
      if (rendered && renderedHeader && renderedDay) return facts;
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  } while (Date.now() < deadline);
  throw Object.assign(new Error('Akasa returned an empty response without a verified rendered no-flight result'),
    { code: 'EMPTY_RESULTS', facts });
}
