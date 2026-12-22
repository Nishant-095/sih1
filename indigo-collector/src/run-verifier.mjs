import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { verifiedResponseFares } from './fare-response.mjs';
import { displayedStartingFare } from './starting-fare.mjs';
import { matchingCabin, minimumCabinOffers, cabinKey, savedCabinFares } from './cabin-fares.mjs';

const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const terminalStatuses = new Set(['ok', 'partial', 'failed', 'blocked', 'skipped', 'interrupted']);
const validQuery = q => /^[A-Z]{3}$/.test(q?.origin || '') &&
  /^[A-Z]{3}$/.test(q?.destination || '') && q.origin !== q.destination &&
  /^\d{4}-\d{2}-\d{2}$/.test(q?.travelDate || '') &&
  Number.isFinite(Date.parse(`${q.travelDate}T00:00:00Z`)) &&
  new Date(`${q.travelDate}T00:00:00Z`).toISOString().slice(0, 10) === q.travelDate;

async function readEvidence(dir, name, expectedHash, errors, label, requiredHash) {
  if (typeof name !== 'string' || path.basename(name) !== name) {
    errors.push(`${label}: invalid evidence filename`);
    return null;
  }
  try {
    const stat = await fs.lstat(path.join(dir, name));
    if (!stat.isFile() || stat.isSymbolicLink()) {
      errors.push(`${label}: evidence must be an ordinary file`);
      return null;
    }
    const data = await fs.readFile(path.join(dir, name));
    if (requiredHash && !expectedHash) errors.push(`${label}: missing SHA-256`);
    if (expectedHash && hash(data) !== expectedHash) errors.push(`${label}: SHA-256 mismatch`);
    return data;
  } catch {
    errors.push(`${label}: missing ${name}`);
    return null;
  }
}

export async function verifyRun(root, { query: selectedQuery = null } = {}) {
  const errors = [], warnings = [];
  let manifest;
  const searches = [];
  const report = () => ({ runId: manifest?.runId, root: path.resolve(root), status: manifest?.status,
    startedAt: manifest?.startedAt, diagnosticInjection: manifest?.diagnosticInjection || null,
    diagnosticModeComparison: manifest?.diagnosticModeComparison || null,
    sourceFingerprint: manifest?.sourceFingerprint || null,
    searches, validEvidence: errors.length === 0, errors, warnings });
  const body = await readEvidence(root, 'manifest.json', null, errors, 'Manifest', false);
  try { manifest = body && JSON.parse(body.toString('utf8')); }
  catch { errors.push('Manifest is invalid JSON'); }
  if (!record(manifest)) { errors.push('Manifest must be an object'); return report(); }
  if (!terminalStatuses.has(manifest.status)) errors.push('Manifest has an invalid or unfinished status');
  if (!Array.isArray(manifest.searches) || !manifest.searches.length ||
      !manifest.searches.every(record) || !Array.isArray(manifest.requestedSearches) ||
      !manifest.requestedSearches.length || !manifest.requestedSearches.every(validQuery)) {
    errors.push('Manifest searches and requestedSearches must be non-empty arrays of valid searches');
    return report();
  }
  const versioned = manifest.evidenceProtocolVersion === 1;
  const cabinMode = manifest.fareCaptureMode === 'all_cabin_starting_fares_v1';
  if (!versioned) warnings.push('Legacy run has no required per-file fare hashes');
  const eventRecords = [];
  if (versioned) {
    try {
      const data = await readEvidence(root, 'events.ndjson', null, errors, 'Run event log', false);
      const log = data?.toString('utf8') || '';
      if (!log.trim()) errors.push('Run event log is empty');
      else for (const [index, line] of log.trim().split('\n').entries()) {
        try {
          const event = JSON.parse(line);
          if (!record(event)) throw new Error('Invalid event');
          eventRecords.push(event);
        }
        catch { errors.push(`Run event log line ${index + 1} is invalid JSON`); }
      }
    } catch { errors.push('Run event log is missing'); }
  }
  if (eventRecords.some(event => event.event === 'test_fault_injected') &&
      !manifest.diagnosticInjection)
    errors.push('Injected diagnostic fault is not declared in the manifest');
  if (!Array.isArray(manifest.requestedSearches) ||
      manifest.searches?.length !== manifest.requestedSearches.length)
    errors.push('Manifest does not record every requested search');
  const summaries = (manifest.searches || []).map((summary, index) => ({ summary, index }))
    .filter(({ summary }) => !selectedQuery ||
      summary.query?.origin === selectedQuery.origin &&
      summary.query?.destination === selectedQuery.destination &&
      summary.query?.travelDate === selectedQuery.travelDate);
  if (selectedQuery && summaries.length !== 1)
    errors.push('Selected query is missing or duplicated in the run manifest');
  for (const { summary, index } of summaries) {
    const query = summary.query;
    if (!validQuery(query)) { errors.push(`Search ${index + 1}: invalid route/date`); continue; }
    if (!terminalStatuses.has(summary.status)) errors.push(`Search ${index + 1}: invalid or unfinished status`);
    const expectedQuery = manifest.requestedSearches?.[index];
    if (JSON.stringify(query) !== JSON.stringify(expectedQuery))
      errors.push(`Search ${index + 1}: query differs from request`);
    const dir = path.join(root,
      `${String(index + 1).padStart(2, '0')}-${query.origin}-${query.destination}-${query.travelDate}`);
    let result;
    try {
      const stat = await fs.lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid search directory');
      const data = await readEvidence(dir, 'result.json', null, errors, `Search ${index + 1} result`, false);
      result = data && JSON.parse(data.toString('utf8'));
    }
    catch { errors.push(`Search ${index + 1}: missing or invalid result.json`); continue; }
    if (!record(result) || !terminalStatuses.has(result.status) ||
        !Array.isArray(result.fares) || !result.fares.every(fare => record(fare) &&
          (fare.flights === undefined || Array.isArray(fare.flights))) ||
        (result.evidence !== undefined && (!Array.isArray(result.evidence) || !result.evidence.every(record))) ||
        (result.errors !== undefined && !Array.isArray(result.errors)) ||
        (result.attempts !== undefined && (!Array.isArray(result.attempts) || !result.attempts.every(record)))) {
      errors.push(`Search ${index + 1}: invalid result status or fare/evidence/attempt records`);
      continue;
    }
    if (JSON.stringify(result.query) !== JSON.stringify(query) || result.status !== summary.status)
      errors.push(`Search ${index + 1}: result and manifest disagree`);
    if (!result.collectedAt || !Number.isFinite(Date.parse(result.collectedAt)))
      errors.push(`Search ${index + 1}: missing collection timestamp`);
    if (['failed', 'blocked', 'skipped'].includes(result.status) && !result.cause)
      errors.push(`Search ${index + 1}: failure cause missing`);
    if (['ok', 'partial'].includes(result.status) && !result.fares?.length)
      errors.push(`Search ${index + 1}: success has no fares`);
    if (versioned && result.status !== 'skipped') {
      const network = await readEvidence(dir, 'network.json', null, errors,
        `Search ${index + 1} network log`, false);
      const pageErrors = await readEvidence(dir, 'page-errors.json', null, errors,
        `Search ${index + 1} page errors`, false);
      for (const [name, data] of [['network.json', network], ['page-errors.json', pageErrors]]) {
        if (!data) continue;
        try {
          if (!Array.isArray(JSON.parse(data.toString('utf8'))))
            errors.push(`Search ${index + 1}: ${name} is not an array`);
        } catch { errors.push(`Search ${index + 1}: ${name} is invalid JSON`); }
      }
      if (!Array.isArray(result.attempts) || !result.attempts.length)
        errors.push(`Search ${index + 1}: no attempt record`);
      if (!Array.isArray(result.evidence) || !result.evidence.length)
        errors.push(`Search ${index + 1}: no page or network evidence`);
      for (const [evidenceIndex, item] of (result.evidence || []).entries()) {
        const label = `Search ${index + 1} evidence ${evidenceIndex + 1}`;
        if (item.html || item.screenshot || item.captureErrorFile) {
          if (item.html) await readEvidence(dir, item.html, item.htmlSha256, errors,
            `${label} HTML`, true);
          else if (!item.captureErrorFile) errors.push(`${label}: HTML capture missing`);
          if (item.screenshot) await readEvidence(dir, item.screenshot,
            item.screenshotSha256, errors, `${label} screenshot`, true);
          else if (!item.captureErrorFile) errors.push(`${label}: screenshot capture missing`);
          if (item.captureErrorFile) await readEvidence(dir, item.captureErrorFile,
            item.captureErrorSha256, errors, `${label} capture error`, true);
        } else if (item.file) {
          await readEvidence(dir, item.file, item.sha256, errors, label, true);
        } else errors.push(`${label}: no evidence filename`);
      }
      const finalAttempt = result.attempts?.at(-1);
      if (['failed', 'blocked'].includes(result.status) &&
          finalAttempt?.failure?.code !== result.cause?.code)
        errors.push(`Search ${index + 1}: final attempt and failure cause disagree`);
      if (['failed', 'blocked'].includes(result.status) &&
          !eventRecords.some(event => event.event === 'search_failure' &&
            event.code === result.cause?.code &&
            JSON.stringify(event.query) === JSON.stringify(query)))
        errors.push(`Search ${index + 1}: failure is absent from event log`);
    }
    const resultEvidence = result.evidence?.findLast(item =>
      /^results(?:-attempt-\d+)?\.html$/.test(item.html || ''));
    if (result.fares?.length) {
      await readEvidence(dir, resultEvidence?.html, resultEvidence?.htmlSha256, errors,
        `Search ${index + 1} results HTML`, versioned);
      await readEvidence(dir, resultEvidence?.screenshot, resultEvidence?.screenshotSha256, errors,
        `Search ${index + 1} results screenshot`, versioned);
    }
    let unverifiedDisplayedCabin = false;
    for (const [fareIndex, fare] of (result.fares || []).entries()) {
      const label = `Search ${index + 1} fare ${fareIndex + 1}`;
      if (fare.evidence?.resultPage !== resultEvidence?.html ||
          fare.evidence?.resultScreenshot !== resultEvidence?.screenshot ||
          (versioned && (fare.evidence?.resultPageSha256 !== resultEvidence?.htmlSha256 ||
            fare.evidence?.resultScreenshotSha256 !== resultEvidence?.screenshotSha256)))
        errors.push(`${label}: quoted result page does not match saved page evidence`);
      if (fare.origin !== query.origin || fare.destination !== query.destination ||
          fare.travelDate !== query.travelDate || !Number.isFinite(Date.parse(fare.collectedAt)))
        errors.push(`${label}: route, date, or timestamp mismatch`);
      const price = fare.price || {};
      if (price.currency !== 'INR' || !Number.isFinite(price.base) || price.base <= 0 ||
          !Number.isFinite(price.taxesAndFees) || price.taxesAndFees < 0 ||
          !Number.isFinite(price.total) || Math.abs(price.base + price.taxesAndFees - price.total) > 1)
        errors.push(`${label}: inconsistent price`);
      const response = await readEvidence(dir, fare.sourceOffer?.responseFile,
        fare.sourceOffer?.responseSha256, errors, `${label} airline response`, true);
      let sourceJourney;
      if (response) {
        try {
          const journeys = verifiedResponseFares(JSON.parse(response.toString('utf8')), query);
          const journey = journeys.get(fare.journeyKey);
          sourceJourney = journey;
          if (!journey || journey.flights.join(',') !== (fare.flights || []).join(',') ||
              !journey.offers.some(offer => offer.currency === price.currency &&
                Math.abs(offer.base - price.base) <= 1 &&
                Math.abs(offer.taxesAndFees - price.taxesAndFees) <= 1 &&
                Math.abs(offer.total - price.total) <= 1))
            errors.push(`${label}: fare not found in airline response`);
        } catch (error) { errors.push(`${label}: invalid airline response (${error.message})`); }
      }
      const row = await readEvidence(dir, fare.evidence?.rowHtml, fare.evidence?.rowSha256,
        errors, `${label} row HTML`, versioned);
      const responseRow = (cabinMode || manifest.fareCaptureMode === 'all_starting_fares_v1') &&
        fare.evidence?.mode === 'response_row';
      const detail = responseRow ? null : await readEvidence(dir, fare.evidence?.detailHtml,
        fare.evidence?.detailSha256, errors, `${label} details HTML`, versioned);
      if (!responseRow) await readEvidence(dir, fare.evidence?.detailScreenshot,
        fare.evidence?.detailScreenshotSha256, errors, `${label} details screenshot`, versioned);
      if (row) {
        const rowHtml = row.toString('utf8');
        const rowText = rowHtml.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
        if (!rowHtml.includes(fare.journeyKey) ||
            !(fare.flights || []).every(flight => rowText.includes(flight)))
          errors.push(`${label}: row HTML does not identify the quoted journey`);
        if (responseRow && !cabinMode && (displayedStartingFare(fare.rowLabel) !== price.total ||
            !rowHtml.includes(fare.rowLabel)))
          errors.push(`${label}: displayed starting fare does not match the airline response`);
        if (cabinMode) {
          try {
            if (sourceJourney && savedCabinFares(rowHtml, sourceJourney).some(cell => !minimumCabinOffers(sourceJourney).has(cell.cabin)))
              unverifiedDisplayedCabin = true;
            const cabin = matchingCabin(fare, rowHtml, sourceJourney);
            const minimum = minimumCabinOffers(sourceJourney).get(cabin);
            if (fare.cabin !== cabin || fare.sourceOffer?.cabin !== cabin ||
                !minimum || Math.abs(minimum.total - price.total) > 1)
              errors.push(`${label}: cabin or cabin starting fare disagrees with source evidence`);
          } catch (error) { errors.push(`${label}: ${error.message}`); }
        }
      }
      if (detail && ![price.base, price.taxesAndFees, price.total].every(amount =>
        detail.toString('utf8').includes(Number(amount).toLocaleString('en-IN'))))
        errors.push(`${label}: details HTML does not show the quoted breakdown`);
    }
    if ((cabinMode || manifest.fareCaptureMode === 'all_starting_fares_v1') &&
        (result.coverage || ['ok', 'partial'].includes(result.status))) {
      const coverage = result.coverage;
      // A later retry's inventory must be checked against that retry's body,
      // rather than the first response that happened to reach the run folder.
      const responseFile = coverage?.responseFile || result.fares?.[0]?.sourceOffer?.responseFile;
      const responseItem = responseFile ? result.evidence?.find(item => item.file === responseFile) :
        result.evidence?.findLast(item => /^flight-search-attempt-\d+\.json$/.test(item.file || ''));
      if (coverage?.responseSha256 && coverage.responseSha256 !== responseItem?.sha256)
        errors.push(`Search ${index + 1}: inventory response hash reference disagrees with evidence`);
      if (responseItem && (result.fares || []).some(fare =>
          fare.sourceOffer?.responseFile !== responseItem.file ||
          fare.sourceOffer?.responseSha256 !== responseItem.sha256))
        errors.push(`Search ${index + 1}: captured fares belong to a different inventory response`);
      const response = responseItem ? await readEvidence(dir, responseItem.file,
        responseItem.sha256, errors, `Search ${index + 1} inventory response`, true) : null;
      if (!coverage || !response) errors.push(`Search ${index + 1}: missing inventory coverage`);
      else {
        try {
          const journeys = verifiedResponseFares(JSON.parse(response.toString('utf8')), query);
          const captured = new Set((result.fares || []).map(fare => fare.journeyKey));
          const missing = [...journeys.keys()].filter(key => !captured.has(key));
          const expectedCabins = [...journeys].flatMap(([journeyKey, journey]) =>
            [...minimumCabinOffers(journey).keys()].map(cabin => ({ journeyKey, cabin })));
          const capturedCabins = new Set(result.fares.map(fare => cabinKey(fare.journeyKey, fare.cabin)));
          const missingCabins = expectedCabins.filter(item => !capturedCabins.has(cabinKey(item.journeyKey, item.cabin)));
          const complete = missing.length === 0 && !result.errors?.length &&
            (!cabinMode || (!missingCabins.length && !unverifiedDisplayedCabin));
          if (coverage.expectedJourneys !== journeys.size || coverage.captured !== captured.size ||
              (!cabinMode && captured.size !== result.fares.length) ||
              JSON.stringify(coverage.missingJourneyKeys) !== JSON.stringify(missing) ||
              coverage.complete !== complete ||
              (cabinMode && (coverage.expectedCabinFares !== expectedCabins.length ||
                coverage.capturedCabinFares !== capturedCabins.size || capturedCabins.size !== result.fares.length ||
                JSON.stringify(coverage.missingCabins) !== JSON.stringify(missingCabins))))
            errors.push(`Search ${index + 1}: inventory coverage disagrees with source evidence`);
          if (result.status === 'ok' && (!coverage.complete || missing.length))
            errors.push(`Search ${index + 1}: success does not include every airline journey`);
        } catch (error) { errors.push(`Search ${index + 1}: invalid inventory response (${error.message})`); }
      }
    }
    searches.push({ query, status: result.status, fares: result.fares?.length || 0,
      cause: result.cause?.code || null, stage: result.attempts?.at(-1)?.stage || null });
  }
  if (manifest.status === 'ok' && (manifest.searches || []).some(search => search.status !== 'ok'))
    errors.push('Manifest claims success while a search did not complete');
  return report();
}

export function reliabilityGate(reports) {
  const eligible = reports.filter(report => !report.diagnosticInjection && !report.diagnosticModeComparison);
  const fingerprints = new Set(eligible.map(report => report.sourceFingerprint).filter(Boolean));
  const missingSourceFingerprints = eligible.filter(report => !report.sourceFingerprint).length;
  const searches = eligible.flatMap(report => report.searches || [])
    .filter(search => search.status !== 'skipped');
  const completed = searches.filter(search => search.status === 'ok').length;
  const routes = new Set(searches.map(search =>
    `${search.query.origin}-${search.query.destination}`));
  const dates = new Set(searches.map(search => search.query.travelDate));
  const days = new Set(eligible.map(report => report.startedAt?.slice(0, 10)).filter(Boolean));
  const successRate = searches.length ? completed / searches.length : 0;
  const criteria = { atLeast20Searches: searches.length >= 20, atLeastTwoRoutes: routes.size >= 2,
    atLeastTwoDates: dates.size >= 2, atLeastThreeDays: days.size >= 3,
    successRateAtLeast95Percent: successRate >= 0.95,
    singleSourceFingerprint: fingerprints.size === 1 && missingSourceFingerprints === 0,
    allEvidenceValid: eligible.every(report => report.validEvidence) };
  return { ready: Object.values(criteria).every(Boolean), criteria,
    searches: searches.length, completed, successRate, routes: routes.size,
    travelDates: dates.size, runDays: days.size,
    sourceFingerprints: fingerprints.size, missingSourceFingerprints,
    excludedDiagnosticRuns: reports.length - eligible.length };
}
