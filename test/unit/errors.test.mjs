import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Shop2Topup, Shop2TopupError } from '../../dist/esm/index.js';
import { catchErr, errBody, fakeFetch, json, makeClient, text } from './helpers.mjs';

const ORDER_ID = '0b6f3c2e-6a51-4d7e-9a43-1f2d3c4b5a69';

test('every §4 field from a server error body', async () => {
  const body = {
    success: false,
    error: { code: 'MISSING_REQUIRED_FIELD', message: 'Required field is missing', action: 'FIX_INPUT', retryable: false, retry_after: null, details: { field: 'player_id' } },
  };
  const fetch = fakeFetch(json(400, body));
  const { client } = makeClient(fetch);
  const err = await catchErr(() => client.orders.buy({ packId: 1, expectedPrice: '1.000000', fields: {}, orderId: ORDER_ID }));
  assert.ok(err instanceof Shop2TopupError);
  assert.ok(err instanceof Error);
  assert.equal(err.name, 'Shop2TopupError');
  assert.equal(err.code, 'MISSING_REQUIRED_FIELD');
  assert.equal(err.message, 'Required field is missing');
  assert.equal(err.action, 'FIX_INPUT');
  assert.equal(err.retryable, false);
  assert.equal(err.retryAfter, null);
  assert.equal(err.status, 400);
  assert.deepEqual(err.details, { field: 'player_id' });
  assert.equal(err.orderId, ORDER_ID);
  assert.equal(err.order, null);
  assert.deepEqual(err.raw, body);
  assert.equal(err.availableQuantity, null);
  assert.equal(fetch.calls.length, 1, 'a 400 is never retried');
});

test('player-check quota 429: quota fields from inside `error` land in details; 5400 s → thrown at once, no sleep', async () => {
  const quota = {
    success: false,
    error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Player validation rate limit exceeded', action: 'RETRY_LATER', retryable: true, retry_after: 5400, limit: 200, current: 200, remaining: 0, reset_at: 1718496000, reset_in_seconds: 5400 },
  };
  const fetch = fakeFetch(json(429, quota, { 'retry-after': '5400' }));
  const { client, clock } = makeClient(fetch);
  const err = await catchErr(() => client.players.check({ packId: 1, playerId: '1' }));
  assert.equal(err.code, 'RATE_LIMIT_EXCEEDED');
  assert.equal(err.status, 429);
  assert.equal(err.retryable, true);
  assert.equal(err.retryAfter, 5400);
  assert.equal(err.isRateLimited(), true);
  assert.deepEqual(err.details, { limit: 200, current: 200, remaining: 0, reset_at: 1718496000, reset_in_seconds: 5400 });
  assert.equal(fetch.calls.length, 1);
  assert.deepEqual(clock.sleeps, []);
});

test('details = error.details merged with the other keys inside error; error.details wins; availableQuantity from max_quantity', async () => {
  const fetch = fakeFetch(
    json(400, { success: false, error: { code: 'INSUFFICIENT_STOCK', message: 'Fewer units', action: 'FIX_INPUT', retryable: false, retry_after: null, max_quantity: 2 } }),
    json(400, { success: false, error: { code: 'REGION_MISMATCH', message: 'm', action: 'CHOOSE_OTHER', retryable: false, retry_after: null, player_region: 'BR', player_name: 'ProGamer99' } }),
    json(400, { success: false, error: { code: 'INSUFFICIENT_STOCK', message: 'm', action: 'FIX_INPUT', retryable: false, retry_after: null, max_quantity: 9, details: { max_quantity: 3, field: 'quantity' } } }),
  );
  const { client } = makeClient(fetch);
  const buy = () => client.orders.buy({ packId: 1, quantity: 3, expectedPrice: '1.000000', orderId: ORDER_ID });
  const stock = await catchErr(buy);
  assert.equal(stock.code, 'INSUFFICIENT_STOCK');
  assert.deepEqual(stock.details, { max_quantity: 2 });
  assert.equal(stock.availableQuantity, 2);
  assert.equal(stock.isOutOfStock(), true);

  const region = await catchErr(() => client.players.check({ packId: 1, playerId: '1' }));
  assert.equal(region.code, 'REGION_MISMATCH');
  assert.equal(region.action, 'CHOOSE_OTHER');
  assert.deepEqual(region.details, { player_region: 'BR', player_name: 'ProGamer99' });

  const both = await catchErr(buy);
  assert.deepEqual(both.details, { max_quantity: 3, field: 'quantity' });
  assert.equal(both.availableQuantity, 3);
});

test('PRICE_INCREASED: isPriceIncreased with currentPrice / expectedPrice from details', async () => {
  const fetch = fakeFetch(
    json(400, { success: false, error: { code: 'PRICE_INCREASED', message: 'Price has increased', action: 'FIX_INPUT', retryable: false, retry_after: null, details: { current_unit_price: '0.980000', expected_unit_price: '0.950000' } } }),
  );
  const { client } = makeClient(fetch);
  const err = await catchErr(() => client.orders.buy({ packId: 999, expectedPrice: '0.950000', fields: { player_id: '1' } }));
  assert.equal(err.isPriceIncreased(), true);
  assert.equal(err.currentPrice, '0.980000');
  assert.equal(err.expectedPrice, '0.950000');
  assert.equal(err.isInsufficientBalance(), false);
});

test('helpers: is(), isInsufficientBalance, isPlayerNotFound, isOutOfStock (OUT_OF_STOCK), isRateLimited', () => {
  const mk = (code) => new Shop2TopupError({ code, message: code, action: 'FIX_INPUT', retryable: false });
  assert.equal(mk('INSUFFICIENT_BALANCE').isInsufficientBalance(), true);
  assert.equal(mk('PLAYER_NOT_FOUND').isPlayerNotFound(), true);
  assert.equal(mk('OUT_OF_STOCK').isOutOfStock(), true);
  assert.equal(mk('INSUFFICIENT_STOCK').isOutOfStock(), true);
  assert.equal(mk('PRODUCT_UNAVAILABLE').isOutOfStock(), false);
  assert.equal(mk('RATE_LIMIT_EXCEEDED').isRateLimited(), true);
  assert.equal(mk('PLAYER_BUSY').isRateLimited(), false);
  assert.equal(mk('X').is('X'), true);
  assert.equal(mk('X').is('Y'), false);
  assert.deepEqual(mk('X').details, {});
  assert.equal(mk('X').currentPrice, null);
});

test('unknown server code passes through unchanged; missing action falls back to the catalog, then to the status', async () => {
  const fetch = fakeFetch(
    json(400, { success: false, error: { code: 'BRAND_NEW_CODE', message: 'new', action: 'CHOOSE_OTHER', retryable: false, retry_after: null } }),
    json(400, { success: false, error: { code: 'INSUFFICIENT_BALANCE', message: 'low' } }),
    json(418, { success: false, error: { code: 'TEAPOT', message: 'tea' } }),
  );
  const { client } = makeClient(fetch);
  const a = await catchErr(() => client.account.get());
  assert.equal(a.code, 'BRAND_NEW_CODE');
  assert.equal(a.action, 'CHOOSE_OTHER');
  const b = await catchErr(() => client.account.get());
  assert.equal(b.action, 'TOP_UP');
  assert.equal(b.retryable, false);
  const c = await catchErr(() => client.account.get());
  assert.equal(c.action, 'CONTACT_SUPPORT');
  assert.equal(c.retryable, false);
});

test('retryAfter comes from the Retry-After header when the body has none', async () => {
  const fetch = fakeFetch(
    json(409, { success: false, error: { code: 'SOMETHING', message: 'm', action: 'CONTACT_SUPPORT', retryable: false, retry_after: null } }, { 'retry-after': '7' }),
  );
  const { client } = makeClient(fetch);
  const err = await catchErr(() => client.account.get());
  assert.equal(err.retryAfter, 7);
  assert.equal(fetch.calls.length, 1, 'not retryable → no retry');
});

// §10.15: a wrong orderMayExist = false tells the integrator a new orderId is safe while the first order may exist
// (a double purchase); a wrong true only costs a retry with the same id.
test('orderMayExist: true for transport errors, TIMEOUT, UNEXPECTED_RESPONSE, any 5xx, DUPLICATE_ORDER, CHECK_ORDER', async () => {
  const ID = '0b6f3c2e-6a51-4d7e-9a43-1f2d3c4b5a69';
  const buy = (client) => client.orders.buy({ orderId: ID, packId: 1, expectedPrice: '1.000000', fields: { player_id: '1' } });

  const conn = await catchErr(() => buy(makeClient(fakeFetch(new TypeError('fetch failed')), undefined, { maxRetries: 0 }).client));
  assert.deepEqual([conn.code, conn.status, conn.orderMayExist], ['CONNECTION_ERROR', 0, true], 'transport error has status 0 but may have created the order');

  const tout = await catchErr(() => buy(makeClient(fakeFetch('hang'), undefined, { maxRetries: 0, timeout: 0.03 }).client));
  assert.deepEqual([tout.code, tout.status, tout.orderMayExist], ['TIMEOUT', 0, true]);

  const odd = await catchErr(() => buy(makeClient(fakeFetch(text(200, '<html>ok</html>'))).client));
  assert.deepEqual([odd.code, odd.orderMayExist], ['UNEXPECTED_RESPONSE', true]);

  const shape = await catchErr(() => buy(makeClient(fakeFetch(json(201, { success: true, data: { nothing: 1 } }))).client));
  assert.deepEqual([shape.code, shape.orderMayExist], ['UNEXPECTED_RESPONSE', true], '2xx without an order: it may exist');

  for (const status of [500, 502, 503]) {
    const e = await catchErr(() =>
      buy(makeClient(fakeFetch(json(status, errBody('INTERNAL_ERROR', { action: 'RETRY_LATER', retryable: true }))), undefined, { maxRetries: 0 }).client),
    );
    assert.deepEqual([e.status, e.orderMayExist], [status, true], `HTTP ${status}`);
  }
  const proxy = await catchErr(() => buy(makeClient(fakeFetch(text(504, 'Gateway Timeout')), undefined, { maxRetries: 0 }).client));
  assert.deepEqual([proxy.code, proxy.status, proxy.orderMayExist], ['UNEXPECTED_RESPONSE', 504, true]);

  const check = await catchErr(() => buy(makeClient(fakeFetch(json(409, errBody('SOMETHING_NEW', { action: 'CHECK_ORDER' })))).client));
  assert.deepEqual([check.status, check.orderMayExist], [409, true], 'CHECK_ORDER action on a 4xx');

  // DUPLICATE_ORDER whose follow-up read fails: the read error is thrown, but the order exists.
  const dupRead = await catchErr(() =>
    buy(makeClient(fakeFetch(json(409, errBody('DUPLICATE_ORDER', { action: 'CHECK_ORDER' })), json(404, errBody('ORDER_NOT_FOUND')))).client),
  );
  assert.deepEqual([dupRead.code, dupRead.status, dupRead.orderId, dupRead.orderMayExist], ['ORDER_NOT_FOUND', 404, ID, true]);

  const dup = new Shop2TopupError({ code: 'DUPLICATE_ORDER', message: 'm', action: 'FIX_INPUT', retryable: false, status: 409 });
  assert.equal(dup.orderMayExist, true, 'DUPLICATE_ORDER by code, whatever the action');
});

test('orderMayExist: false for any other 4xx refusal and for local refusals made before sending', async () => {
  const ID = '0b6f3c2e-6a51-4d7e-9a43-1f2d3c4b5a69';
  const buy = (client, over = {}) => client.orders.buy({ orderId: ID, packId: 1, expectedPrice: '1.000000', fields: { player_id: '1' }, ...over });
  const refusals = [
    [400, 'INSUFFICIENT_BALANCE', 'TOP_UP'],
    [404, 'PLAYER_NOT_FOUND', 'FIX_INPUT'],
    [409, 'OUT_OF_STOCK', 'RETRY_LATER'],
    [409, 'PRICE_INCREASED', 'FIX_INPUT'],
    [401, 'INVALID_API_KEY', 'SIGN_IN'],
    [429, 'RATE_LIMIT_EXCEEDED', 'RETRY_LATER'],
  ];
  for (const [status, code, action] of refusals) {
    const e = await catchErr(() => buy(makeClient(fakeFetch(json(status, errBody(code, { action })))).client));
    assert.deepEqual([e.code, e.status, e.orderMayExist], [code, status, false], code);
  }
  const { client, fetch } = makeClient(fakeFetch());
  for (const [over, code] of [
    [{ expectedPrice: undefined }, 'MISSING_EXPECTED_PRICE'],
    [{ quantity: 0 }, 'INVALID_QUANTITY'],
    [{ orderId: 'nope' }, 'INVALID_UUID_FORMAT'],
    [{ fields: { player_id: ['a'] } }, 'INVALID_PARAMETER_FORMAT'],
  ]) {
    const e = await catchErr(() => buy(client, over));
    assert.deepEqual([e.code, e.status, e.orderMayExist], [code, 0, false], code);
  }
  assert.equal(fetch.calls.length, 0);
  const keyErr = await catchErr(() => new Shop2Topup({ apiKey: 'no-dot' }));
  assert.equal(keyErr.orderMayExist, false);
});

test('action NONE and unknown actions pass through unchanged; a missing action still falls back to the catalog', async () => {
  const fetch = fakeFetch(
    json(404, { success: false, error: { code: 'NO_REQUIREMENTS_FOUND', message: 'none', action: 'NONE', retryable: false, retry_after: null } }),
    json(400, { success: false, error: { code: 'INSUFFICIENT_BALANCE', message: 'low', action: 'SOMETHING_NEWER', retryable: false } }),
    json(404, { success: false, error: { code: 'NO_REQUIREMENTS_FOUND', message: 'none' } }),
  );
  const { client } = makeClient(fetch);
  const a = await catchErr(() => client.catalog.price(5));
  assert.deepEqual([a.code, a.action, a.status], ['NO_REQUIREMENTS_FOUND', 'NONE', 404], 'server NONE is not replaced by the catalog action');
  const b = await catchErr(() => client.account.get());
  assert.equal(b.action, 'SOMETHING_NEWER');
  const c = await catchErr(() => client.catalog.price(5));
  assert.equal(c.action, 'NONE', 'no action in the body → the catalog action (server: NONE)');
});

test('SDK-made codes carry the contract action / retryable', async () => {
  const fetch = fakeFetch(new TypeError('fetch failed'), new TypeError('fetch failed'), new TypeError('fetch failed'));
  const { client } = makeClient(fetch);
  const conn = await catchErr(() => client.account.get());
  assert.deepEqual([conn.code, conn.action, conn.retryable, conn.status, conn.retryAfter], ['CONNECTION_ERROR', 'RETRY_SOON', true, 0, null]);
  const price = await catchErr(() => client.orders.buy({ packId: 1 }));
  assert.deepEqual([price.code, price.action, price.retryable], ['MISSING_EXPECTED_PRICE', 'FIX_INPUT', false]);
});
