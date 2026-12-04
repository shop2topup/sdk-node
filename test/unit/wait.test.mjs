import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catchErr, errBody, fakeFetch, json, makeClient, orderRaw } from './helpers.mjs';

const ID = '0b6f3c2e-6a51-4d7e-9a43-1f2d3c4b5a69';
const one = (over) => json(200, { success: true, data: orderRaw({ order_id: ID, ...over }) });
const limited = (retryAfter) => json(429, errBody('RATE_LIMIT_EXCEEDED', { action: 'RETRY_LATER', retryable: true, retry_after: retryAfter }), { 'retry-after': String(retryAfter) });

test('wait: first check after firstPollDelay (default 2 s), then every pollInterval (default 20 s); returns the finished order', async () => {
  // fails if the first check waits a full pollInterval again (§10.14: an instant gift card waited 20 s for nothing)
  const fetch = fakeFetch(one({ status: 'pending' }), one({ status: 'pending' }), one({ status: 'completed' }));
  const { client, clock } = makeClient(fetch);
  const t0 = clock.now;
  const order = await client.orders.wait(ID);
  assert.equal(order.status, 'completed');
  assert.deepEqual(clock.sleeps, [2000, 20000, 20000]);
  assert.equal(clock.now - t0, 42000);
  assert.equal(fetch.calls.length, 3);
});

test('wait: firstPollDelay option is honoured (0 = check at once, no sleep); a bad value is a TypeError', async () => {
  const fetch = fakeFetch(one({ status: 'pending' }), one({ status: 'completed' }));
  const { client, clock } = makeClient(fetch);
  await client.orders.wait(ID, { firstPollDelay: 0, pollInterval: 5 });
  assert.deepEqual(clock.sleeps, [5000]);
  const f2 = fakeFetch(one({ status: 'completed' }));
  const { client: c2, clock: k2 } = makeClient(f2);
  await c2.orders.wait(ID, { firstPollDelay: 7 });
  assert.deepEqual(k2.sleeps, [7000]);
  await assert.rejects(() => c2.orders.wait(ID, { firstPollDelay: -1 }), TypeError);
  await assert.rejects(() => c2.orders.waitMany([ID], { firstPollDelay: 'soon' }), TypeError);
});

test('wait: refunded and partial also finish the wait; pollInterval below 1 s is raised to 1 s', async () => {
  for (const status of ['refunded', 'partial']) {
    const fetch = fakeFetch(one({ status: 'pending' }), one({ status }));
    const { client, clock } = makeClient(fetch);
    const order = await client.orders.wait(ID, { pollInterval: 0.01 });
    assert.equal(order.status, status);
    assert.deepEqual(clock.sleeps, [2000, 1000]);
  }
});

test('wait: a 429 sleeps retry_after, does not end the wait and does not count against maxRetries', async () => {
  const fetch = fakeFetch(limited(40), limited(40), limited(40), one({ status: 'completed' }));
  const { client, clock } = makeClient(fetch, undefined, { maxRetries: 0 });
  const order = await client.orders.wait(ID, { pollInterval: 3 });
  assert.equal(order.status, 'completed');
  assert.deepEqual(clock.sleeps, [2000, 40000, 40000, 40000]);
  assert.equal(fetch.calls.length, 4);
});

test('wait: timeout → WAIT_TIMEOUT (CHECK_ORDER, retryable) carrying the last order seen and the orderId', async () => {
  const pending = () => one({ status: 'pending' });
  const fetch = fakeFetch(pending, pending, pending, pending, pending);
  const { client, clock } = makeClient(fetch);
  const t0 = clock.now;
  const err = await catchErr(() => client.orders.wait(ID, { pollInterval: 3, timeout: 10 }));
  assert.equal(err.code, 'WAIT_TIMEOUT');
  assert.equal(err.action, 'CHECK_ORDER');
  assert.equal(err.retryable, true);
  assert.equal(err.orderMayExist, true);
  assert.equal(err.orderId, ID);
  assert.equal(err.order.status, 'pending');
  assert.equal(err.order.id, ID);
  assert.equal(clock.now - t0, 10000, 'never sleeps past the deadline');
  assert.deepEqual(clock.sleeps, [2000, 3000, 3000, 2000]);
});

test('wait: onUpdate fires on the first read and on each status or unit-count change only', async () => {
  const unit = (status) => ({ id: 1, status, amount: '1.000000', created_at: 't' });
  const fetch = fakeFetch(
    one({ status: 'pending', sub_transactions: [unit('pending')], sub_transaction_summary: { total: 1, completed: 0, pending: 1, refunded: 0 } }),
    one({ status: 'pending', sub_transactions: [unit('pending')], sub_transaction_summary: { total: 1, completed: 0, pending: 1, refunded: 0 } }),
    one({ status: 'completed', sub_transactions: [unit('completed')], sub_transaction_summary: { total: 1, completed: 1, pending: 0, refunded: 0 } }),
  );
  const { client } = makeClient(fetch);
  const seen = [];
  await client.orders.wait(ID, { pollInterval: 1, onUpdate: (o) => seen.push(o.status) });
  assert.deepEqual(seen, ['pending', 'completed']);
});

test('wait: other errors end the wait with orderId set', async () => {
  const fetch = fakeFetch(json(404, errBody('ORDER_NOT_FOUND')));
  const { client } = makeClient(fetch);
  const err = await catchErr(() => client.orders.wait(ID, { pollInterval: 1 }));
  assert.equal(err.code, 'ORDER_NOT_FOUND');
  assert.equal(err.orderId, ID);
});

const ids = (n) => Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
const batch = (orders, notFound = []) => json(200, { success: true, data: { orders, not_found: notFound } });

test('waitMany: first tick after firstPollDelay (default 2 s), then 30 s ticks; finished, pending and notFound sorted out', async () => {
  const [a, b, c] = ids(3);
  const fetch = fakeFetch(
    batch([orderRaw({ order_id: a, status: 'completed' }), orderRaw({ order_id: b, status: 'pending' })], [c]),
    batch([orderRaw({ order_id: b, status: 'refunded' })]),
  );
  const { client, clock } = makeClient(fetch);
  const res = await client.orders.waitMany([a, b, c]);
  assert.deepEqual(clock.sleeps, [2000, 30000]);
  assert.deepEqual(res.finished.map((o) => [o.id, o.status]), [[a, 'completed'], [b, 'refunded']]);
  assert.deepEqual(res.pending, []);
  assert.deepEqual(res.notFound, [c]);
  assert.deepEqual(res.unchecked, []);
  assert.deepEqual(JSON.parse(fetch.calls[1].body).order_ids, [b]);
});

test('waitMany: returns pending orders on timeout (never throws)', async () => {
  const [a, b] = ids(2);
  const both = () => batch([orderRaw({ order_id: a, status: 'completed' }), orderRaw({ order_id: b, status: 'pending' })]);
  const onlyB = () => batch([orderRaw({ order_id: b, status: 'pending' })]);
  const fetch = fakeFetch(both, onlyB, onlyB, onlyB);
  const { client, clock } = makeClient(fetch);
  const t0 = clock.now;
  const res = await client.orders.waitMany([a, b], { pollInterval: 3, timeout: 10 });
  assert.equal(clock.now - t0, 10000);
  assert.deepEqual(res.finished.map((o) => o.id), [a]);
  assert.deepEqual(res.pending.map((o) => [o.id, o.status]), [[b, 'pending']]);
  assert.deepEqual(res.notFound, []);
});

test('waitMany: 120 ids → chunks of 50, one chunk per tick, round robin', async () => {
  const all = ids(120);
  const reply = (req) => batch(JSON.parse(req.body).order_ids.map((id) => orderRaw({ order_id: id, status: 'pending' })));
  const fetch = fakeFetch(reply, reply, reply, reply);
  const { client } = makeClient(fetch);
  const res = await client.orders.waitMany(all, { pollInterval: 30, timeout: 92 });
  const asked = fetch.calls.map((c) => JSON.parse(c.body).order_ids);
  assert.deepEqual(asked.map((x) => x.length), [50, 50, 20, 50]);
  assert.equal(asked[0][0], all[0]);
  assert.equal(asked[1][0], all[50]);
  assert.equal(asked[2][0], all[100]);
  assert.equal(asked[3][0], all[0]);
  assert.equal(res.pending.length, 120);
  assert.equal(res.unchecked.length, 0);
});

test('waitMany: a 429 sleeps retry_after and keeps waiting; ids never read before timeout are in unchecked', async () => {
  const all = ids(60);
  const reply = (req) => batch(JSON.parse(req.body).order_ids.map((id) => orderRaw({ order_id: id, status: 'completed' })));
  const fetch = fakeFetch(limited(45), reply, reply);
  const { client, clock } = makeClient(fetch, undefined, { maxRetries: 0 });
  const res = await client.orders.waitMany(all, { pollInterval: 30 });
  assert.deepEqual(clock.sleeps, [2000, 45000, 30000]);
  assert.equal(res.finished.length, 60);

  const fetch2 = fakeFetch(reply);
  const { client: c2, clock: k2 } = makeClient(fetch2);
  const res2 = await c2.orders.waitMany(all, { firstPollDelay: 30, pollInterval: 30, timeout: 30 });
  assert.deepEqual(k2.sleeps, [30000]);
  assert.equal(res2.finished.length, 50);
  assert.equal(res2.unchecked.length, 10);
  assert.equal(res2.pending.length, 0);
});
