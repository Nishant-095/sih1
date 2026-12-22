import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanCause } from '../bridge/protocol.mjs';

test('public failures preserve a valid airline wait without exposing private metadata',()=>{
  const value=cleanCause({code:'RATE_LIMITED',detail:'Unavailable: https://user:password@example.test/',
    retryAfterSeconds:900,headers:{cookie:'private-cookie'},body:'private-response'});
  assert.deepEqual(value,{code:'RATE_LIMITED',detail:'Unavailable: https://[redacted]@example.test/',retryAfterSeconds:900});
  assert.doesNotMatch(JSON.stringify(value),/password|private-/);
});

test('invalid delays cannot change scheduling; ordinary failures keep their protocol shape',()=>{
  for(const retryAfterSeconds of [undefined,null,'900',-1,1.5,Infinity,NaN,2**31])
    assert.deepEqual(cleanCause({code:'ACCESS_DENIED',detail:'HTTP 403',retryAfterSeconds}),
      {code:'ACCESS_DENIED',detail:'HTTP 403'});
  assert.equal(cleanCause(null),null);
  assert.equal(cleanCause({detail:'x'.repeat(3000)}).detail.length,2000);
});
