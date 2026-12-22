import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { flightCodes, parseDisplayedPrice, parseSearchResponse, rowTimes } from './parse.mjs';
import { emptyPageFacts, formQueryFacts, isEmptySearchResponse, verifySubmittedQuery } from './empty-results.mjs';

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function readSavedFile(directory, filename, encoding) {
  if (typeof filename !== 'string' || !filename || path.basename(filename) !== filename || filename === '.' || filename === '..')
    throw new Error('Invalid saved evidence filename');
  const base = await fs.realpath(directory);
  const file = await fs.realpath(path.join(base, filename));
  if (!file.startsWith(base + path.sep)) throw new Error('Saved evidence path escapes its search directory');
  return fs.readFile(file, encoding);
}

function rowFacts(html) {
  const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  return { flights: flightCodes(text), times: rowTimes(html),
  airports: [...html.matchAll(/<span>([A-Z]{3})<\/span>/g)].map(match => match[1]),
  price: parseDisplayedPrice(text) };
}

async function verifyEmptySearch(directory, result) {
  try {
    if (!/^[A-Z]{3}$/.test(result.query?.origin || '') || !/^[A-Z]{3}$/.test(result.query?.destination || '') ||
        result.query.origin === result.query.destination || !/^\d{4}-\d{2}-\d{2}$/.test(result.query?.travelDate || '') ||
        new Date(`${result.query.travelDate}T00:00:00Z`).toISOString().slice(0, 10) !== result.query.travelDate)
      throw new Error('Empty result query is invalid');
    if (result.emptyReason !== 'NO_FLIGHTS_AVAILABLE' || result.cause != null ||
        !Array.isArray(result.fares) || result.fares.length || result.expectedJourneys !== 0 ||
        result.pageRows !== 0 || result.nearbyRows !== 0 || !Array.isArray(result.issues) || result.issues.length ||
        !Number.isFinite(Date.parse(result.collectedAt))) throw new Error('Empty result metadata is inconsistent');
    const evidence = result.emptyEvidence;
    if (!evidence || evidence.requestMethod !== 'POST' || evidence.responseStatus !== 200 ||
        evidence.requestUrl !== 'https://prod-bl.qp.akasaair.com/api/ibe/availability/search' ||
        !/^https:\/\/www\.akasaair\.com\/flight-search(?:[/?#]|$)/.test(result.sourcePage || ''))
      throw new Error('Empty result lacks a successful official submitted search');
    const files = {};
    for (const key of ['airlineResponse', 'submittedRequest', 'resultPage', 'resultScreenshot', 'formPage', 'formScreenshot', 'provenance']) {
      if (!/^[\w.-]+$/.test(evidence[key] || '') || !/^[a-f0-9]{64}$/.test(evidence[`${key}Sha256`] || ''))
        throw new Error(`Empty result lacks hashed ${key} evidence`);
      files[key] = await readSavedFile(directory, evidence[key]);
      if (sha256(files[key]) !== evidence[`${key}Sha256`]) throw new Error(`Empty ${key} hash mismatch`);
    }
    for (const key of ['resultScreenshot', 'formScreenshot']) {
      if (files[key].length < 1000 || !files[key].subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])))
        throw new Error(`Empty ${key} is not a complete PNG screenshot`);
    }
    if (!verifySubmittedQuery(files.submittedRequest.toString(), result.query))
      throw new Error('Empty result request does not match the exact route and date');
    const provenance = JSON.parse(files.provenance.toString());
    if (['origin','destination','travelDate'].some(key => provenance.query?.[key] !== result.query[key]) ||
        provenance.requestMethod !== evidence.requestMethod || provenance.requestUrl !== evidence.requestUrl ||
        provenance.responseStatus !== evidence.responseStatus || provenance.requestSha256 !== evidence.submittedRequestSha256 ||
        provenance.responseSha256 !== evidence.airlineResponseSha256 || provenance.formSha256 !== evidence.formPageSha256 ||
        provenance.resultPageSha256 !== evidence.resultPageSha256 ||
        provenance.passengers?.adults !== 1 || provenance.passengers?.children !== 0 || provenance.passengers?.infants !== 0)
      throw new Error('Empty result request/response capture provenance disagrees with saved evidence');
    const keys = ['attemptStartedAt','formCapturedAt','submittedAt','requestStartedAt','responseReceivedAt','resultsCapturedAt'];
    const times = keys.map(key => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(provenance[key] || '') ? Date.parse(provenance[key]) : NaN);
    if (times.some(value => !Number.isFinite(value)) ||
        times.some((value, index) => index && value + (keys[index] === 'requestStartedAt' ? 250 : 0) < times[index - 1]) ||
        result.collectedAt !== provenance.resultsCapturedAt || times.at(-1) > Date.now() + 300000 ||
        new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'})
          .format(new Date(times.at(-1))) > result.query.travelDate || times.at(-1) - times[0] > 300000)
      throw new Error('Empty result has stale, future, after-travel or unordered capture timestamps');
    if (!isEmptySearchResponse(files.airlineResponse.toString()))
      throw new Error('Empty result airline response is malformed or contains availability');
    const form = formQueryFacts(files.formPage.toString(), result.query);
    if (!form) throw new Error('Empty result submitted form does not confirm the exact route and date');
    const facts = emptyPageFacts(files.resultPage.toString(), result.query, form);
    if (!facts.ok) throw new Error('Empty result lacks a rendered no-flight state for its selected route and date');
    if ((result.network || []).some(item => item.host === 'prod-bl.qp.akasaair.com' &&
        /^\/api\/(?:ibe|nsk)\//.test(item.path || '') && [401,403,429].includes(item.status)))
      throw new Error('An airline denial cannot be verified as an empty result');
    return { ok: true, status: 'empty', errors: [], fareCount: 0, query: result.query };
  } catch (error) { return { ok: false, status: 'empty', errors: [error.message], query: result.query }; }
}

export async function verifySearch(directory, expectedQuery = null) {
  const errors = [];
  const result = JSON.parse(await readSavedFile(directory, 'result.json', 'utf8'));
  if (expectedQuery && (!result.query || ['origin', 'destination', 'travelDate'].some(key =>
    result.query[key] !== expectedQuery[key])))
    return { ok: false, errors: ['Result query does not match manifest search'],
      query: result.query };
  if (result.status === 'empty') return verifyEmptySearch(directory, result);
  if (result.status !== 'ok') return { ok: false, errors: [`Search status is ${result.status}`] };
  if (!Array.isArray(result.fares) || !result.fares.length || !Number.isInteger(result.expectedJourneys) ||
      result.expectedJourneys < 1 || result.fares.length !== result.expectedJourneys ||
      result.pageRows !== result.expectedJourneys || !Array.isArray(result.issues) || result.issues.length)
    errors.push('Fare, journey, or page row counts disagree');
  const evidence = result.fares?.[0]?.evidence;
  if (!evidence) return { ok: false, errors: [...errors, 'No fare evidence'] };
  const response = await readSavedFile(directory, evidence.airlineResponse, 'utf8');
  const page = await readSavedFile(directory, evidence.resultPage, 'utf8');
  const screenshot = await readSavedFile(directory, evidence.resultScreenshot);
  const form = await readSavedFile(directory, evidence.formPage, 'utf8');
  let submittedRequest;
  try {
    if (!/^[\w.-]+$/.test(evidence.submittedRequest || '') ||
        !/^[a-f0-9]{64}$/.test(evidence.submittedRequestSha256 || ''))
      throw new Error('Exact submitted request evidence is missing');
    submittedRequest = await readSavedFile(directory, evidence.submittedRequest, 'utf8');
    if (sha256(submittedRequest) !== evidence.submittedRequestSha256)
      errors.push('Submitted request hash mismatch');
    if (!verifySubmittedQuery(submittedRequest, result.query))
      errors.push('Submitted request does not match the exact route and date');
  } catch (error) { errors.push(error.message); }
  if (sha256(response) !== evidence.airlineResponseSha256)
    errors.push('Airline response hash mismatch');
  if (evidence.resultPageSha256 && sha256(page) !== evidence.resultPageSha256)
    errors.push('Result page hash mismatch');
  if (evidence.resultScreenshotSha256 && sha256(screenshot) !== evidence.resultScreenshotSha256)
    errors.push('Result screenshot hash mismatch');
  if (evidence.formPageSha256 && sha256(form) !== evidence.formPageSha256)
    errors.push('Form page hash mismatch');
  if (!page.includes('aria-label="flight card"') || screenshot.length < 1000 ||
      !screenshot.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ||
      !form.includes(result.query.origin) || !form.includes(result.query.destination))
    errors.push('Page, screenshot, or form evidence is missing');
  if (!formQueryFacts(form, result.query))
    errors.push('Submitted form does not confirm the exact route and date');
  const journeys = parseSearchResponse(response, result.query);
  if (journeys.length !== result.expectedJourneys) errors.push('Airline journey count mismatch');
  const seen = new Set();
  for (const fare of result.fares) {
    if (fare.evidence.resultPage !== evidence.resultPage ||
        fare.evidence.resultScreenshot !== evidence.resultScreenshot ||
        fare.evidence.airlineResponse !== evidence.airlineResponse ||
        fare.evidence.airlineResponseSha256 !== evidence.airlineResponseSha256 ||
        fare.evidence.formPage !== evidence.formPage)
      errors.push(`Evidence reference mismatch for ${fare.flight}`);
    const key = `${fare.journeyKey}:${fare.rowIndex}`;
    if (seen.has(key)) errors.push(`Duplicate fare ${key}`);
    seen.add(key);
    if (fare.origin !== result.query.origin || fare.destination !== result.query.destination ||
        fare.travelDate !== result.query.travelDate || !Number.isFinite(Date.parse(fare.collectedAt)))
      errors.push(`Route, date, or timestamp mismatch for ${fare.flight}`);
    const journey = journeys.find(item => item.journeyKey === fare.journeyKey);
    if (!journey?.routeMatches || journey.flights.join(' + ') !== fare.flight ||
        journey.departureTime !== (fare.airlineDepartureTime ?? fare.departureTime) ||
        journey.arrivalTime !== (fare.airlineArrivalTime ?? fare.arrivalTime) ||
        journey.best?.key !== fare.fareAvailabilityKey ||
        JSON.stringify(journey.best?.price) !== JSON.stringify(fare.price))
      errors.push(`Airline response mismatch for ${fare.flight}`);
    const scheduleDiffers = fare.departureTime !== (fare.airlineDepartureTime ?? fare.departureTime) ||
      fare.arrivalTime !== (fare.airlineArrivalTime ?? fare.arrivalTime);
    if ((fare.scheduleDifference ?? null) !==
        (scheduleDiffers ? 'PAGE_TIME_DIFFERS_FROM_AIRLINE_RESPONSE' : null))
      errors.push(`Schedule difference label mismatch for ${fare.flight}`);
    const html = await readSavedFile(directory, fare.evidence.rowHtml, 'utf8');
    if (fare.evidence.rowHtmlSha256 && sha256(html) !== fare.evidence.rowHtmlSha256)
      errors.push(`Flight row hash mismatch for ${fare.flight}`);
    const facts = rowFacts(html);
    if (!page.includes(html) || facts.flights.join(' + ') !== fare.flight ||
        facts.airports[0] !== result.query.origin ||
        facts.airports.at(-1) !== result.query.destination ||
        facts.times.current[0] !== fare.departureTime ||
        facts.times.current[1] !== fare.arrivalTime ||
        (fare.departureTime !== (fare.airlineDepartureTime ?? fare.departureTime) &&
          !facts.times.previousByField[0].includes(fare.airlineDepartureTime)) ||
        (fare.arrivalTime !== (fare.airlineArrivalTime ?? fare.arrivalTime) &&
          !facts.times.previousByField[1].includes(fare.airlineArrivalTime)) ||
        facts.price !== fare.price.displayedTotal)
      errors.push(`Displayed page row mismatch for ${fare.flight}`);
  }
  return { ok: errors.length === 0, errors, fareCount: result.fares.length,
    query: result.query };
}

export async function verifyRun(directory) {
  let manifest;
  try { manifest = JSON.parse(await readSavedFile(directory, 'manifest.json', 'utf8')); }
  catch (error) { return { run: null, status: null, ok: false,
    checks: [{ name: 'manifest', ok: false, errors: [`Manifest cannot be read: ${error.message}`] }] }; }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
    return { run: null, status: null, ok: false,
      checks: [{ name: 'manifest', ok: false, errors: ['Manifest must be a JSON object'] }] };
  const checks = [];
  const searches = manifest.searches;
  if (!Array.isArray(searches) || searches.length === 0)
    return { run: manifest.id, status: manifest.status, ok: false,
      checks: [{ name: 'manifest', ok: false, errors: ['Manifest has no searches'] }] };
  if (!['complete', 'partial', 'blocked', 'failed'].includes(manifest.status))
    return { run: manifest.id, status: manifest.status, ok: false,
      checks: [{ name: 'manifest', ok: false, errors: ['Manifest has invalid or unfinished run status'] }] };
  const resultStatuses = [];
  const canonicalRunDirectory = await fs.realpath(directory).catch(() => path.resolve(directory));
  for (const [index, query] of searches.entries()) {
    if (!query || !/^[A-Z]{3}$/.test(query.origin || '') ||
        !/^[A-Z]{3}$/.test(query.destination || '') ||
        !/^\d{4}-\d{2}-\d{2}$/.test(query.travelDate || '')) {
      checks.push({ name: `search-${index + 1}`, ok: false,
        errors: ['Manifest search has an invalid route or travel date'] });
      continue;
    }
    const name = `${String(index + 1).padStart(2, '0')}-${query.origin}-${query.destination}-${query.travelDate}`;
    const searchDirectory = path.join(canonicalRunDirectory, name);
    try {
      if (await fs.realpath(searchDirectory) !== searchDirectory)
        throw new Error('Search directory is a symlink');
    } catch (error) {
      checks.push({ name, ok: false, errors: [`Search directory is unavailable or unsafe: ${error.message}`] });
      resultStatuses.push(null);
      continue;
    }
    try {
      const saved = JSON.parse(await readSavedFile(searchDirectory, 'result.json', 'utf8'));
      resultStatuses.push(saved.status);
    } catch { resultStatuses.push(null); }
    try { checks.push({ name, ...await verifySearch(searchDirectory, query) }); }
    catch (error) { checks.push({ name, ok: false, errors: [error.message] }); }
  }
  if (manifest.status === 'complete' && checks.some(check => !check.ok))
    checks.push({ name: 'manifest', ok: false,
      errors: ['Manifest claims completion while a search did not verify'] });
  if (manifest.status === 'partial' && resultStatuses.every(status => ['ok', 'empty'].includes(status)))
    checks.push({ name: 'manifest', ok: false,
      errors: ['Manifest claims a partial run but every search is marked successful'] });
  if (manifest.status === 'blocked' && !resultStatuses.includes('blocked'))
    checks.push({ name: 'manifest', ok: false,
      errors: ['Manifest claims a blocked run without a blocked search'] });
  const searchesVerified = checks.every(check => check.ok);
  return { run: manifest.id, status: manifest.status,
    ok: manifest.status === 'complete' && searchesVerified, checks };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directories = process.argv.slice(2);
  if (!directories.length) { console.error('Usage: node src/verify.mjs RUN_DIRECTORY [...]'); process.exitCode = 2; }
  else for (const directory of directories) {
    const report = await verifyRun(path.resolve(directory));
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 2;
  }
}
