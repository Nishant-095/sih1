import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {observeBookingNetwork} from '../src/network-diagnostics.mjs';
import {classify} from '../src/collect.mjs';

test('denied booking bootstrap takes precedence over a missing markets request',()=>{
 const error=Object.assign(new Error('No response arrived from /api/nsk/v2/resources/markets'),{code:'MARKETS_UNAVAILABLE'});
 const script={host:'www.akasaair.com',path:'/_next/static/chunks/pages/_app-4b3d9fdb9e506e36.js',status:403};
 assert.deepEqual(classify(error,[script]),{code:'ACCESS_DENIED',
  detail:`Akasa returned HTTP 403 from ${script.path}`});
 assert.equal(classify(error,[{...script,path:'/_next/static/css/9bcc9701ed87a878.css'}]).code,'ACCESS_DENIED');
 assert.equal(classify(error,[{...script,status:429}]).code,'RATE_LIMITED');
 for(const unrelated of [{...script,path:'/_next/static/media/font.woff2'},
  {...script,path:'/logo.svg'},{...script,host:'analytics.example.com'},
  {...script,status:404},{...script,status:503}])
  assert.equal(classify(error,[unrelated]).code,'MARKETS_UNAVAILABLE');
});

test('a CORS-hidden search denial is joined by request ID without retaining secrets',async()=>{
 const session=new EventEmitter();session.send=async()=>{};session.detach=async()=>{};
 const network=[];const capture=await observeBookingNetwork({newCDPSession:async()=>session},{},network);
 session.emit('Network.requestWillBeSent',{requestId:'search',request:{
  url:'https://prod-bl.qp.akasaair.com/api/ibe/availability/search?token=secret-query',method:'POST',postData:'secret-body'}});
 session.emit('Network.loadingFailed',{requestId:'search',errorText:'net::ERR_FAILED',corsErrorStatus:{corsError:'MissingAllowOriginHeader'}});
 session.emit('Network.responseReceivedExtraInfo',{requestId:'search',statusCode:401,headers:{Authorization:'secret-auth'}});
 assert.equal(network.length,1);assert.equal(network[0].status,401);
 assert.equal((await capture.failure).status,401);
 assert.equal(classify(Object.assign(new Error('No response'),{code:'SITE_NETWORK_FAILURE'}),network).code,'SESSION_EXPIRED');
 assert.doesNotMatch(JSON.stringify(network),/secret-|Authorization|requestId/);
 await capture.close();
});

test('a received HTTP 405 is a request rejection rather than a retryable missing response',async()=>{
 const session=new EventEmitter();session.send=async()=>{};session.detach=async()=>{};
 const network=[];const capture=await observeBookingNetwork({newCDPSession:async()=>session},{},network);
 session.emit('Network.requestWillBeSent',{requestId:'search',request:{
  url:'https://prod-bl.qp.akasaair.com/api/ibe/availability/search',method:'POST'}});
 session.emit('Network.responseReceivedExtraInfo',{requestId:'search',statusCode:405});
 assert.equal((await capture.failure).status,405);
 assert.deepEqual(classify(Object.assign(new Error('No response'),{code:'SITE_NETWORK_FAILURE'}),network),{
  code:'SEARCH_REQUEST_REJECTED',detail:'Akasa returned HTTP 405 from /api/ibe/availability/search'});
 await capture.close();
});
