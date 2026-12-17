# @shop2topup/sdk

[![npm](https://img.shields.io/npm/v/@shop2topup/sdk)](https://www.npmjs.com/package/@shop2topup/sdk) [![license: MIT](https://img.shields.io/badge/license-MIT-blue)](https://github.com/shop2topup/sdk-node/blob/main/LICENSE)

**Docs:** [Node.js SDK page](https://shop2topup.com/en/reseller-api/docs/sdk-node) · [Integration guide](https://shop2topup.com/en/reseller-api/docs/sdk-guide) · [FAQ](https://shop2topup.com/en/reseller-api/docs/sdk-faq) · [Build with AI](https://shop2topup.com/en/reseller-api/docs/build-with-ai) · [API reference](https://shop2topup.com/en/reseller-api/docs)

The official Node.js / TypeScript client for the **Shop2Topup Reseller API**: sell game top-ups and gift cards from your own shop.

- Zero runtime dependencies, Node 18+, ESM + CommonJS + TypeScript types.
- Safe buying: one order id per purchase, the same request on every retry, never charged twice.
- Price guard: you send the exact price you showed; a higher live price is refused, not charged.
- Polling that stays inside the API's rate limits, and webhook verification.

> Use it **server-side only**. The API key spends your wallet: never put it in a browser or a mobile app.

## Install

```bash
npm install @shop2topup/sdk
```

Set `SHOP2TOPUP_API_KEY=<keyId>.<secret>` (from the **API Access** page of your reseller panel). The SDK also reads `SHOP2TOPUP_BASE_URL`; without it, it talks to **production** (real orders, real money).

The full integration guide and the FAQ ship inside this package: [`GUIDE.md`](https://github.com/shop2topup/sdk-node/blob/main/GUIDE.md), [`FAQ.md`](https://github.com/shop2topup/sdk-node/blob/main/FAQ.md) (also in `node_modules/@shop2topup/sdk/`).

## Quick start

```js
import { Shop2Topup, newOrderId } from '@shop2topup/sdk';
const s2t = new Shop2Topup();                                      // reads SHOP2TOPUP_API_KEY

const [game] = await s2t.catalog.games();                          // Free Fire, PUBG Mobile, ...
const [category] = await s2t.catalog.categories({ gameId: game.id });
const [pack] = await s2t.catalog.packs({ categoryId: category.id });
const fields = await s2t.catalog.fields(category.id);              // e.g. [{ name: 'player_id', type: 'text' }]
const player = await s2t.players.check({ packId: pack.id, playerId: '123456789' });   // show player.playerName
const { price } = await s2t.catalog.price(pack.id);                // "0.950000": show this to your buyer

const orderId = newOrderId();                                      // save it in your database FIRST
const order = await s2t.orders.buy({ orderId, packId: pack.id, quantity: 1, expectedPrice: price, fields: { player_id: '123456789' } });
const final = await s2t.orders.wait(order.id, { timeout: 120 });   // completed | refunded | partial
```

Gift cards (`pack.type === 'voucher'`) need no player: skip `players.check` and send `fields: {}` (`catalog.fields` returns `[]` for their category).

**Codes.** When an order is `completed`, all its codes are in `order.codes`. On `partial`, gift cards from stock have their delivered codes in `order.codes`; packs delivered per unit (top-ups, and some gift-card packs) have them in each unit's `codes` (`order.units[i].codes`). Collect from both; do not decide from the pack type.

`catalog.find('free fire', { type: 'topup' })` searches games, categories and packs at once (case- and accent-insensitive). The lists are loaded once and kept 5 minutes, so searches and category pages cost no API call: make one client and reuse it.

## Words

| SDK | API | Example |
|---|---|---|
| game | big category | Mobile Games, Free Fire |
| category | category | "Free Fire Diamonds (Global)" |
| pack | subcategory (`item_id`) | "FF 100 Diamonds" |
| fields | requirements | `player_id`, `zone_id`, `server` |
| order | order (`order_id`, your UUID) | |
| unit | sub-transaction | one of the `quantity` deliveries |

## Money

Money is always a **six-decimal string** (`"0.950000"`), never a float. Store it as text or a decimal column; do math with a decimal library or integer micro-units. Pass `expectedPrice` exactly as you got it from `catalog.price()`.

Pack lists send a number; the SDK formats it to six decimals, but it is a browsing guide: `catalog.price(packId)` is the exact value to show at checkout and to send as `expectedPrice`. When an account's prices are locked (never reloaded, first 7 days over), packs come back with `price: null` and `pricesLocked: true`, and `catalog.price()` throws `RELOAD_REQUIRED`.

## Buying safely

- `orders.buy` **requires** `expectedPrice`. The SDK never looks the price up for you: the guard only works with the price your buyer saw.
- Make the order id with `newOrderId()` and save it with your own order **before** calling `buy`. If the network drops, call `buy` again with the same `orderId`: the server refuses a second order with that id, and the SDK returns the existing one with `order.alreadyExisted === true`.
- The SDK retries network errors, timeouts and 5xx answers itself, and waits through a server `retryAfter` up to `maxRetryWait` (30 s): a short rate limit, `PLAYER_BUSY`, a `409 PRICING_UPDATING`. A longer wait (a `503 PLAYER_CHECK_UNAVAILABLE` asking for 60 s, the daily player-check quota) is thrown at once. At most 2 retries, the same body each time.
- **When may I use a new `orderId`?** Retrying with the same `orderId` is always safe. Make a new one only when `err.orderMayExist` is `false` (the server refused with a 4xx such as `INSUFFICIENT_BALANCE`, or the SDK refused before sending). When it is `true` (network error, `TIMEOUT`, a 5xx, `CHECK_ORDER`), keep the id and call `buy` again later, or `orders.get(orderId)`.
- **Crash recovery.** `orderMayExist` speaks only for the call that raised it. After a crash or a restart, resume with the saved order id: read it first (`orders.get(savedId)`). Found: that is your order. `ORDER_NOT_FOUND`: call `buy` again with the same saved id. Never switch to a new id for that purchase just because a resumed call was refused (`PRICE_INCREASED`, `OUT_OF_STOCK`…): such a refusal does not prove the earlier attempt made no order.
- `buy` returns at once (normally `pending`).

## Waiting

`orders.wait(id)` checks after 2 s (`firstPollDelay`), then every 20 s (`pollInterval`; the API allows 3 checks a minute per order). Its last read happens when the `timeout` comes, so it can return (or throw `WAIT_TIMEOUT`) up to that one read's own duration after `timeout`.

A top-up that fails at the supplier stays `pending` until it is refunded automatically; this can take from under an hour to several hours. There is no "failed" status: money is either delivered or back in your wallet. So do not hold a buyer's page that long:

1. After `buy`, `await s2t.orders.wait(order.id, { timeout: 120 })` while the buyer is on the page: most orders finish here.
2. On `WAIT_TIMEOUT` (`err.order` = last seen order) tell the buyer "processing" and keep the order `pending` in your database.
3. A webhook updates it when it finishes (top-ups and gift cards).
4. A scheduled job (every few minutes) calls `orders.getMany(ids)` for orders still `pending`: this catches webhooks that were lost while your server was down. `getMany` takes any number of ids: 50 per call, and between its calls it sleeps through the 2-calls-a-minute limit.

`orders.waitMany(ids)` polls up to 50 orders per call (first after 2 s, then every 30 s) and never throws on timeout.

## Errors

Every failure is a `Shop2TopupError`. Act on `err.action`; never parse `err.message`.

```js
import { Shop2TopupError } from '@shop2topup/sdk';

try {
  await s2t.orders.buy({ orderId, packId, quantity: 1, expectedPrice, fields });
} catch (err) {
  if (!(err instanceof Shop2TopupError)) throw err;
  switch (err.action) {
    case 'FIX_INPUT':       /* bad input: err.code, err.details.field; INVALID_API_KEY / MISSING_API_KEY (401): the key is wrong or was replaced */ break;
    case 'TOP_UP':          /* wallet too low, or prices locked */ break;
    case 'CHOOSE_OTHER':    /* this pack cannot go to this player (err.details.player_region) */ break;
    case 'RETRY_SOON':
    case 'RETRY_LATER':     /* try again later (err.retryAfter seconds); same orderId */ break;
    case 'CHECK_ORDER':     /* read the order: s2t.orders.get(err.orderId) */ break;
    default:                /* CONTACT_SUPPORT: show err.code to support */
  }
  // A new orderId only when err.orderMayExist === false, and never for a resumed purchase (see Crash recovery).
}
```

Fields: `code`, `message`, `action` (also `NONE`, or a newer value passed through unchanged), `retryable`, `retryAfter` (seconds or null), `status` (HTTP; 0 when no answer came back or the SDK refused before sending), `details` (always an object), `orderId`, `order` (on `WAIT_TIMEOUT`), `orderMayExist`, `raw`. Helpers: `err.is('OUT_OF_STOCK')`, `isInsufficientBalance()`, `isPlayerNotFound()`, `isOutOfStock()`, `isPriceIncreased()` (+ `err.currentPrice`, `err.expectedPrice`), `isRateLimited()`. Every code is exported as `ErrorCode.*`.

- `OUT_OF_STOCK`: not enough stock for this quantity right now (there may be fewer); try fewer, later, or another pack. `INSUFFICIENT_STOCK` (some packs only): fewer left than asked, `err.availableQuantity` says how many.
- `PRICE_INCREASED`: `err.currentPrice` is the new price when your account can see prices; it is `null` when it cannot (prices locked).
- Action `SIGN_IN` is not sent by the API today: a wrong or revoked key is `INVALID_API_KEY` (HTTP 401, action `FIX_INPUT`).
- `players.check` never creates an order: ignore `orderMayExist` there. Its daily quota is per account and pack (the 429 gives the limit and the reset time).

## Webhooks

We `POST` JSON `{"event", "timestamp", "data"}` to your URL with the headers `X-Shop2Topup-Signature: sha256=<hex HMAC-SHA256 of the raw body>` and `X-Shop2Topup-Event` (exact example in [`GUIDE.md`](https://github.com/shop2topup/sdk-node/blob/main/GUIDE.md) §8). `verifyWebhook` checks the signature and returns `event.type`, `event.sentAt` and `event.order` (the `Order` model; `null` for `webhook.test`).

**Setup check.** When you save the webhook URL in your panel, we first send an unsigned check: a POST with the header `X-Shop2Topup-Event: webhook.test`, the body `{"event":"webhook.test","timestamp":"…"}` and no signature header. Answer it with any 2xx within 10 seconds and do nothing else, or the panel refuses the URL. The webhook secret is created only after this check passes, and every new save makes a new secret. Every other message is signed: verify it.

**Retries.** A delivery that does not get a 2xx within 10 seconds (network error, timeout, any other status, a redirect) is sent again 30 seconds later and then 1 minute after that: 3 tries in all. Each try carries the order's current status, a fresh timestamp and a new signature. A message still waiting 1 hour after it was queued is dropped. So the same message can arrive more than once (keep your handler safe to run twice), and when your server is down for more than a few minutes the message is lost: keep the scheduled `getMany` for orders still pending.

**Save before 2xx.** Save the new status first (one quick write, safe to run twice), then answer 2xx within 10 seconds, then do slow work (emails, delivery to your buyer). A 2xx ends the tries; an error answer makes us try again.

Express:

```js
import express from 'express';
import { verifyWebhook } from '@shop2topup/sdk';

app.post('/webhooks/shop2topup', express.raw({ type: '*/*' }), async (req, res) => {
  // Setup check: unsigned webhook.test when you save the URL in the panel. Answer 2xx, nothing else.
  if (req.get('X-Shop2Topup-Event') === 'webhook.test' && !req.get('X-Shop2Topup-Signature')) return res.sendStatus(200);
  const event = verifyWebhook(req.body, req.get('X-Shop2Topup-Signature'), { secret: process.env.SHOP2TOPUP_WEBHOOK_SECRET });
  if (event.order) await saveStatus(event.order.id, event.order.status);   // 1. quick save (null for webhook.test)
  res.sendStatus(200);                                                      // 2. answer
  if (event.order) notifyBuyer(event.order.id).catch(console.error);       // 3. slow work after
});
```

Plain `node:http` (collect the raw bytes from the request stream):

```js
import { createServer } from 'node:http';
import { verifyWebhook } from '@shop2topup/sdk';

createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    // Setup check: unsigned webhook.test when you save the URL in the panel. Answer 2xx, nothing else.
    if (req.headers['x-shop2topup-event'] === 'webhook.test' && !req.headers['x-shop2topup-signature']) return res.writeHead(200).end('ok');
    let event;
    try {
      event = verifyWebhook(Buffer.concat(chunks), req.headers['x-shop2topup-signature'], { secret: process.env.SHOP2TOPUP_WEBHOOK_SECRET });
    } catch (err) {
      return res.writeHead(400).end(err.code);
    }
    if (event.order) await saveStatus(event.order.id, event.order.status);  // 1. quick save
    res.writeHead(200).end('ok');                                           // 2. answer
    if (event.order) notifyBuyer(event.order.id).catch(console.error);     // 3. slow work after
  });
}).listen(3000);
```

- Verify the **raw body** (`express.raw`, `req.arrayBuffer()`, the request stream's bytes), never a re-serialised `JSON.parse` result.
- **Events.** Top-up orders: one message per unit delivered (`order.completed`) or refunded (`order.refunded`); `order.refunded` with `event.order.status` `pending` (other units still running) is normal. Gift-card orders: one message when the order settles: `order.completed` when every code is delivered, `order.refunded` when it is refunded or partly delivered (status `partial`, the delivered codes in `event.order.codes`). Always update your order from `event.order.status` (the whole order's status), forward only (`pending` → final), safe to run twice. A message can arrive before your `buy` call returned.
- Events older or newer than 5 minutes are refused (`tolerance`, seconds). To replay a recorded message **in a test**, pass `tolerance: 0` or `now:` the message's own time; never in production.
- With a client, `s2t.webhooks.verify(...)` uses its `webhookSecret` option.
- A message can be lost (your server down for more than a few minutes): keep the scheduled `orders.getMany` (see Waiting).

## Options

```js
new Shop2Topup({
  apiKey,              // default env SHOP2TOPUP_API_KEY
  baseUrl,             // default env SHOP2TOPUP_BASE_URL, else https://shop2topup.com/api/endpoints/v1
  timeout: 30,         // seconds per HTTP attempt
  maxRetries: 2,       // extra attempts after the first
  maxRetryWait: 30,    // longest server retry_after (seconds) the SDK sleeps through itself
  catalogCache: 300,   // seconds games / categories / packs / find reuse a loaded list; 0 = always ask the API
  webhookSecret,       // for s2t.webhooks.verify
  userAgent,           // appended to the SDK's User-Agent
  fetch, clock, sleep, // injectable for tests
});
```

All durations in this SDK are **seconds**, except the test hooks `clock` (epoch ms) and `sleep` (ms).

## More

- Integration guide: [`GUIDE.md`](https://github.com/shop2topup/sdk-node/blob/main/GUIDE.md); FAQ: [`FAQ.md`](https://github.com/shop2topup/sdk-node/blob/main/FAQ.md) (both in this package)
- For AI coding tools: [`AGENTS.md`](https://github.com/shop2topup/sdk-node/blob/main/AGENTS.md), [`llms.txt`](https://github.com/shop2topup/sdk-node/blob/main/llms.txt)
- Examples: [`examples/`](https://github.com/shop2topup/sdk-node/blob/main/examples/) (quick start, Express webhook, plain `node:http` webhook, Next.js route)
- Docs website: https://shop2topup.com/en/reseller-api/docs/sdks (all four SDKs, the guide, the FAQ, Build with AI)
- API reference: https://shop2topup.com/en/reseller-api/docs

License: MIT (this SDK). The Shop2Topup API itself is governed by the Shop2Topup Terms of Service.
