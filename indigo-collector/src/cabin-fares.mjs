import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseHTML } from 'linkedom';
import { verifiedResponseFares } from './fare-response.mjs';
import { displayedStartingFare } from './starting-fare.mjs';

// This function is also serialized into the browser. Keep it self-contained.
export function displayedCabinFares(element) {
  const visible = element => {
    for (let node = element; node; node = node.parentElement) {
      const inline = String(node.getAttribute('style') || '').replace(/\/\*[\s\S]*?\*\//g, '');
      const display = String(node.style?.getPropertyValue('display') || '').replace(/\s*!important\s*$/i, '').trim().toLowerCase();
      const visibility = String(node.style?.getPropertyValue('visibility') || '').replace(/\s*!important\s*$/i, '').trim().toLowerCase();
      const computed = node.ownerDocument?.defaultView?.getComputedStyle?.(node);
      if (/(?:^|;)\s*display\s*:\s*none\s*(?:!important\s*)?(?:;|$)/i.test(inline) ||
          /(?:^|;)\s*visibility\s*:\s*(?:hidden|collapse)\s*(?:!important\s*)?(?:;|$)/i.test(inline) ||
          display === 'none' || ['hidden', 'collapse'].includes(visibility) ||
          node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true' ||
          computed?.display === 'none' || ['hidden', 'collapse'].includes(computed?.visibility)) return false;
    }
    return true;
  };
  const amount = text => {
    const match = text.match(/(?:₹|INR\s*)([\d,]+(?:\.\d{1,2})?)/i);
    const value = match ? Number(match[1].replaceAll(',', '')) : null;
    return Number.isFinite(value) && value > 0 ? value : null;
  };
  const cards = [...element.querySelectorAll('.economy-class-item, .business-class-item')];
  const labelled = cards.flatMap(card => {
    if (!visible(card)) return [];
    const label = card.querySelector('.fare-category-chip')?.textContent?.trim() || '';
    const cabin = /^economy$/i.test(label) ? 'Economy' : /\bbusiness\b/i.test(label) ? 'Business' : null;
    const price = card.querySelector('.selected-fare__fare-price');
    const priceText = price?.textContent?.trim() || '';
    const total = amount(priceText);
    if (!cabin || !total || !price || !visible(price)) return [];
    return [{ cabin, label, priceText, total, cabinSource: 'page_label' }];
  });
  if (cards.length || element.querySelector('.fare-category-chip')) return labelled;
  // Economy-only routes also use a compact starting-price row with no cabin
  // label. Return its visible price, but leave cabin unresolved until the exact
  // flight-search response proves that every offer has the same known cabin.
  const compact = [...element.querySelectorAll('.fare-accordion__head__flight-info-sec .selected-fare__fare-price')]
    .filter(visible);
  if (compact.length !== 1) return [];
  const price = compact[0];
  const row = price.closest('[role="row"][data-journey-key]');
  const start = row?.getAttribute('aria-label')?.match(/fare starts at\s*((?:₹|INR\s*)[\d,]+(?:\.\d{1,2})?)/i);
  const priceText = price.textContent?.trim() || '';
  const total = amount(priceText);
  if (!start || !total || amount(start[1]) !== total) return [];
  return [{ cabin: null, label: 'Starting fare', priceText, total, cabinSource: 'compact_starting_price' }];
}

export function resolveCabinCells(cells, journey) {
  return cells.map(cell => {
    if (cell.cabinSource !== 'compact_starting_price') return cell;
    const offers = journey?.offers || [];
    const cabins = new Set(offers.map(offer => offer.cabin));
    const cabin = cabins.size === 1 ? [...cabins][0] : null;
    if (!['Economy', 'Business'].includes(cabin)) return cell;
    const minimum = Math.min(...offers.map(offer => offer.total));
    if (Math.abs(minimum - cell.total) > 1) return cell;
    return { ...cell, cabin, cabinSource: 'response_single_cabin' };
  });
}

export function savedCabinFares(html, journey = null) {
  const cells = displayedCabinFares(parseHTML(html).document);
  return journey ? resolveCabinCells(cells, journey) : cells;
}

export function minimumCabinOffers(journey) {
  const cabins = new Map();
  for (const offer of journey.offers) {
    if (!['Economy', 'Business'].includes(offer.cabin)) continue;
    if (!cabins.has(offer.cabin) || offer.total < cabins.get(offer.cabin).total) cabins.set(offer.cabin, offer);
  }
  return cabins;
}

export const cabinKey = (journeyKey, cabin) => JSON.stringify([journeyKey, cabin]);

export function matchingCabin(fare, rowHtml, journey, { allowLegacyStartingFare = false } = {}) {
  if (!journey || journey.flights.join(',') !== (fare.flights || []).join(','))
    throw new Error('Cabin evidence does not identify the quoted flight');
  const cells = savedCabinFares(rowHtml, journey);
  const priceMatches = journey.offers.filter(offer => ['Economy', 'Business'].includes(offer.cabin) &&
    offer.productClass === fare.sourceOffer?.productClass &&
    offer.currency === fare.price?.currency &&
    ['base', 'taxesAndFees', 'total'].every(key => Math.abs(offer[key] - fare.price[key]) <= 1));
  const matches = priceMatches.filter(offer =>
    cells.filter(cell => cell.cabin === offer.cabin && Math.abs(cell.total - fare.price.total) <= 1).length === 1);
  const cabins = [...new Set(matches.map(offer => offer.cabin))];
  if (!cabins.length && allowLegacyStartingFare && !cells.length) {
    const { document } = parseHTML(rowHtml);
    const row = document.querySelector('[role="row"][data-journey-key]');
    const responseCabins = [...new Set(priceMatches.map(offer => offer.cabin))];
    // Older compact rows may omit cabin buttons. Their exact starting price
    // still identifies a cabin when the matching response explicitly names it.
    // Do not override any conflicting page cabin label or ambiguous offer.
    if (!document.querySelector('.fare-category-chip') && responseCabins.length === 1 &&
        row?.getAttribute('data-journey-key') === fare.journeyKey &&
        row.getAttribute('aria-label') === fare.rowLabel &&
        displayedStartingFare(fare.rowLabel) === fare.price.total) return responseCabins[0];
  }
  if (cabins.length !== 1) throw new Error('Page and response do not prove one matching cabin');
  return cabins[0];
}

export async function classifySavedFare(directory, fare, cache = new Map()) {
  const directoryKey = JSON.stringify(['directory', directory, fare.origin, fare.destination, fare.travelDate]);
  if (!cache.has(directoryKey)) cache.set(directoryKey, (async () => {
    const root = await fs.realpath(directory);
    const checkedResult = async folder => {
      const name = path.join(folder, 'result.json');
      const stat = await fs.lstat(name);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Invalid saved result file');
      const result = JSON.parse(await fs.readFile(name, 'utf8'));
      if (!['origin','destination','travelDate'].every(key => result.query?.[key] === fare[key]))
        throw new Error('Saved cabin result has a different query');
      return folder;
    };
    const direct = await fs.lstat(path.join(directory, 'result.json')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (direct) {
      if (!direct.isFile() || direct.isSymbolicLink()) throw new Error('Invalid saved result file');
      return checkedResult(directory);
    }
    const manifestPath = path.join(directory, 'manifest.json');
    const stat = await fs.lstat(manifestPath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Invalid saved manifest file');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    const matches = (manifest.searches || []).map((item, index) => ({ query: item.query, index }))
      .filter(({query}) => ['origin','destination','travelDate'].every(key => query?.[key] === fare[key]));
    if (matches.length !== 1 || !/^[A-Z]{3}$/.test(fare.origin) || !/^[A-Z]{3}$/.test(fare.destination) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(fare.travelDate)) throw new Error('Saved cabin query is missing or ambiguous');
    const folder = path.join(directory, `${String(matches[0].index + 1).padStart(2,'0')}-${fare.origin}-${fare.destination}-${fare.travelDate}`);
    const folderStat = await fs.lstat(folder);
    if (!folderStat.isDirectory() || folderStat.isSymbolicLink() ||
        !(await fs.realpath(folder)).startsWith(root + path.sep)) throw new Error('Invalid saved search directory');
    return checkedResult(folder);
  })());
  directory = await cache.get(directoryKey);
  const read = async (name, expectedHash) => {
    if (typeof name !== 'string' || path.basename(name) !== name || !/^[a-f0-9]{64}$/.test(expectedHash || ''))
      throw new Error('Cabin evidence needs a local filename and SHA-256');
    const file = path.join(directory, name);
    let promise = cache.get(file);
    if (!promise) {
      promise = (async () => {
        const root = await fs.realpath(directory);
        const stat = await fs.lstat(file);
        const real = await fs.realpath(file);
        if (!stat.isFile() || stat.isSymbolicLink() || !real.startsWith(root + path.sep))
          throw new Error('Cabin evidence is outside its search directory');
        return fs.readFile(real);
      })();
      cache.set(file, promise);
    }
    const bytes = await promise;
    const actualHash = crypto.createHash('sha256').update(bytes).digest('hex');
    if (actualHash !== expectedHash) throw new Error('Cabin evidence SHA-256 mismatch');
    return bytes.toString('utf8');
  };
  const responseText = await read(fare.sourceOffer?.responseFile, fare.sourceOffer?.responseSha256);
  const html = await read(fare.evidence?.rowHtml, fare.evidence?.rowSha256);
  if (!html.includes(fare.journeyKey)) throw new Error('Saved cabin row has a different journey');
  const parsedKey = JSON.stringify(['parsed', directory, fare.sourceOffer.responseSha256,
    fare.origin, fare.destination, fare.travelDate]);
  if (!cache.has(parsedKey)) cache.set(parsedKey, verifiedResponseFares(JSON.parse(responseText), fare));
  const journey = cache.get(parsedKey).get(fare.journeyKey);
  const cabin = matchingCabin(fare, html, journey, { allowLegacyStartingFare: true });
  while (cache.size > 96) cache.delete(cache.keys().next().value);
  return { cabin, fare: { ...fare, cabin, cabinVerification: {
    method: savedCabinFares(html).length ? 'matching_saved_page_and_response_v1' :
      'matching_saved_response_and_starting_row_v1', originalCabin: fare.cabin,
    responseSha256: fare.sourceOffer.responseSha256, rowSha256: fare.evidence.rowSha256
  } } };
}
