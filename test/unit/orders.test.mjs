import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BASE, catchErr, errBody, fakeFetch, json, makeClient, orderRaw, text } from './helpers.mjs';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MY_ID = '01912345-6789-7abc-8def-0123456789ab';
const created = (o) => json(201, { success: true, data: { success: true, data: o } });
const duplicate = () => json(409, errBody('DUPLICATE_ORDER', { action: 'CHECK_ORDER', message: 'Order with this order_id already exists' }));

test('buy: envelope quirk data.data; exact body; expectedPrice sent unchanged; fields stringified; UUID v4 made', async () => {
  const fetch = fakeFetch((req) => created(orderRaw({ order_id: JSON.parse(req.body).order_id })));
  const { client } = makeClient(fetch);
  const order = await client.orders.buy({ packId: 999, quantity: 2, expectedPrice: '0.950000', fields: { player_id: 123456789, server: 'Asia', skip: undefined } });
  const sent = JSON.parse(fetch.calls[0].body);
  assert.equal(fetch.calls[0].path, '/orders/create');
  assert.equal(fetch.calls[0].method, 'POST');
  assert.match(sent.order_id, UUID_V4);
  assert.deepEqual(sent, {
    order_id: sent.order_id,
    sub_category_id: 999,
    quantity: 2,
    requirements: { player_id: '123456789', server: 'Asia' },
    expected_unit_price: '0.950000',
  });
  assert.equal(order.id, sent.order_id);
  assert.equal(order.status, 'pending');
  assert.equal(order.isFinished, false);
  assert.equal(order.charged, '0.950000');
  assert.equal(order.alreadyExisted, false);
  assert.equal(order.packName, 'FF 100 Diamonds');
});

test('buy: caller orderId used; gift card with fields {} and default quantity 1', async () => {
  const fetch = fakeFetch(created(orderRaw({ order_id: MY_ID, player_id: '', player_name: null })));
  const { client } = makeClient(fetch);
  const order = await client.orders.buy({ orderId: MY_ID, packId: 5, expectedPrice: '9.500000', fields: {} });
  const sent = JSON.parse(fetch.calls[0].body);
  assert.equal(sent.order_id, MY_ID);
  assert.equal(sent.quantity, 1);
  assert.deepEqual(sent.requirements, {});
  assert.equal(order.playerId, null);
  assert.equal(order.playerName, null);
});

test('buy: local refusals make zero HTTP calls', async () => {
  const fetch = fakeFetch();
  const { client } = makeClient(fetch);
  const cases = [
    [{ packId: 1 }, 'MISSING_EXPECTED_PRICE'],
    [{ packId: 1, expectedPrice: null }, 'MISSING_EXPECTED_PRICE'],
    [{ packId: 1, expectedPrice: 0.95 }, 'MISSING_EXPECTED_PRICE'],
    [{ packId: 1, expectedPrice: 'abc' }, 'MISSING_EXPECTED_PRICE'],
    [{ packId: 1, expectedPrice: '' }, 'MISSING_EXPECTED_PRICE'],
    [{ packId: 1, expectedPrice: '-1.000000' }, 'MISSING_EXPECTED_PRICE'],
    [{ packId: 1, expectedPrice: '1.000000', quantity: 0 }, 'INVALID_QUANTITY'],
    [{ packId: 1, expectedPrice: '1.000000', quantity: 1.5 }, 'INVALID_QUANTITY'],
    [{ packId: 1, expectedPrice: '1.000000', quantity: '2' }, 'INVALID_QUANTITY'],
    [{ packId: 1, expectedPrice: '1.000000', orderId: 'order-1' }, 'INVALID_UUID_FORMAT'],
    [{ packId: 1, expectedPrice: '1.000000', orderId: 42 }, 'INVALID_UUID_FORMAT'],
    [{ packId: 1, expectedPrice: '1.000000', fields: { tags: ['a'] } }, 'INVALID_PARAMETER_FORMAT'],
  ];
  for (const [params, code] of cases) {
    const err = await catchErr(() => client.orders.buy(params));
    assert.equal(err.code, code, JSON.stringify(params));
    assert.equal(err.action, 'FIX_INPUT');
    assert.equal(err.retryable, false);
    assert.equal(err.status, 0);
  }
  const noArgs = await catchErr(() => client.orders.buy());
  assert.equal(noArgs.code, 'MISSING_EXPECTED_PRICE');
  assert.equal(fetch.calls.length, 0);
});

test('buy: timeout on the first create, then DUPLICATE_ORDER → orders.get → existing order with alreadyExisted', async () => {
  const fetch = fakeFetch('hang', duplicate(), (req) => json(200, { success: true, data: orderRaw({ order_id: req.path.slice('/orders/'.length), status: 'pending' }) }));
  const { client, clock } = makeClient(fetch, undefined, { timeout: 0.03 });
  const order = await client.orders.buy({ packId: 999, expectedPrice: '0.950000', fields: { player_id: '1' } });
  assert.equal(fetch.calls.length, 3);
  const [first, second, read] = fetch.calls;
  assert.equal(first.path, '/orders/create');
  assert.equal(second.path, '/orders/create');
  assert.equal(second.body, first.body, 'byte-identical body on every attempt');
  const id = JSON.parse(first.body).order_id;
  assert.equal(JSON.parse(second.body).order_id, id);
  assert.equal(read.method, 'GET');
  assert.equal(read.url, `${BASE}/orders/${id}`);
  assert.equal(order.id, id);
  assert.equal(order.alreadyExisted, true);
  assert.equal(clock.sleeps.length, 1);
});

test('buy: 500, transport error, then success — same order_id and identical body on all three attempts', async () => {
  const fetch = fakeFetch(
    json(500, errBody('INTERNAL_ERROR', { action: 'RETRY_LATER', retryable: true, retry_after: 1 })),
    new TypeError('fetch failed'),
    (req) => created(orderRaw({ order_id: JSON.parse(req.body).order_id })),
  );
  const { client } = makeClient(fetch);
  const order = await client.orders.buy({ packId: 999, expectedPrice: '0.950000', fields: { player_id: '1' } });
  assert.equal(fetch.calls.length, 3);
  assert.equal(new Set(fetch.calls.map((c) => c.body)).size, 1);
  assert.equal(order.id, JSON.parse(fetch.calls[0].body).order_id);
  assert.equal(order.alreadyExisted, false);
});

test('buy: DUPLICATE_ORDER on the first attempt (re-used id) → the existing order, alreadyExisted true', async () => {
  const fetch = fakeFetch(duplicate(), json(200, { success: true, data: orderRaw({ order_id: MY_ID, status: 'completed' }) }));
  const { client } = makeClient(fetch);
  const order = await client.orders.buy({ orderId: MY_ID, packId: 1, expectedPrice: '1.000000' });
  assert.equal(order.id, MY_ID);
  assert.equal(order.status, 'completed');
  assert.equal(order.alreadyExisted, true);
  assert.equal(fetch.calls.length, 2);
});

test('buy: DUPLICATE_ORDER and the read fails → the read error, with orderId', async () => {
  const fetch = fakeFetch(duplicate(), json(404, errBody('ORDER_NOT_FOUND')));
  const { client } = makeClient(fetch);
  const err = await catchErr(() => client.orders.buy({ orderId: MY_ID, packId: 1, expectedPrice: '1.000000' }));
  assert.equal(err.code, 'ORDER_NOT_FOUND');
  assert.equal(err.status, 404);
  assert.equal(err.orderId, MY_ID);
});

test('buy: no retry on a 400; the error carries the SDK-made orderId', async () => {
  const fetch = fakeFetch(json(400, errBody('INSUFFICIENT_BALANCE', { action: 'TOP_UP' })));
  const { client, clock } = makeClient(fetch);
  const err = await catchErr(() => client.orders.buy({ packId: 1, expectedPrice: '1.000000', fields: { player_id: '1' } }));
  assert.equal(err.code, 'INSUFFICIENT_BALANCE');
  assert.equal(err.isInsufficientBalance(), true);
  assert.equal(err.orderId, JSON.parse(fetch.calls[0].body).order_id);
  assert.equal(fetch.calls.length, 1);
  assert.deepEqual(clock.sleeps, []);
});

test('buy: a 2xx without the order → UNEXPECTED_RESPONSE with orderId (order may exist)', async () => {
  const fetch = fakeFetch(json(201, { success: true, data: { success: true } }));
  const { client } = makeClient(fetch);
  const err = await catchErr(() => client.orders.buy({ orderId: MY_ID, packId: 1, expectedPrice: '1.000000' }));
  assert.equal(err.code, 'UNEXPECTED_RESPONSE');
  assert.equal(err.orderId, MY_ID);
  assert.equal(fetch.calls.length, 1);
});

test('get: units, codes, summary mapped; deprecated fields only in raw; errors carry orderId', async () => {
  const fetch = fakeFetch(
    json(200, {
      success: true,
      data: orderRaw({
        order_id: MY_ID,
        status: 'partial',
        quantity: 2,
        charged_amount: '1.900000',
        sub_transactions: [
          { id: 1, status: 'completed', player_id: '1', player_name: 'P', amount: '0.950000', created_at: 't0', completed_at: 't1', retry_count: 0, max_retries: 0 },
          { id: 2, status: 'refunded', player_id: '1', player_name: 'P', amount: '0.950000', created_at: 't0', completed_at: 't2', retry_count: 0, max_retries: 0 },
        ],
        sub_transaction_summary: { total: 2, completed: 1, failed: 0, pending: 0, processing: 0, retrying: 0, refunded: 1 },
      }),
    }),
    json(200, {
      success: true,
      data: orderRaw({ order_id: MY_ID, status: 'completed', vouchers: [{ code: 'XXXX-1', serial_number: 'SN1', expiry_date: '2026-12-31T00:00:00Z' }, { code: 'XXXX-2', serial_number: null, expiry_date: null }] }),
    }),
    json(404, errBody('ORDER_NOT_FOUND')),
  );
  const { client } = makeClient(fetch);
  const partial = await client.orders.get(MY_ID);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.isFinished, true);
  assert.deepEqual(partial.summary, { total: 2, completed: 1, pending: 0, refunded: 1 });
  assert.deepEqual(partial.units.map((u) => [u.n, u.status, u.amount, u.finishedAt]), [[1, 'completed', '0.950000', 't1'], [2, 'refunded', '0.950000', 't2']]);
  assert.equal('retryCount' in partial.units[0], false);
  const gift = await client.orders.get(MY_ID);
  assert.deepEqual(gift.codes.map((c) => [c.code, c.serial, c.expiresAt]), [['XXXX-1', 'SN1', '2026-12-31T00:00:00Z'], ['XXXX-2', null, null]]);
  const err = await catchErr(() => client.orders.get(MY_ID));
  assert.equal(err.code, 'ORDER_NOT_FOUND');
  assert.equal(err.orderId, MY_ID);
  const bad = await catchErr(() => client.orders.get('../account'));
  assert.equal(bad.code, 'INVALID_UUID_FORMAT');
  assert.equal(fetch.calls.length, 3);
});

test('getMany: splits into calls of 50; merges orders and notFound', async () => {
  const ids = Array.from({ length: 120 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  const reply = (req) => {
    const asked = JSON.parse(req.body).order_ids;
    return json(200, { success: true, data: { orders: asked.slice(1).map((id) => orderRaw({ order_id: id })), not_found: [asked[0]] } });
  };
  const fetch = fakeFetch(reply, reply, reply);
  const { client } = makeClient(fetch);
  const res = await client.orders.getMany(ids);
  assert.deepEqual(fetch.calls.map((c) => JSON.parse(c.body).order_ids.length), [50, 50, 20]);
  assert.equal(res.orders.length, 117);
  assert.deepEqual(res.notFound, [ids[0], ids[50], ids[100]]);
  const empty = await client.orders.getMany([]);
  assert.deepEqual(empty, { orders: [], notFound: [] });
  assert.equal(fetch.calls.length, 3);
});

test('list: query names and pagination mapping', async () => {
  const fetch = fakeFetch(
    json(200, { success: true, data: { orders: [orderRaw({ status: 'completed' })], pagination: { page: 1, limit: 2, total: 7, totalPages: 4 } } }),
  );
  const { client } = makeClient(fetch);
  const page = await client.orders.list({ status: 'completed', limit: 2, page: 1, from: new Date('2026-01-01T00:00:00Z'), to: '2026-12-31T23:59:59Z' });
  const url = new URL(fetch.calls[0].url);
  assert.equal(url.pathname, '/endpoints/v1/orders');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    page: '1',
    limit: '2',
    status: 'completed',
    created_after: '2026-01-01T00:00:00.000Z',
    created_before: '2026-12-31T23:59:59Z',
  });
  assert.equal(page.orders[0].status, 'completed');
  assert.deepEqual([page.page, page.limit, page.total, page.totalPages], [1, 2, 7, 4]);
});

test('listAll: walks the pages lazily; a 429 between pages sleeps retryAfter and goes on', async () => {
  const pageOf = (n, total) => json(200, { success: true, data: { orders: [orderRaw({ order_id: `00000000-0000-4000-8000-00000000000${n}` })], pagination: { page: n, limit: 1, total, totalPages: total } } });
  const fetch = fakeFetch(
    pageOf(1, 3),
    json(429, errBody('RATE_LIMIT_EXCEEDED', { retryable: true, retry_after: 50 })),
    pageOf(2, 3),
    pageOf(3, 3),
  );
  const { client, clock } = makeClient(fetch, undefined, { maxRetries: 0 });
  const ids = [];
  for await (const o of client.orders.listAll({ status: 'completed', limit: 1 })) ids.push(o.id.slice(-1));
  assert.deepEqual(ids, ['1', '2', '3']);
  assert.equal(fetch.calls.length, 4);
  assert.deepEqual(clock.sleeps, [50000]);
  assert.equal(new URL(fetch.calls[3].url).searchParams.get('page'), '3');
});

test('UNEXPECTED_RESPONSE: non-JSON 200 keeps status and the first 500 chars of the body', async () => {
  const big = 'x'.repeat(2000);
  const fetch = fakeFetch(text(200, big));
  const { client } = makeClient(fetch);
  const err = await catchErr(() => client.orders.get(MY_ID));
  assert.equal(err.code, 'UNEXPECTED_RESPONSE');
  assert.equal(err.status, 200);
  assert.equal(err.details.body.length, 500);
  assert.equal(fetch.calls.length, 1);
});
