// Full review (2026-12-04), rulings C1, C2, C3 (contract §10.20 and the redaction rule).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KEY, KEY_SECRET, catchErr, errBody, fakeFetch, json, makeClient, orderRaw } from './helpers.mjs';

const ids120 = Array.from({ length: 120 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
const batchReply = (req) => {
  const asked = JSON.parse(req.body).order_ids;
  return json(200, { success: true, data: { orders: asked.map((id) => orderRaw({ order_id: id })), not_found: [] } });
};
const limited = (after) => json(429, errBody('RATE_LIMIT_EXCEEDED', { action: 'RETRY_LATER', retryable: true, retry_after: after }), { 'retry-after': String(after) });

test('C1 getMany: a 429 on the 3rd chunk (retry_after 60 > maxRetryWait) sleeps 60 s and resends that chunk', async () => {
  // fails if getMany throws RATE_LIMIT_EXCEEDED after the first chunk and drops the 100 orders already read
  const fetch = fakeFetch(batchReply, batchReply, limited(60), batchReply);
  const { client, clock } = makeClient(fetch);
  const res = await client.orders.getMany(ids120);
  assert.equal(res.orders.length, 120);
  assert.deepEqual(res.orders.map((o) => o.id), ids120);
  assert.deepEqual(res.notFound, []);
  assert.deepEqual(clock.sleeps, [60000]);
  assert.equal(fetch.calls.length, 4);
  assert.equal(fetch.calls[3].body, fetch.calls[2].body);
  assert.deepEqual(JSON.parse(fetch.calls[3].body).order_ids, ids120.slice(100));
});

test('C1 getMany: a 429 between chunks is absorbed even with maxRetries 0 and a very long retry_after', async () => {
  const fetch = fakeFetch(batchReply, limited(5400), batchReply, batchReply);
  const { client, clock } = makeClient(fetch, undefined, { maxRetries: 0 });
  const res = await client.orders.getMany(ids120);
  assert.equal(res.orders.length, 120);
  assert.deepEqual(clock.sleeps, [5400000]);
});

test('C1 getMany: the FIRST chunk keeps the normal rule: a 429 above maxRetryWait throws at once, no sleep', async () => {
  // fails if the absorb loop also covers the first chunk
  const fetch = fakeFetch(limited(60));
  const { client, clock } = makeClient(fetch);
  const err = await catchErr(() => client.orders.getMany(ids120));
  assert.equal(err.code, 'RATE_LIMIT_EXCEEDED');
  assert.equal(err.status, 429);
  assert.equal(err.retryAfter, 60);
  assert.deepEqual(clock.sleeps, []);
  assert.equal(fetch.calls.length, 1);
});

test('C1 getMany: one chunk only (≤ 50 ids): a 429 above maxRetryWait still throws at once', async () => {
  const fetch = fakeFetch(limited(60));
  const { client, clock } = makeClient(fetch);
  const err = await catchErr(() => client.orders.getMany(ids120.slice(0, 50)));
  assert.equal(err.code, 'RATE_LIMIT_EXCEEDED');
  assert.deepEqual(clock.sleeps, []);
});

const prepaidRow = () => orderRaw({ order_id: '', status: 'completed', subcategory_name: 'Prepaid code' });

test('C2 list: a row with an empty order_id is left out; page and total stay the server\'s', async () => {
  // fails if a prepaid-code purchase comes back as an Order with id ''
  const real = orderRaw({ order_id: ids120[0], status: 'completed' });
  const fetch = fakeFetch(
    json(200, { success: true, data: { orders: [prepaidRow(), real], pagination: { page: 1, limit: 2, total: 2, totalPages: 1 } } }),
  );
  const { client } = makeClient(fetch);
  const page = await client.orders.list({ limit: 2 });
  assert.deepEqual(page.orders.map((o) => o.id), [ids120[0]]);
  assert.deepEqual([page.page, page.limit, page.total, page.totalPages], [1, 2, 2, 1]);
});

test('C2 listAll: rows without an order id are skipped, and a page made only of them does not end the walk', async () => {
  // fails if listAll yields id '' or stops at a page whose rows were all left out
  const pg = (n, rows) => json(200, { success: true, data: { orders: rows, pagination: { page: n, limit: 1, total: 3, totalPages: 3 } } });
  const fetch = fakeFetch(
    pg(1, [prepaidRow()]),
    pg(2, [orderRaw({ order_id: ids120[1] })]),
    pg(3, [prepaidRow()]),
  );
  const { client } = makeClient(fetch);
  const seen = [];
  for await (const o of client.orders.listAll({ limit: 1 })) seen.push(o.id);
  assert.deepEqual(seen, [ids120[1]]);
  assert.equal(fetch.calls.length, 3);
});

test('C3 transport error: details.cause is redacted like the message (key, key secret, webhook secret)', async () => {
  // fails if a fetch adapter's error code carrying a secret reaches err.details.cause unmasked
  const WH = 'whsec_cause_9876';
  const boom = new Error(`socket closed for ${KEY}`);
  boom.code = `ECONNRESET:${KEY}:${KEY_SECRET}:${WH}`;
  const fetch = fakeFetch(boom);
  const { client } = makeClient(fetch, undefined, { maxRetries: 0, webhookSecret: WH });
  const err = await catchErr(() => client.account.get());
  assert.equal(err.code, 'CONNECTION_ERROR');
  const cause = String(err.details.cause);
  assert.ok(cause.startsWith('ECONNRESET:'), cause);
  assert.ok(!cause.includes(KEY_SECRET), `key secret in cause: ${cause}`);
  assert.ok(!cause.includes(WH), `webhook secret in cause: ${cause}`);
  assert.ok(!err.message.includes(KEY_SECRET));
  assert.ok(!JSON.stringify(err.details).includes(KEY_SECRET));
});
