import test from 'node:test';
import assert from 'node:assert/strict';
import { RETRY_DELAY_MS, safeParseRetryAfter, waitForRetry } from '../src/retry-policy.mjs';

test('parses Retry-After seconds and HTTP dates without shortening long valid waits', () => {
  assert.equal(safeParseRetryAfter('900', '2026-11-27T00:00:00.000Z'), 900);
  assert.equal(safeParseRetryAfter('Fri, 27 Nov 2026 00:15:00 GMT', '2026-11-27T00:00:00.000Z'), 900);
  assert.equal(safeParseRetryAfter('Friday, 27-Nov-26 00:15:00 GMT', '2026-11-27T00:00:00.000Z'), 900);
  assert.equal(safeParseRetryAfter('Fri Nov 27 00:15:00 2026', '2026-11-27T00:00:00.000Z'), 900);
  assert.equal(safeParseRetryAfter('Thu, 27 Nov 2026 00:15:00 GMT', '2026-11-27T00:00:00.000Z'), null);
  assert.equal(safeParseRetryAfter('2026-11-27T00:15:00Z', '2026-11-27T00:00:00.000Z'), null);
  assert.equal(safeParseRetryAfter('604800'), 604_800);
  assert.equal(safeParseRetryAfter('2147483647'), 2 ** 31 - 1);
  assert.equal(safeParseRetryAfter('2147483648'), null);
  assert.equal(safeParseRetryAfter('-1'), null);
  assert.equal(safeParseRetryAfter('not a date', '2026-11-27T00:00:00.000Z'), null);
  assert.equal(safeParseRetryAfter(undefined, '2026-11-27T00:00:00.000Z'), null);
  assert.equal(safeParseRetryAfter(null, '2026-11-27T00:00:00.000Z'), null);
});

test('default retry delay is five minutes and waits the requested duration exactly', async () => {
  assert.equal(RETRY_DELAY_MS, 300_000);
  let now = 0;
  const waits = [];
  await waitForRetry(RETRY_DELAY_MS, {
    pollMs: 70_000,
    now: () => now,
    sleep: async milliseconds => { waits.push(milliseconds); now += milliseconds; }
  });
  assert.equal(now, 300_000);
  assert.deepEqual(waits, [70_000, 70_000, 70_000, 70_000, 20_000]);
});

test('cancellation interrupts the retry wait at the next poll', async () => {
  let now = 0;
  let cancelled = false;
  await assert.rejects(waitForRetry(300_000, {
    pollMs: 250,
    now: () => now,
    isCancelled: () => cancelled,
    sleep: async milliseconds => { now += milliseconds; cancelled = true; }
  }), error => error.code === 'COLLECTION_CANCELLED');
  assert.equal(now, 250);
});

test('zero delay returns immediately and invalid delays are rejected', async () => {
  let slept = false;
  await waitForRetry(0, { sleep: async () => { slept = true; } });
  assert.equal(slept, false);
  await assert.rejects(waitForRetry(-1), RangeError);
});
