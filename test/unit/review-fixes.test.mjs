// Money review A (2026-12-02), contract §10.17 (sticky uncertainty inside buy) and §10.18 (hardening).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BASE, catchErr, errBody, fakeFetch, json, makeClient, orderRaw, text } from './helpers.mjs';

const MY_ID = '01912345-6789-7abc-8def-0123456789ab';
const WEBHOOK_SECRET = 'whsec_Zq81LmNoPq4455rs';
const priceIncreased = () =>
  json(400, errBody('PRICE_INCREASED', { details: { current_unit_price: '1.100000', expected_unit_price: '1.000000' } }));
const outOfStock = () => json(400, errBody('OUT_OF_STOCK', { action: 'RETRY_LATER', retryable: true }));
const orderFound = (req) => json(200, { success: true, data: orderRaw({ order_id: req.path.slice('/orders/'.length), status: 'pending' }) });
const notFound = () => json(404, errBody('ORDER_NOT_FOUND', { action: 'CHECK_ORDER' }));
const posts = (fetch) => fetch.calls.filter((c) => c.method === 'POST');

// ---------------------------------------------------------------- §10.17 sticky uncertainty

test('buy (a): timeout, then PRICE_INCREASED, order exists → the order with alreadyExisted', async () => {
  // fails if a committed first attempt is reported as "no order" after the retry is refused
  const fetch = fakeFetch('hang', priceIncreased(), orderFound);
  const { client } = makeClient(fetch, undefined, { timeout: 0.03 });
  const order = await client.orders.buy({ orderId: MY_ID, packId: 9, expectedPrice: '1.000000', fields: { player_id: '1' } });
  assert.equal(order.id, MY_ID);
  assert.equal(order.alreadyExisted, true);
  assert.equal(fetch.calls.length, 3);
  assert.equal(fetch.calls[2].method, 'GET');
  assert.equal(fetch.calls[2].url, `${BASE}/orders/${MY_ID}`);
  const [p1, p2] = posts(fetch);
  assert.equal(p1.body, p2.body, 'byte-identical body');
  assert.equal(JSON.parse(p1.body).order_id, MY_ID);
});

test('buy (b): timeout, then PRICE_INCREASED, ORDER_NOT_FOUND → PRICE_INCREASED with orderMayExist true and orderId', async () => {
  // fails if the later refusal keeps orderMayExist=false (a caller would buy again with a new id)
  const fetch = fakeFetch('hang', priceIncreased(), notFound());
  const { client } = makeClient(fetch, undefined, { timeout: 0.03 });
  const err = await catchErr(() => client.orders.buy({ packId: 9, expectedPrice: '1.000000', fields: { player_id: '1' } }));
  const sentId = JSON.parse(posts(fetch)[0].body).order_id;
  assert.equal(err.code, 'PRICE_INCREASED');
  assert.equal(err.isPriceIncreased(), true);
  assert.equal(err.orderMayExist, true);
  assert.equal(err.orderId, sentId);
  assert.equal(err.status, 400);
  assert.equal(fetch.calls.length, 3);
  assert.equal(fetch.calls[2].url, `${BASE}/orders/${sentId}`);
  const [p1, p2] = posts(fetch);
  assert.equal(p1.body, p2.body, 'byte-identical body');
});

test('buy (c): 503, then OUT_OF_STOCK, the read fails on transport → OUT_OF_STOCK with orderMayExist true', async () => {
  const boom = () => new TypeError('fetch failed');
  const fetch = fakeFetch(text(503, 'Service Unavailable'), outOfStock(), boom(), boom(), boom());
  const { client } = makeClient(fetch);
  const err = await catchErr(() => client.orders.buy({ orderId: MY_ID, packId: 9, expectedPrice: '1.000000' }));
  assert.equal(err.code, 'OUT_OF_STOCK');
  assert.equal(err.orderMayExist, true);
  assert.equal(err.orderId, MY_ID);
  assert.equal(posts(fetch).length, 2);
  assert.equal(posts(fetch)[0].body, posts(fetch)[1].body, 'byte-identical body');
  assert.ok(fetch.calls.slice(2).every((c) => c.method === 'GET' && c.path === `/orders/${MY_ID}`));
});

test('buy (d): a first-attempt PRICE_INCREASED with no earlier uncertainty is unchanged (no read)', async () => {
  const fetch = fakeFetch(priceIncreased());
  const { client, clock } = makeClient(fetch);
  const err = await catchErr(() => client.orders.buy({ orderId: MY_ID, packId: 9, expectedPrice: '1.000000' }));
  assert.equal(err.code, 'PRICE_INCREASED');
  assert.equal(err.orderMayExist, false);
  assert.equal(err.orderId, MY_ID);
  assert.equal(err.currentPrice, '1.100000');
  assert.equal(fetch.calls.length, 1);
  assert.deepEqual(clock.sleeps, []);
});

test('buy: uncertain outcomes only, retries exhausted → the last uncertain error (orderMayExist true), no read', async () => {
  const fetch = fakeFetch(text(503, 'down'), text(503, 'down'), text(503, 'down'));
  const { client } = makeClient(fetch);
  const err = await catchErr(() => client.orders.buy({ orderId: MY_ID, packId: 9, expectedPrice: '1.000000' }));
  assert.equal(err.code, 'UNEXPECTED_RESPONSE');
  assert.equal(err.status, 503);
  assert.equal(err.orderMayExist, true);
  assert.equal(err.orderId, MY_ID);
  assert.equal(fetch.calls.length, 3);
  assert.equal(new Set(fetch.calls.map((c) => c.body)).size, 1);
});

test('buy (e): connection error, then a 429 above maxRetryWait → read; found → the order', async () => {
  const fetch = fakeFetch(
    new TypeError('fetch failed'),
    json(429, errBody('RATE_LIMIT_EXCEEDED', { retryable: true, retry_after: 600 })),
    orderFound,
  );
  const { client } = makeClient(fetch);
  const order = await client.orders.buy({ orderId: MY_ID, packId: 9, expectedPrice: '1.000000' });
  assert.equal(order.alreadyExisted, true);
  assert.equal(posts(fetch).length, 2);
  assert.equal(posts(fetch)[0].body, posts(fetch)[1].body);
});

// ---------------------------------------------------------------- §10.18 hardening

test('the configured webhook secret is redacted from response text like the key', async () => {
  const fetch = fakeFetch(
    text(502, `<html>upstream leaked ${WEBHOOK_SECRET}</html>`),
    json(400, errBody('INVALID_PARAMETER_FORMAT', { message: `bad header ${WEBHOOK_SECRET}` })),
  );
  const { client } = makeClient(fetch, undefined, { maxRetries: 0, webhookSecret: WEBHOOK_SECRET });
  const e1 = await catchErr(() => client.account.get());
  assert.equal(e1.code, 'UNEXPECTED_RESPONSE');
  const e2 = await catchErr(() => client.account.get());
  for (const e of [e1, e2]) {
    const all = `${e.message} ${JSON.stringify(e.details)} ${JSON.stringify(e.raw)}`;
    assert.equal(all.includes(WEBHOOK_SECRET), false, all);
  }
});

test('account without wallet → UNEXPECTED_RESPONSE, never a made-up zero', async () => {
  const fetch = fakeFetch(json(200, { success: true, account: { email: 'a@b.c' } }), json(200, { success: true, account: { email: 'a@b.c', wallet: 'abc' } }));
  const { client } = makeClient(fetch);
  for (let i = 0; i < 2; i += 1) {
    const err = await catchErr(() => client.account.get());
    assert.equal(err.code, 'UNEXPECTED_RESPONSE');
  }
  assert.equal(fetch.calls.length, 2);
});

test('wait: a 429 whose Retry-After reaches past the deadline ends with WAIT_TIMEOUT, no extra read', async () => {
  const limited = () => json(429, errBody('RATE_LIMIT_EXCEEDED', { retryable: true, retry_after: 30 }));
  const fetch = fakeFetch(json(200, { success: true, data: orderRaw({ order_id: MY_ID }) }), limited());
  const { client, clock } = makeClient(fetch);
  const start = clock.now;
  const err = await catchErr(() => client.orders.wait(MY_ID, { timeout: 25, firstPollDelay: 2, pollInterval: 20 }));
  assert.equal(err.code, 'WAIT_TIMEOUT');
  assert.equal(err.order.status, 'pending');
  assert.equal(fetch.calls.length, 2, 'no read at the deadline');
  assert.ok(clock.now - start <= 22000, `waited ${clock.now - start} ms`);
});

test('waitMany: a 429 whose Retry-After reaches past the deadline ends the wait, no extra read', async () => {
  const fetch = fakeFetch(json(429, errBody('RATE_LIMIT_EXCEEDED', { retryable: true, retry_after: 30 })));
  const { client } = makeClient(fetch);
  const res = await client.orders.waitMany([MY_ID], { timeout: 10, firstPollDelay: 2 });
  assert.deepEqual(res.unchecked, [MY_ID]);
  assert.equal(fetch.calls.length, 1);
});

test('UNEXPECTED_RESPONSE below 500 is never retried, even with a Retry-After header', async () => {
  const fetch = fakeFetch(text(403, '<html>Forbidden</html>', { 'retry-after': '2' }));
  const { client, clock } = makeClient(fetch);
  const err = await catchErr(() => client.account.get());
  assert.equal(err.code, 'UNEXPECTED_RESPONSE');
  assert.equal(err.status, 403);
  assert.equal(fetch.calls.length, 1);
  assert.deepEqual(clock.sleeps, []);
});

test('§10.18 exception: a non-JSON 429 with Retry-After ≤ maxRetryWait is waited and retried; above it, not', async () => {
  const fetch = fakeFetch(
    text(429, 'Too Many Requests', { 'retry-after': '2' }),
    json(200, { success: true, account: { email: 'a@b.c', wallet: '1.000000' } }),
    text(429, 'Too Many Requests', { 'retry-after': '120' }),
    text(429, 'Too Many Requests'),
  );
  const { client, clock } = makeClient(fetch);
  const acc = await client.account.get();
  assert.equal(acc.balance, '1.000000');
  assert.equal(clock.sleeps.length, 1);
  assert.ok(clock.sleeps[0] >= 2000 && clock.sleeps[0] <= 2250, String(clock.sleeps[0]));
  for (const ra of [120, null]) {
    const err = await catchErr(() => client.account.get());
    assert.equal(err.code, 'UNEXPECTED_RESPONSE');
    assert.equal(err.status, 429);
    assert.equal(err.retryAfter, ra);
  }
  assert.equal(fetch.calls.length, 4);
  assert.equal(clock.sleeps.length, 1);
});

test('§10.18 exception inside buy: non-JSON 429 with Retry-After 2 then created → the order, same body', async () => {
  const fetch = fakeFetch(
    text(429, 'Too Many Requests', { 'retry-after': '2' }),
    (req) => json(201, { success: true, data: { success: true, data: orderRaw({ order_id: JSON.parse(req.body).order_id }) } }),
  );
  const { client } = makeClient(fetch);
  const order = await client.orders.buy({ orderId: MY_ID, packId: 9, expectedPrice: '1.000000' });
  assert.equal(order.id, MY_ID);
  assert.equal(order.alreadyExisted, false);
  assert.equal(fetch.calls[0].body, fetch.calls[1].body);
});

test('any 3xx is UNEXPECTED_RESPONSE and not retried, whatever its JSON body', async () => {
  const fetch = fakeFetch(
    json(302, errBody('RATE_LIMIT_EXCEEDED', { retryable: true, retry_after: 1 }), { location: 'https://elsewhere.test/' }),
    json(301, { success: true, account: { email: 'a@b.c', wallet: '1.000000' } }),
  );
  const { client, clock } = makeClient(fetch);
  for (const status of [302, 301]) {
    const err = await catchErr(() => client.account.get());
    assert.equal(err.code, 'UNEXPECTED_RESPONSE');
    assert.equal(err.status, status);
  }
  assert.equal(fetch.calls.length, 2);
  assert.deepEqual(clock.sleeps, []);
});

test('expected price and order id are full-string matches (no trailing newline)', async () => {
  const fetch = fakeFetch();
  const { client } = makeClient(fetch);
  const e1 = await catchErr(() => client.orders.buy({ packId: 1, expectedPrice: '1.000000\n' }));
  assert.equal(e1.code, 'MISSING_EXPECTED_PRICE');
  const e2 = await catchErr(() => client.orders.buy({ packId: 1, expectedPrice: '1.000000', orderId: `${MY_ID}\n` }));
  assert.equal(e2.code, 'INVALID_UUID_FORMAT');
  assert.equal(fetch.calls.length, 0);
});
