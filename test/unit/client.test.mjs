import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import {
  Shop2Topup,
  Shop2TopupError,
  ErrorCode,
  ERROR_CATALOG,
  VERSION,
  DEFAULT_BASE_URL,
  newOrderId,
} from '../../dist/esm/index.js';
import { BASE, KEY, KEY_ID, KEY_SECRET, catchErr, fakeFetch, json, makeClient, specUrl, text } from './helpers.mjs';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('constructor: a key that is not <keyId>.<secret> → INVALID_API_KEY_FORMAT before any request', async () => {
  const fetch = fakeFetch();
  for (const bad of ['not-a-key', 'a.b.c', '.secret', 'keyid.', 'key id.secret', '']) {
    const err = await catchErr(() => new Shop2Topup({ apiKey: bad, fetch }));
    assert.ok(err instanceof Shop2TopupError, `instance for ${JSON.stringify(bad)}`);
    assert.equal(err.code, 'INVALID_API_KEY_FORMAT');
    assert.equal(err.action, 'FIX_INPUT');
    assert.equal(err.retryable, false);
    assert.equal(err.status, 0);
    if (bad.length > 3) assert.ok(!err.message.includes(bad), 'message does not echo the key');
  }
  assert.equal(fetch.calls.length, 0);
});

test('constructor: apiKey and baseUrl from env; trailing slash trimmed; default base URL', () => {
  const oldKey = process.env.SHOP2TOPUP_API_KEY;
  const oldBase = process.env.SHOP2TOPUP_BASE_URL;
  try {
    process.env.SHOP2TOPUP_API_KEY = KEY;
    delete process.env.SHOP2TOPUP_BASE_URL;
    const a = new Shop2Topup({ fetch: fakeFetch() });
    assert.equal(a.keyId, KEY_ID);
    assert.equal(a.baseUrl, DEFAULT_BASE_URL);
    assert.equal(DEFAULT_BASE_URL, 'https://shop2topup.com/api/endpoints/v1');
    process.env.SHOP2TOPUP_BASE_URL = 'http://127.0.0.1:5402/endpoints/v1///';
    const b = new Shop2Topup({ fetch: fakeFetch() });
    assert.equal(b.baseUrl, 'http://127.0.0.1:5402/endpoints/v1');
    const c = new Shop2Topup({ apiKey: KEY, baseUrl: 'https://x.test/v1/', fetch: fakeFetch() });
    assert.equal(c.baseUrl, 'https://x.test/v1');
  } finally {
    if (oldKey === undefined) delete process.env.SHOP2TOPUP_API_KEY;
    else process.env.SHOP2TOPUP_API_KEY = oldKey;
    if (oldBase === undefined) delete process.env.SHOP2TOPUP_BASE_URL;
    else process.env.SHOP2TOPUP_BASE_URL = oldBase;
  }
});

test('headers: Authorization, Accept, User-Agent on every request; Content-Type only on POST; no redirects followed', async () => {
  const fetch = fakeFetch(
    json(200, { success: true, account: { email: 'a@b.c', wallet: '1.000000' } }),
    json(200, { success: true, data: { player_id: '1', player_name: 'P' } }),
  );
  const { client } = makeClient(fetch, undefined, { userAgent: 'my-shop/2.1' });
  await client.account.get();
  await client.players.check({ packId: 1, playerId: '1' });
  const [get, post] = fetch.calls;
  assert.equal(get.method, 'GET');
  assert.equal(get.url, `${BASE}/account`);
  assert.equal(get.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(get.headers.Accept, 'application/json');
  assert.match(get.headers['User-Agent'], /^shop2topup-node\/1\.0\.0 \(node\/\d+\.\d+\.\d+\) my-shop\/2\.1$/);
  assert.equal(get.headers['Content-Type'], undefined);
  assert.equal(get.redirect, 'manual');
  assert.equal(post.method, 'POST');
  assert.equal(post.headers['Content-Type'], 'application/json');
  assert.equal(post.headers.Authorization, `Bearer ${KEY}`);
});

test('a redirect is not followed: 302 → UNEXPECTED_RESPONSE, one call', async () => {
  const fetch = fakeFetch(text(302, '', { location: 'https://evil.test/' }));
  const { client } = makeClient(fetch);
  const err = await catchErr(() => client.account.get());
  assert.equal(err.code, 'UNEXPECTED_RESPONSE');
  assert.equal(err.status, 302);
  assert.equal(fetch.calls.length, 1);
});

test('the key never leaks: toString, JSON.stringify, util.inspect of the client and its parts', () => {
  const { client } = makeClient(fakeFetch(), undefined, { webhookSecret: 'whsec_do_not_print_0123' });
  const dumps = [
    String(client),
    `${client}`,
    JSON.stringify(client),
    inspect(client, { showHidden: true, depth: Infinity, getters: true }),
    inspect(client.orders, { showHidden: true, depth: Infinity }),
    inspect(client.catalog, { showHidden: true, depth: Infinity }),
    inspect(client.webhooks, { showHidden: true, depth: Infinity }),
    JSON.stringify(client.orders),
    JSON.stringify(Object.entries(client)),
  ];
  for (const d of dumps) {
    assert.ok(!d.includes(KEY_SECRET), `secret leaked in: ${d.slice(0, 80)}`);
    assert.ok(!d.includes('whsec_do_not_print_0123'), 'webhook secret leaked');
  }
  assert.ok(String(client).includes(KEY_ID));
  assert.ok(String(client).includes('****'));
  assert.deepEqual(JSON.parse(JSON.stringify(client)), { keyId: KEY_ID, apiKey: `${KEY_ID}.****`, baseUrl: BASE });
});

test('the key never leaks into error text, even when the server or a proxy echoes it', async () => {
  const echo = `upstream said: Authorization: Bearer ${KEY} (secret ${KEY_SECRET})`;
  const fetch = fakeFetch(
    text(400, echo),
    json(400, { success: false, error: { code: 'INVALID_API_KEY', message: `bad key ${KEY}`, action: 'FIX_INPUT', retryable: false, retry_after: null } }),
    new TypeError(`fetch failed for ${KEY}`),
    new TypeError(`fetch failed for ${KEY}`),
    new TypeError(`fetch failed for ${KEY}`),
  );
  const { client } = makeClient(fetch);
  const errors = [];
  errors.push(await catchErr(() => client.account.get()));
  errors.push(await catchErr(() => client.account.get()));
  errors.push(await catchErr(() => client.account.get()));
  assert.deepEqual(errors.map((e) => e.code), ['UNEXPECTED_RESPONSE', 'INVALID_API_KEY', 'CONNECTION_ERROR']);
  for (const e of errors) {
    const dumps = [e.message, String(e), e.stack ?? '', JSON.stringify(e), JSON.stringify(e.raw), JSON.stringify(e.details), inspect(e, { depth: Infinity, showHidden: true })];
    for (const d of dumps) assert.ok(!d.includes(KEY_SECRET), `secret leaked (${e.code}): ${d.slice(0, 120)}`);
  }
  assert.ok(errors[0].details.body.includes('****'));
});

test('VERSION equals package.json version; newOrderId and Shop2Topup.newOrderId make UUID v4', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(VERSION, pkg.version);
  assert.equal(pkg.version, '1.0.0');
  const a = newOrderId();
  const b = Shop2Topup.newOrderId();
  assert.match(a, UUID_V4);
  assert.match(b, UUID_V4);
  assert.notEqual(a, b);
});

test('ErrorCode constants hold every server catalog code and every SDK code', () => {
  const catalog = JSON.parse(readFileSync(specUrl('error-catalog.json'), 'utf8'));
  for (const e of catalog.codes) assert.equal(ErrorCode[e.code], e.code);
  for (const e of catalog.sdkCodes) {
    assert.equal(ErrorCode[e.code], e.code);
    const entry = ERROR_CATALOG.find((x) => x.code === e.code);
    assert.equal(entry.action, e.action);
    assert.equal(entry.retryable, e.retryable);
  }
  assert.equal(Object.keys(ErrorCode).length, ERROR_CATALOG.length);
});
