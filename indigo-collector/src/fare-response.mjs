const SEARCH_ENDPOINTS = new Map([
  ['api-prod-flight-skyplus6e.goindigo.in', '/v2/flight/search'],
  ['api-prod-skyplus.goindigo.in', '/flightsearch/v3/flight/search']
]);

export function isFlightSearchResponse(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' &&
      SEARCH_ENDPOINTS.get(parsed.hostname) === parsed.pathname;
  } catch {
    return false;
  }
}

export function matchingFlightResponse(responses, query) {
  for (const response of [...responses].reverse()) {
    try {
      const fares = verifiedResponseFares(JSON.parse(response.body), query);
      if (fares.size) return { response, fares };
    } catch { /* Nearby or malformed background responses cannot replace this query. */ }
  }
  return null;
}

export function verifiedResponseFares(payload, query) {
  const trips = payload?.data?.trips;
  if (!Array.isArray(trips)) throw new Error('IndiGo flight-search response has no trips array');
  if (payload.data.currencyCode !== 'INR')
    throw new Error('IndiGo flight-search response did not confirm INR currency');
  const matchingTrip = trips.find(trip => trip.origin === query.origin &&
    trip.destination === query.destination);
  if (!matchingTrip || !Array.isArray(matchingTrip.journeysAvailable))
    throw new Error('IndiGo flight-search response does not match the requested route');

  const byJourneyKey = new Map();
  for (const journey of matchingTrip.journeysAvailable) {
    const designator = journey?.designator;
    if (!journey?.journeyKey || designator?.origin !== query.origin ||
        designator?.destination !== query.destination ||
        designator?.departure?.slice(0, 10) !== query.travelDate ||
        !Array.isArray(journey.segments) || !journey.segments.length) continue;
    const flights = journey.segments.map(segment => segment.identifier)
      .filter(id => id?.carrierCode === '6E' && /^\d{2,4}$/.test(String(id.identifier)))
      .map(id => `${id.carrierCode} ${id.identifier}`);
    if (flights.length !== journey.segments.length) continue;
    const offers = (Array.isArray(journey.passengerFares) ? journey.passengerFares : [])
      .filter(fare => fare?.isActive !== false &&
        Number.isFinite(fare.totalFareAmount) && fare.totalFareAmount > 0 &&
        Number.isFinite(fare.totalPublishFare) && fare.totalPublishFare > 0 &&
        Number.isFinite(fare.totalTax) && fare.totalTax >= 0 &&
        Math.abs(fare.totalPublishFare + fare.totalTax - fare.totalFareAmount) <= 1)
      .map(fare => ({ productClass: fare.productClass || null,
        cabin: /^(economy|business)$/i.test(String(fare.FareClass || '').trim()) ?
          (String(fare.FareClass).trim().toLowerCase() === 'economy' ? 'Economy' : 'Business') : null,
        base: fare.totalPublishFare, taxesAndFees: fare.totalTax,
        total: fare.totalFareAmount, currency: payload.data.currencyCode }));
    if (offers.length) byJourneyKey.set(journey.journeyKey, { flights, offers });
  }
  return byJourneyKey;
}
