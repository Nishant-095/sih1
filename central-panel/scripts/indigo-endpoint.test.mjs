import test from 'node:test';
import assert from 'node:assert/strict';
import {isFlightSearchResponse} from '../../indigo-collector/src/fare-response.mjs';

test('restored IndiGo collector accepts the current flight API and retains strict host matching',()=>{
  assert.equal(isFlightSearchResponse('https://api-prod-skyplus.goindigo.in/flightsearch/v3/flight/search'),true);
  assert.equal(isFlightSearchResponse('https://api-prod-flight-skyplus6e.goindigo.in/v2/flight/search'),true);
  for(const url of [
    'http://api-prod-skyplus.goindigo.in/flightsearch/v3/flight/search',
    'https://api-prod-skyplus.goindigo.in.evil.example/flightsearch/v3/flight/search',
    'https://example.com/flightsearch/v3/flight/search',
    'https://api-prod-skyplus.goindigo.in/v2/flight/search',
    'https://api-prod-skyplus.goindigo.in/flightsearch/v3/flight/search/extra'
  ])assert.equal(isFlightSearchResponse(url),false,url);
});
