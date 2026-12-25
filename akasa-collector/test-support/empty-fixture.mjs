import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { deflateSync } from 'node:zlib';

export const query = { origin: 'BOM', destination: 'MAA', travelDate: '2026-12-24' };
export const formHtml = `<html><body><input id="oneway" name="booking-trip-type" type="radio" value="ONE_WAY" checked>
<input name="From" value="Mumbai (BOM)"><input name="To" value="Chennai (MAA)">
<input name="DepartureDate" value="Thu, 24 Dec 2026"></body></html>`;
export const resultsHtml = `<html><body><section id="sectionFlightSearchHeader"><p>One Way: Mumbai - Chennai</p><p>Thu, 24 Dec • 1 Guest(s)</p></section>
<div role="tablist"><button role="tab" class="bg-primary"><div>Thu, 24 Dec</div><div>--</div></button>
<button role="tab"><div>Fri, 25 Dec</div><div>₹11,364</div></button></div>
<main><h2>No flights available</h2><p>Please choose another date.</p></main></body></html>`;
export const request = { criteria: [{stations: {originStationCodes:['BOM'],destinationStationCodes:['MAA'],
  searchDestinationMacs:true,searchOriginMacs:true},dates:{beginDate:'2026-12-24T00:00:00'},filters:{compressionType:1}}],
  passengers: { types:[{type:'ADT',count:1}],residentCountry:'IN' }, codes:{currencyCode:'INR',promotionCode:''} };
export const response = { data: { currencyCode: null, currentSourceOrganization: null,
  faresAvailable: [], includeTaxesAndFees: false, promotionCode: null, results: [], validPromoEngineCode: false } };

function screenshot() {
  const crc = buffer => {
    let value = 0xffffffff;
    for (const byte of buffer) {
      value ^= byte;
      for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
    }
    return (value ^ 0xffffffff) >>> 0;
  };
  const chunk = (name, data) => {
    const type = Buffer.from(name), length = Buffer.alloc(4), checksum = Buffer.alloc(4);
    length.writeUInt32BE(data.length); checksum.writeUInt32BE(crc(Buffer.concat([type, data])));
    return Buffer.concat([length, type, data, checksum]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(32, 0); header.writeUInt32BE(32, 4); header[8] = 8; header[9] = 2;
  const pixels = Buffer.alloc(32 * 97);
  for (let y = 0; y < 32; y++) for (let x = 1; x <= 96; x++) pixels[y * 97 + x] = (x * 37 + y * 59 + x * y) % 256;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

export async function writeEmptyFixture(directory, changes = {}) {
  await fs.mkdir(directory, { recursive: true });
  const evidence = { requestMethod: 'POST', requestUrl: 'https://prod-bl.qp.akasaair.com/api/ibe/availability/search', responseStatus: 200 };
  const files = { resultPage: ['results.html', resultsHtml], resultScreenshot: ['results.png', screenshot()],
    formPage: ['form.html', formHtml], formScreenshot: ['form.png', screenshot()],
    airlineResponse: ['response.json', JSON.stringify(response)], submittedRequest: ['request.json', JSON.stringify(request)] };
  for (const [key, [name, value]] of Object.entries(files)) {
    const content = changes[key] ?? value;
    await fs.writeFile(path.join(directory, name), content);
    evidence[key] = name;
    evidence[`${key}Sha256`] = crypto.createHash('sha256').update(content).digest('hex');
  }
  const provenance={query,attemptStartedAt:'2026-11-24T12:29:00.000Z',formCapturedAt:'2026-11-24T12:29:30.000Z',
    submittedAt:'2026-11-24T12:29:40.000Z',requestStartedAt:'2026-11-24T12:29:40.050Z',responseReceivedAt:'2026-11-24T12:29:45.000Z',
    resultsCapturedAt:'2026-11-24T12:30:00.000Z',requestMethod:evidence.requestMethod,requestUrl:evidence.requestUrl,
    responseStatus:evidence.responseStatus,requestSha256:evidence.submittedRequestSha256,responseSha256:evidence.airlineResponseSha256,
    formSha256:evidence.formPageSha256,resultPageSha256:evidence.resultPageSha256,passengers:{adults:1,children:0,infants:0},...changes.provenance};
  const provenanceBody=JSON.stringify(provenance);
  await fs.writeFile(path.join(directory,'provenance.json'),provenanceBody);
  evidence.provenance='provenance.json';evidence.provenanceSha256=crypto.createHash('sha256').update(provenanceBody).digest('hex');
  const result = { status: 'empty', query, collectedAt: '2026-11-24T12:30:00.000Z', expectedJourneys: 0,
    pageRows: 0, nearbyRows: 0, fares: [], issues: [], emptyReason: 'NO_FLIGHTS_AVAILABLE',
    emptyEvidence: evidence, sourcePage: 'https://www.akasaair.com/flight-search', cause: null, network: [], ...changes.result };
  await fs.writeFile(path.join(directory, 'result.json'), JSON.stringify(result));
  return result;
}
