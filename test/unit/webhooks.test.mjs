import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Shop2Topup, Shop2TopupError, verifyWebhook } from '../../dist/esm/index.js';
import { KEY, fakeFetch, specUrl } from './helpers.mjs';

const file = JSON.parse(readFileSync(specUrl('webhook_vectors.json'), 'utf8'));

function secretFor(v) {
  // `useSecret` present → that secret (null = no secret); absent → the file's secret.
  return 'useSecret' in v ? v.useSecret : file.secret;
}

function check(v, event) {
  const e = v.expectEvent;
  if (!e) return;
  assert.equal(event.type, e.type);
  assert.equal(event.sentAt, JSON.parse(v.body).timestamp);
  if ('order' in e && e.order === null) assert.equal(event.order, null);
  if (e.orderId) assert.equal(event.order.id, e.orderId);
  if (e.status) assert.equal(event.order.status, e.status);
  if (e.charged) assert.equal(event.order.charged, e.charged);
  if ('codes' in e) assert.equal(event.order.codes.length, e.codes);
  if (e.firstCode) assert.equal(event.order.codes[0].code, e.firstCode);
  if ('playerName' in e) assert.equal(event.order.playerName, e.playerName);
  if (e.summary) assert.deepEqual(event.order.summary, e.summary);
  if (e.messageStartsWith) assert.ok(event.message.startsWith(e.messageStartsWith));
  assert.deepEqual(event.raw, JSON.parse(v.body));
}

function run(verify, v) {
  try {
    return { event: verify(), error: null };
  } catch (err) {
    return { event: null, error: err };
  }
}

test(`webhook vectors: ${file.vectors.length} vectors present`, () => {
  assert.ok(file.vectors.length >= 17);
});

for (const v of file.vectors) {
  test(`webhook vector ${v.name}: standalone verifyWebhook, string body → ${v.expect}`, () => {
    const opts = { tolerance: v.tolerance, now: new Date(v.now) };
    const secret = secretFor(v);
    if (secret !== null) opts.secret = secret;
    const { event, error } = run(() => verifyWebhook(v.body, v.signature, opts), v);
    if (v.expect === 'ok') {
      assert.equal(error, null, error && error.message);
      check(v, event);
    } else {
      assert.ok(error instanceof Shop2TopupError, `expected ${v.expect}, got ${error}`);
      assert.equal(error.code, v.expect);
      assert.equal(error.action, 'FIX_INPUT');
      assert.equal(error.retryable, false);
    }
  });

  test(`webhook vector ${v.name}: client.webhooks.verify, Buffer body, secret from the client → ${v.expect}`, () => {
    const secret = secretFor(v);
    const client = new Shop2Topup({ apiKey: KEY, fetch: fakeFetch(), ...(secret !== null ? { webhookSecret: secret } : {}), clock: () => Date.parse(v.now) });
    const { event, error } = run(() => client.webhooks.verify(Buffer.from(v.body, 'utf8'), v.signature, { tolerance: v.tolerance }), v);
    if (v.expect === 'ok') {
      assert.equal(error, null, error && error.message);
      check(v, event);
    } else {
      assert.equal(error && error.code, v.expect);
    }
  });
}

test('webhooks: options.secret wins over the client secret; default tolerance is 300 s', () => {
  const v = file.vectors.find((x) => x.name === 'test_event');
  const client = new Shop2Topup({ apiKey: KEY, fetch: fakeFetch(), webhookSecret: 'wrong', clock: () => Date.parse(v.now) });
  assert.equal(client.webhooks.verify(v.body, v.signature, { secret: file.secret }).type, 'webhook.test');
  const at = Date.parse('2026-12-02T10:00:00.000Z');
  assert.equal(verifyWebhook(v.body, v.signature, { secret: file.secret, now: at + 300_000 }).type, 'webhook.test');
  assert.throws(() => verifyWebhook(v.body, v.signature, { secret: file.secret, now: at + 301_000 }), (e) => e.code === 'WEBHOOK_TIMESTAMP_TOO_OLD');
});

test('webhooks: a parsed object instead of the raw body is refused; an Express-style header array is accepted', () => {
  const v = file.vectors.find((x) => x.name === 'test_event');
  const now = new Date(v.now);
  assert.throws(() => verifyWebhook(JSON.parse(v.body), v.signature, { secret: file.secret, now }), (e) => e.code === 'WEBHOOK_SIGNATURE_INVALID');
  assert.equal(verifyWebhook(v.body, [v.signature], { secret: file.secret, now }).type, 'webhook.test');
  assert.equal(verifyWebhook(new TextEncoder().encode(v.body), v.signature, { secret: file.secret, now }).type, 'webhook.test');
});
