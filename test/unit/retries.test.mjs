import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catchErr, errBody, fakeFetch, json, makeClient, text } from './helpers.mjs';

const ACCOUNT = { success: true, account: { email: 'a@b.c', wallet: '5.000000' } };
const between = (v, lo, hi) => assert.ok(v >= lo && v <= hi, `${v} not in [${lo}, ${hi}]`);

test('5xx then success: one retry after 0.5 s + ≤250 ms jitter', async () => {
  const fetch = fakeFetch(text(502, '<html>Bad Gateway</html>'), json(200, ACCOUNT));
  const { client, clock } = makeClient(fetch);
  const acc = await client.account.get();
  assert.equal(acc.balance, '5.000000');
  assert.equal(fetch.calls.length, 2);
  assert.equal(clock.sleeps.length, 1);
  between(clock.sleeps[0], 500, 750);
});

test('INTERNAL_ERROR with retry_after then success: waits the server retry_after (≤ maxRetryWait)', async () => {
  const fetch = fakeFetch(
    json(500, errBody('INTERNAL_ERROR', { action: 'RETRY_LATER', retryable: true, retry_after: 30 }), { 'retry-after': '30' }),
    json(200, ACCOUNT),
  );
  const { client, clock } = makeClient(fetch);
  await client.account.get();
  assert.equal(fetch.calls.length, 2);
  between(clock.sleeps[0], 30000, 30250);
});

test('transport error then success; back-off doubles: 0.5 s then 1 s', async () => {
  const fetch = fakeFetch(new TypeError('fetch failed'), new TypeError('fetch failed'), json(200, ACCOUNT));
  const { client, clock } = makeClient(fetch);
  await client.account.get();
  assert.equal(fetch.calls.length, 3);
  between(clock.sleeps[0], 500, 750);
  between(clock.sleeps[1], 1000, 1250);
});

test('retries stop after maxRetries (default 2 → 3 attempts); maxRetries 0 → 1 attempt', async () => {
  const f1 = fakeFetch(text(503, 'down'), text(503, 'down'), text(503, 'down'));
  const { client: c1 } = makeClient(f1);
  const e1 = await catchErr(() => c1.account.get());
  assert.equal(e1.code, 'UNEXPECTED_RESPONSE');
  assert.equal(e1.status, 503);
  assert.equal(f1.calls.length, 3);

  const f2 = fakeFetch(text(503, 'down'));
  const { client: c2, clock } = makeClient(f2, undefined, { maxRetries: 0 });
  await catchErr(() => c2.account.get());
  assert.equal(f2.calls.length, 1);
  assert.deepEqual(clock.sleeps, []);
});

test('429 with Retry-After: 2 → waits 2 s (+ ≤250 ms) then succeeds', async () => {
  const fetch = fakeFetch(
    json(429, errBody('RATE_LIMIT_EXCEEDED', { action: 'RETRY_LATER', retryable: true, retry_after: 2, details: { limit: 60, remaining: 0, retry_after: 2, window_seconds: 60 } }), { 'retry-after': '2' }),
    json(200, ACCOUNT),
  );
  const { client, clock } = makeClient(fetch);
  await client.account.get();
  assert.equal(fetch.calls.length, 2);
  between(clock.sleeps[0], 2000, 2250);
});

test('429 with only a Retry-After header (non-JSON body) is retried after the header value', async () => {
  const fetch = fakeFetch(text(429, 'Too Many Requests', { 'retry-after': '3' }), json(200, ACCOUNT));
  const { client, clock } = makeClient(fetch);
  await client.account.get();
  between(clock.sleeps[0], 3000, 3250);
});

test('429 with retry_after 5400 (above maxRetryWait) → thrown at once, no wait', async () => {
  const fetch = fakeFetch(json(429, errBody('RATE_LIMIT_EXCEEDED', { action: 'RETRY_LATER', retryable: true, retry_after: 5400 }), { 'retry-after': '5400' }));
  const { client, clock } = makeClient(fetch);
  const err = await catchErr(() => client.account.get());
  assert.equal(err.code, 'RATE_LIMIT_EXCEEDED');
  assert.equal(err.retryAfter, 5400);
  assert.equal(fetch.calls.length, 1);
  assert.deepEqual(clock.sleeps, []);
});

test('maxRetryWait raised: a 45 s retry_after is slept through', async () => {
  const fetch = fakeFetch(json(429, errBody('RATE_LIMIT_EXCEEDED', { retryable: true, retry_after: 45 })), json(200, ACCOUNT));
  const { client, clock } = makeClient(fetch, undefined, { maxRetryWait: 60 });
  await client.account.get();
  between(clock.sleeps[0], 45000, 45250);
});

test('PLAYER_BUSY (429, retry_after 5) is retried; PLAYER_CHECK_UNAVAILABLE with 60 s is not', async () => {
  const fetch = fakeFetch(
    json(429, errBody('PLAYER_BUSY', { action: 'RETRY_SOON', retryable: true, retry_after: 5 })),
    json(200, { success: true, data: { player_id: '1', player_name: 'P' } }),
    json(503, errBody('PLAYER_CHECK_UNAVAILABLE', { action: 'RETRY_LATER', retryable: true, retry_after: 60 }), { 'retry-after': '60' }),
  );
  const { client, clock } = makeClient(fetch);
  const p = await client.players.check({ packId: 1, playerId: '1' });
  assert.equal(p.playerName, 'P');
  between(clock.sleeps[0], 5000, 5250);
  const err = await catchErr(() => client.players.check({ packId: 1, playerId: '1' }));
  assert.equal(err.code, 'PLAYER_CHECK_UNAVAILABLE');
  assert.equal(err.retryable, true);
  assert.equal(err.retryAfter, 60);
  assert.equal(fetch.calls.length, 3, 'the unavailable check was sent once (≤ maxRetries + 1)');
});

test('never retried: 400, a retryable error without retryAfter (OUT_OF_STOCK, PRODUCT_UNAVAILABLE)', async () => {
  const fetch = fakeFetch(
    json(400, errBody('INVALID_SUBCATEGORY')),
    json(400, errBody('OUT_OF_STOCK', { action: 'RETRY_LATER', retryable: true })),
    json(409, errBody('PRODUCT_UNAVAILABLE', { action: 'RETRY_LATER', retryable: true })),
  );
  const { client, clock } = makeClient(fetch);
  for (const code of ['INVALID_SUBCATEGORY', 'OUT_OF_STOCK', 'PRODUCT_UNAVAILABLE']) {
    const err = await catchErr(() => client.catalog.price(1));
    assert.equal(err.code, code);
  }
  assert.equal(fetch.calls.length, 3);
  assert.deepEqual(clock.sleeps, []);
});

test('per-attempt timeout → TIMEOUT, retried; all attempts time out → TIMEOUT thrown', async () => {
  const fetch = fakeFetch('hang', json(200, ACCOUNT), 'hang', 'hang', 'hang');
  const { client } = makeClient(fetch, undefined, { timeout: 0.03 });
  const acc = await client.account.get();
  assert.equal(acc.email, 'a@b.c');
  assert.equal(fetch.calls.length, 2);
  const err = await catchErr(() => client.account.get());
  assert.equal(err.code, 'TIMEOUT');
  assert.equal(err.action, 'RETRY_SOON');
  assert.equal(err.retryable, true);
  assert.equal(err.status, 0);
  assert.equal(fetch.calls.length, 5);
});
