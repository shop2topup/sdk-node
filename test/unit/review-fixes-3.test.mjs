// Second money review (2026-12-02), rulings 1 and 4: redaction never alters a parsed answer (§10.18);
// a 3xx is decided from the status before the body is read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catchErr, errBody, fakeFetch, json, makeClient, orderRaw } from './helpers.mjs';

const MY_ID = '01912345-6789-7abc-8def-0123456789ab';
// A configured webhook secret (>= 4 characters) that also occurs inside the order UUID.
const SECRET_IN_ID = '7abc-8def';

test('ruling 1: a webhook secret inside the 201 order UUID and other fields leaves the returned order exact', async () => {
  // fails if redaction runs on the body before parsing (the returned id would contain ****)
  const fetch = fakeFetch((req) =>
    json(201, {
      success: true,
      data: {
        success: true,
        data: orderRaw({ order_id: JSON.parse(req.body).order_id, player_name: `P-${SECRET_IN_ID}`, subcategory_name: `Pack ${SECRET_IN_ID}` }),
      },
    }),
  );
  const { client } = makeClient(fetch, undefined, { webhookSecret: SECRET_IN_ID });
  const order = await client.orders.buy({ orderId: MY_ID, packId: 9, expectedPrice: '1.000000' });
  assert.equal(order.id, MY_ID);
  assert.equal(order.playerName, `P-${SECRET_IN_ID}`);
  assert.equal(order.raw.subcategory_name, `Pack ${SECRET_IN_ID}`);
  assert.equal(fetch.calls.length, 1);
});

test('ruling 1: orders.get and account.get keep a secret-looking substring in a successful answer', async () => {
  const fetch = fakeFetch(
    json(200, { success: true, data: orderRaw({ order_id: MY_ID }) }),
    json(200, { success: true, account: { email: `${SECRET_IN_ID}@b.c`, wallet: '1.000000' } }),
  );
  const { client } = makeClient(fetch, undefined, { webhookSecret: SECRET_IN_ID });
  const order = await client.orders.get(MY_ID);
  assert.equal(order.id, MY_ID);
  const acc = await client.account.get();
  assert.equal(acc.email, `${SECRET_IN_ID}@b.c`);
});

test('ruling 1: an error body echoing the secret is still masked everywhere in the error', async () => {
  const fetch = fakeFetch(
    json(400, errBody('INVALID_PARAMETER_FORMAT', { message: `bad ${SECRET_IN_ID}`, details: { field: `f-${SECRET_IN_ID}`, list: [SECRET_IN_ID] } })),
  );
  const { client } = makeClient(fetch, undefined, { maxRetries: 0, webhookSecret: SECRET_IN_ID });
  const err = await catchErr(() => client.account.get());
  assert.equal(err.code, 'INVALID_PARAMETER_FORMAT');
  const all = `${err.message} ${JSON.stringify(err.details)} ${JSON.stringify(err.raw)}`;
  assert.equal(all.includes(SECRET_IN_ID), false, all);
  assert.equal(err.message, 'bad ****');
});

test('ruling 1: a 2xx without the documented shape still masks the secret in the error snippet', async () => {
  const fetch = fakeFetch(json(200, { success: true, account: { email: `${SECRET_IN_ID}@b.c` } }));
  const { client } = makeClient(fetch, undefined, { webhookSecret: SECRET_IN_ID });
  const err = await catchErr(() => client.account.get());
  assert.equal(err.code, 'UNEXPECTED_RESPONSE');
  assert.equal(JSON.stringify(err.details).includes(SECRET_IN_ID), false, JSON.stringify(err.details));
  assert.ok(String(err.details.body).includes('****@b.c'));
});

/** A response whose headers arrive and whose body read then fails (connection closed mid-body). */
function brokenBody(status, headers = {}) {
  return { status, headers: new Headers(headers), text: () => Promise.reject(new TypeError('terminated')) };
}

test('ruling 4: a 302 whose body read fails is UNEXPECTED_RESPONSE, not retried', async () => {
  // fails if the body is read before the 3xx check (a body failure becomes a retried CONNECTION_ERROR)
  const fetch = fakeFetch(brokenBody(302, { location: 'https://elsewhere.test/' }), brokenBody(302));
  const { client, clock } = makeClient(fetch);
  const err = await catchErr(() => client.account.get());
  assert.equal(err.code, 'UNEXPECTED_RESPONSE');
  assert.equal(err.status, 302);
  assert.equal(fetch.calls.length, 1);
  assert.deepEqual(clock.sleeps, []);
});

test('ruling 4: inside buy, a 302 whose body read fails → UNEXPECTED_RESPONSE, orderMayExist, one POST', async () => {
  const fetch = fakeFetch(brokenBody(307), brokenBody(307));
  const { client } = makeClient(fetch);
  const err = await catchErr(() => client.orders.buy({ orderId: MY_ID, packId: 9, expectedPrice: '1.000000' }));
  assert.equal(err.code, 'UNEXPECTED_RESPONSE');
  assert.equal(err.status, 307);
  assert.equal(err.orderMayExist, true);
  assert.equal(err.orderId, MY_ID);
  assert.equal(fetch.calls.length, 1);
});

test('a 200 whose body read fails is still a (retried) transport error', async () => {
  // guards the restructure: only a 3xx is decided before the body read
  const fetch = fakeFetch(brokenBody(200), json(200, { success: true, account: { email: 'a@b.c', wallet: '2.000000' } }));
  const { client } = makeClient(fetch);
  const acc = await client.account.get();
  assert.equal(acc.balance, '2.000000');
  assert.equal(fetch.calls.length, 2);
});
