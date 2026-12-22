import test from 'node:test';
import assert from 'node:assert/strict';
import {attachRouteEvidence} from '../bridge/route-result.mjs';

test('only fresh matching browser proof preserves proxy success; private metadata is excluded', () => {
  const startedAt = Date.now() - 100;
  const proof = {route_id:'a', mode:'proxy', egress_verified:true,
    verified_exit_ip:'198.51.100.7', verified_at:new Date().toISOString(), password:'secret'};
  const result = attachRouteEvidence({status:'ok', evidenceVerified:true}, {routeId:'a',proof,startedAt});
  assert.equal(result.status,'ok');
  assert.equal(result.networkRoute.egress_verified,true);
  assert.equal(JSON.stringify(result).includes('secret'),false);
  for (const invalid of [null, {...proof, route_id:'other'}, {...proof,verified_exit_ip:'bad'},
    {...proof,verified_at:new Date(startedAt-1).toISOString()}, {...proof,egress_verified:false}]) {
    const failed = attachRouteEvidence({status:'ok', evidenceVerified:true}, {routeId:'a',proof:invalid,startedAt});
    assert.equal(failed.status,'blocked');
    assert.equal(failed.evidenceVerified,false);
    assert.equal(failed.cause.code,'PROXY_EGRESS_UNVERIFIED');
  }
});

test('unsubmitted queries and direct results retain their status', () => {
  const direct={status:'ok',evidenceVerified:true};
  assert.equal(attachRouteEvidence(direct,{}),direct);
  for(const status of ['queued','running','skipped','cancelled','interrupted'])
    assert.equal(attachRouteEvidence({status}, {routeId:'a',startedAt:Date.now()}).status,status);
});

test('unverified failed proxy tasks retain recognized diagnostic causes but remain blocked', () => {
  const startedAt=Date.now()-100;
  const cases=[
    {code:'PROXY_CONNECTION_FAILED',detail:'Proxy exit verification failed (ipify: HTTP 407; cloudflare: Chromium net::ERR_TUNNEL_CONNECTION_FAILED)'},
    {code:'PROXY_EGRESS_UNVERIFIED',detail:'Proxy exit check failed: cloudflare: TIMEOUT'},
    {code:'PROXY_EXIT_CHANGED',detail:'Observed exit did not match route'}
  ];
  for (const status of ['failed','blocked']) for (const cause of cases) {
    const result=attachRouteEvidence({status,evidenceVerified:true,cause},{routeId:'a',startedAt});
    assert.equal(result.status,'blocked');
    assert.equal(result.evidenceVerified,false);
    assert.deepEqual(result.cause,cause);
    assert.deepEqual(result.networkRoute,{route_id:'a',mode:'proxy',egress_verified:false});
  }
});

test('unverified success, empty, or unrecognized failures use generic fail-closed cause', () => {
  const startedAt=Date.now()-100;
  const generic={code:'PROXY_EGRESS_UNVERIFIED',
    detail:'The configured browser proxy exit was not verified for this collector turn; no direct fallback was used.'};
  for (const task of [
    {status:'ok',cause:{code:'PROXY_EXIT_CHANGED',detail:'do not preserve on success'}},
    {status:'empty',cause:{code:'PROXY_CONNECTION_FAILED',detail:'do not preserve on empty'}},
    {status:'failed'},
    {status:'failed',cause:{code:'SITE_NETWORK_FAILURE',detail:'unrelated'}}
  ]) {
    const result=attachRouteEvidence(task,{routeId:'a',startedAt});
    assert.equal(result.status,'blocked');
    assert.equal(result.evidenceVerified,false);
    assert.deepEqual(result.cause,generic);
    assert.equal(result.networkRoute.egress_verified,false);
  }
});

test('a later failed preflight cannot inherit another context exit proof', () => {
  const startedAt = Date.now() - 100;
  const proof = {route_id:'a',mode:'proxy',egress_verified:true,
    verified_exit_ip:'198.51.100.7',verified_at:new Date().toISOString()};
  for (const code of ['PROXY_CONNECTION_FAILED','PROXY_EGRESS_UNVERIFIED','PROXY_EXIT_CHANGED']) {
    const cause = {code,detail:'Current context failed its proxy check'};
    const failed = attachRouteEvidence({status:'failed',cause,evidenceVerified:true}, {routeId:'a',proof,startedAt});
    assert.equal(failed.status,'blocked');
    assert.equal(failed.evidenceVerified,false);
    assert.deepEqual(failed.cause,cause);
    assert.deepEqual(failed.networkRoute,{route_id:'a',mode:'proxy',egress_verified:false});
  }
});
