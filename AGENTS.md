# AGENTS.md — @shop2topup/sdk (Node.js / TypeScript)

Instructions for AI coding tools that write code with this SDK. Follow every rule; each one prevents a real loss. The flow and every rule in full: [`GUIDE.md`](GUIDE.md) (shipped in this package); short answers: [`FAQ.md`](FAQ.md).

## Rules

1. **The key stays on the server.** Read it from the environment (`SHOP2TOPUP_API_KEY`); never hard-code it, never send it to a browser, mobile app or log. `new Shop2Topup()` reads the env var itself, and `SHOP2TOPUP_BASE_URL` too. Without `SHOP2TOPUP_BASE_URL` the SDK talks to **production**: real orders, real money.
2. **Money is a string.** Prices, balances and charges are six-decimal strings (`"0.950000"`). Never `parseFloat`, `Number(...)` or `+price` them. Store as text / `NUMERIC(18,6)`; compute with integer micro-units or a decimal library.
3. **Store your order id before `buy`.** `const orderId = newOrderId()`, save it with your own order row, then `orders.buy({ orderId, ... })`. On a timeout or any doubt, call `buy` again with the **same** `orderId`: it can never charge twice and returns the existing order (`alreadyExisted: true`). After a crash or a restart, resume with the saved order id: read it first (`orders.get(savedId)`). Found: that is your order. `ORDER_NOT_FOUND`: call `buy` again with the same saved id.
4. **A new `orderId` only when `err.orderMayExist` is `false`.** Retrying with the same `orderId` is always safe. `orderMayExist` is `true` for a network error, `TIMEOUT`, `UNEXPECTED_RESPONSE`, any 5xx, `DUPLICATE_ORDER` and action `CHECK_ORDER`: keep the id and call `buy` again later (or `orders.get(orderId)`). It is `false` when the server refused with a 4xx (`INSUFFICIENT_BALANCE`, `PLAYER_NOT_FOUND`, `OUT_OF_STOCK`, ...) or the SDK refused before sending: this call made no order. `orderMayExist` speaks only for the call that raised it. Never switch to a new id for a purchase just because a resumed call was refused (`PRICE_INCREASED`, `OUT_OF_STOCK`…): such a refusal does not prove the earlier attempt made no order. A buyer buying the same pack again is a new purchase with a new id.
5. **`expectedPrice` = `catalog.price(packId).price`, the exact string you showed.** Call `catalog.price` when you show the pack at checkout, keep that string with the cart line, send it unchanged. `pack.price` from the list is a browsing guide, not the value to send. Never fetch a fresh price just before `buy` to fill it (that defeats the guard). `PRICE_INCREASED` means: show the new price (`err.currentPrice`; `null` when the account cannot see prices, e.g. prices locked) and ask again.
6. **Render fields from `catalog.fields(categoryId)`.** Never hard-code `player_id`/`zone_id` per game. Send `fields` keyed by `field.name`; for select types offer only `field.options`. A category that needs no input (every gift card) returns `[]`.
7. **Gift cards (`pack.type === 'voucher'`): skip `players.check` and send `fields: {}`** (unless `catalog.fields` lists something). **Codes:** when an order is `completed`, all its codes are in `order.codes`. On `partial`, gift cards from stock have their delivered codes in `order.codes`; packs delivered per unit (top-ups, and some gift-card packs) have them in each unit's `codes`. Collect from both; do not decide from the pack type.
8. **Top-ups: show the player name before payment** (`players.check(...).playerName`) when `needed` is true. `needed: false` is a pass, not an error. `PLAYER_CHECK_UNAVAILABLE` does NOT mean the id is wrong. `buy` checks the player itself; `players.check` is for the buyer's confirmation. It never creates an order: ignore `orderMayExist` on its errors. Its daily quota is per account and pack.
9. **Waiting pattern.** After `buy`, `orders.wait(order.id, { timeout: 120 })` while the buyer is on the page (first check after 2 s, then every 20 s). `wait` makes its last read when the timeout comes, so it can end up to that one read's duration after `timeout`. On `WAIT_TIMEOUT` show "processing" and keep the order `pending` in your database: a **webhook** (top-ups and gift cards) updates it, and a **scheduled job** (every few minutes) calls `orders.getMany` for orders still `pending` (catches webhooks lost while your server was down; `getMany` takes any number of ids and sleeps through the batch limit between its calls). Never poll faster than the SDK: 3 reads a minute per order, 2 batch or list calls a minute. Do not wrap SDK calls in your own retry loop: the SDK already retries what is safe.
10. **A failed top-up stays `pending` until refunded.** A top-up that fails at the supplier stays `pending` until it is refunded automatically; this can take from under an hour to several hours. There is no "failed" status: money is either delivered or back in your wallet. `pending` is not failure, `WAIT_TIMEOUT` is not failure: the order still exists; check it later.
11. **Verify webhooks on the raw body.** `express.raw(...)`, `await req.arrayBuffer()` or the bytes collected from a `node:http` request stream; never `express.json()` / `req.json()` before `verifyWebhook`. **Setup check:** when the webhook URL is saved in the panel, we first send an unsigned check (header `X-Shop2Topup-Event: webhook.test`, body `{"event":"webhook.test","timestamp":"…"}`, no signature header): answer it with any 2xx within 10 s and do nothing else, or the panel refuses the URL (the secret is created only after this check passes; every new save makes a new secret). Every other message is signed: verify it. **Save before 2xx:** save the new status first (one quick write, safe to run twice), then answer 2xx within 10 s, then do slow work (emails, delivery). A 2xx ends the tries; an error answer makes us try again. **Retries:** a delivery without a 2xx within 10 s is sent again 30 s later and then 1 minute after that (3 tries in all, each with the order's current status, a fresh timestamp and a new signature); a message still waiting 1 hour after it was queued is dropped. So the same message can arrive more than once, and a message can be lost: keep the scheduled `orders.getMany`. **Events:** top-up orders send one message per unit delivered (`order.completed`) or refunded (`order.refunded`); gift-card orders send one message when the order settles (`order.completed` when every code is delivered, `order.refunded` when it is refunded or partly delivered: status `partial`, the delivered codes in `event.order.codes`). Always update your order from `event.order.status` (the whole order's status), forward only (`pending` → final). A message can arrive before `buy` returned.
12. **`tolerance: 0` / `now` only to replay recorded messages in tests.** Production keeps the default 5 minutes.
13. **Branch on `err.action` (or `err.code`), never on `err.message`.** Unknown codes still carry a valid `action`; `NONE` means nothing to do. `SIGN_IN` is not sent by the API today: a wrong or revoked key is `INVALID_API_KEY` (HTTP 401, action `FIX_INPUT`).
14. All durations in options are **seconds** (`timeout`, `firstPollDelay`, `pollInterval`, `maxRetryWait`, `tolerance`); `err.retryAfter` is seconds.

## Methods

```ts
import { Shop2Topup, Shop2TopupError, ErrorCode, verifyWebhook, newOrderId } from '@shop2topup/sdk';

new Shop2Topup(options?: {
  apiKey?: string; baseUrl?: string; timeout?: number; maxRetries?: number; maxRetryWait?: number; catalogCache?: number;
  webhookSecret?: string; userAgent?: string; fetch?: FetchLike; clock?: () => number; sleep?: (ms: number) => Promise<void>;
})
Shop2Topup.newOrderId(): string                     // same as newOrderId(): crypto.randomUUID()

s2t.account.get(): Promise<Account>                 // { email, balance: Money }

s2t.catalog.games({ locale?, withImages? }?): Promise<Game[]>
s2t.catalog.categories({ gameId?, locale?, withImages? }?): Promise<Category[]>   // .regionNote = who can order (match the player before picking); locale has no effect here today
s2t.catalog.packs({ categoryId?, locale?, withImages? }?): Promise<Pack[]>        // withImages and locale have no effect today: imageUrl null, descriptions not translated
s2t.catalog.price(packId: number): Promise<PackPrice>          // .price is the exact Money to show + send as expectedPrice
s2t.catalog.fields(categoryId: number): Promise<Field[]>       // [] when the category needs no input (gift cards)
s2t.catalog.find(text: string, { type?: 'topup' | 'voucher' }?): Promise<Pack[]>
// games, categories, packs, find: lists kept 5 min (catalogCache, seconds), so call them freely with ONE client per process; price is always live

s2t.players.check({ packId, playerId, fields? }): Promise<PlayerCheck>   // top-ups: { needed, playerId, playerName, region, zoneId }

s2t.orders.buy({ packId, quantity = 1, expectedPrice, fields, orderId? }): Promise<Order>
s2t.orders.get(orderId: string): Promise<Order>
s2t.orders.getMany(orderIds: string[]): Promise<{ orders: Order[]; notFound: string[] }>   // any number of ids: 50 per call; a 429 between calls is slept through
s2t.orders.list({ status?, from?, to?, page?, limit? }?): Promise<{ orders, page, limit, total, totalPages }>   // rows without an order id (prepaid codes) left out; total is the server's
s2t.orders.listAll(filters?): AsyncGenerator<Order>          // for await (const o of s2t.orders.listAll({ status: 'completed' }))
s2t.orders.wait(orderId, { timeout = 600, firstPollDelay = 2, pollInterval = 20, onUpdate? }?): Promise<Order>   // throws WAIT_TIMEOUT (err.order); may end one read after timeout
s2t.orders.waitMany(orderIds, { timeout = 600, firstPollDelay = 2, pollInterval = 30, onUpdate? }?):
  Promise<{ finished: Order[]; pending: Order[]; notFound: string[]; unchecked: string[] }>   // never throws on timeout

s2t.webhooks.verify(rawBody, signatureHeader, { secret?, tolerance = 300, now? }?): WebhookEvent
verifyWebhook(rawBody, signatureHeader, { secret, tolerance = 300, now? }): WebhookEvent       // no client needed
```

Models (every one also has `raw`, the server object):

- `Pack { id, name, description, imageUrl, categoryId, categoryName, type: 'topup'|'voucher', inStock, price: Money|null, pricesLocked }`
- `PackPrice { packId, packName, price, listPrice, discount, inStock, at }`
- `Field { name, type: 'text'|'number'|'single_select'|'multi_select', placeholder, options: string[] }`
- `Order { id, status: 'pending'|'completed'|'refunded'|'partial', isFinished, playerId, playerName, packName, quantity, charged, currency, createdAt, finishedAt, codes: Code[], units: Unit[], summary: {total, completed, pending, refunded} | null, alreadyExisted }` — gift cards from stock have no units (`units` empty, `summary` null); packs delivered per unit (top-ups, some gift-card packs) have units. `charged` stays the amount charged at creation, also after a refund. Refunded on `partial`: for orders with units, the sum of `amount` of the units with status `refunded`; gift-card orders without units: the codes not delivered (`quantity` minus delivered codes) were refunded to your wallet, no itemised amount.
- `Code { code, serial, expiresAt }` — gift-card codes are cash: store encrypted, show only to the buyer.
- `Unit { n, status, playerId, playerName, amount, createdAt, finishedAt, codes }`
- `WebhookEvent { type, sentAt, order: Order|null, message, raw }` — `type` is `order.completed`, `order.refunded` (a top-up unit, or a settled gift-card order) or `webhook.test`; `order` is null for `webhook.test`.

Errors: `Shop2TopupError { code, message, action, retryable, retryAfter, status, details, availableQuantity, orderId, order, orderMayExist, raw }` with `is(code)`, `isInsufficientBalance()`, `isPlayerNotFound()`, `isOutOfStock()`, `isPriceIncreased()` (`currentPrice`, `expectedPrice`), `isRateLimited()`. `status` is the HTTP status, 0 when no answer came back (network) or the SDK refused before sending. Actions: `FIX_INPUT`, `RETRY_SOON`, `RETRY_LATER`, `TOP_UP`, `CHOOSE_OTHER`, `CONTACT_SUPPORT`, `CHECK_ORDER`, `SIGN_IN` (not sent by the API today), `NONE`, or a newer value passed through unchanged.

Common codes: `INSUFFICIENT_BALANCE` (TOP_UP) · `PRICE_INCREASED` (FIX_INPUT) · `OUT_OF_STOCK` (not enough stock for this quantity right now, there may be fewer: try fewer, later, or another pack) / `INSUFFICIENT_STOCK` (some packs only: fewer left than asked, `err.availableQuantity` says how many) · `INVALID_API_KEY` / `MISSING_API_KEY` (401, FIX_INPUT: the key is wrong or was replaced) · `PLAYER_NOT_FOUND` · `REGION_MISMATCH` (CHOOSE_OTHER, `details.player_region`) · `MISSING_REQUIRED_FIELD` (`details.field`) · `RELOAD_REQUIRED` (TOP_UP, prices locked) · `PLAYER_CHECK_UNAVAILABLE` (retry later; the id was not rejected) · `RATE_LIMIT_EXCEEDED` · `WAIT_TIMEOUT` (CHECK_ORDER) · `NO_REQUIREMENTS_FOUND` (NONE; `catalog.fields` returns `[]` for it) · SDK-made: `CONNECTION_ERROR`, `TIMEOUT`, `UNEXPECTED_RESPONSE`, `MISSING_EXPECTED_PRICE`, `INVALID_UUID_FORMAT`, `INVALID_QUANTITY`, `INVALID_API_KEY_FORMAT`, `WEBHOOK_*`.

## Webhook messages

```
POST /your/webhook/path
Content-Type: application/json
X-Shop2Topup-Signature: sha256=<64 hex chars: HMAC-SHA256 of the raw body with your webhook secret>
X-Shop2Topup-Event: order.completed
User-Agent: shop2topup-webhook/1.0

{"event":"order.completed","timestamp":"2026-12-02T10:00:00.000Z","data":{"order_id":"0b6f3c2e-…","status":"completed","player_id":"123456789","player_name":"PlayerOne","subcategory_name":"FF 100 Diamonds","quantity":1,"charged_amount":"0.950000","currency":"USD","created_at":"…","completed_at":"…","sub_transaction_summary":{"total":1,"completed":1,"pending":0,"refunded":0,"failed":0,"retrying":0,"processing":0}}}
```

The summary's `failed`, `retrying` and `processing` counts are old fields (always 0); `event.order.summary` keeps `total`, `completed`, `pending`, `refunded`, and `raw` keeps everything. Gift-card orders carry no summary; their delivered codes are in `data.vouchers` (`event.order.codes`).

The setup check sent when the URL is saved in the panel has no signature header and no `data`:

```
POST /your/webhook/path
Content-Type: application/json
X-Shop2Topup-Event: webhook.test

{"event":"webhook.test","timestamp":"2026-12-02T10:00:00.000Z"}
```

Header names are case-insensitive (Node lower-cases them: `req.headers['x-shop2topup-signature']`). `verifyWebhook` maps `data` to `event.order` (the same `Order` model as `orders.get`, without `units`): use `event.order.id` and `event.order.status`, not `data.order_id` by hand.

## Recipes

### Express webhook receiver

```js
import express from 'express';
import { verifyWebhook, Shop2TopupError } from '@shop2topup/sdk';

const app = express();
app.post('/webhooks/shop2topup', express.raw({ type: '*/*' }), async (req, res) => {
  // Setup check (unsigned webhook.test when the URL is saved in the panel): 2xx, nothing else.
  if (req.get('X-Shop2Topup-Event') === 'webhook.test' && !req.get('X-Shop2Topup-Signature')) return res.sendStatus(200);
  let event;
  try {
    event = verifyWebhook(req.body, req.get('X-Shop2Topup-Signature'), { secret: process.env.SHOP2TOPUP_WEBHOOK_SECRET });
  } catch (err) {
    if (err instanceof Shop2TopupError) return res.status(400).send(err.code);
    throw err;
  }
  if (event.order) await db.moveForward(event.order.id, event.order.status);   // 1. quick save: idempotent, pending → final only
  res.sendStatus(200);                                                          // 2. answer within 10 s (an error answer is tried again)
  if (event.order) queueBuyerEmail(event.order.id);                            // 3. slow work only after answering
});
app.use(express.json()); // other routes may parse JSON; register it AFTER the webhook route
```

### Plain `node:http` webhook receiver (no framework)

```js
import { createServer } from 'node:http';
import { verifyWebhook, Shop2TopupError } from '@shop2topup/sdk';

createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/webhooks/shop2topup') return res.writeHead(404).end();
  const chunks = [];
  req.on('data', (c) => chunks.push(c));                       // collect the RAW bytes
  req.on('end', async () => {
    // Setup check (unsigned webhook.test when the URL is saved in the panel): 2xx, nothing else.
    if (req.headers['x-shop2topup-event'] === 'webhook.test' && !req.headers['x-shop2topup-signature']) return res.writeHead(200).end('ok');
    let event;
    try {
      event = verifyWebhook(Buffer.concat(chunks), req.headers['x-shop2topup-signature'],
                            { secret: process.env.SHOP2TOPUP_WEBHOOK_SECRET });
    } catch (err) {
      return res.writeHead(err instanceof Shop2TopupError ? 400 : 500).end();
    }
    if (event.order) await db.moveForward(event.order.id, event.order.status);   // 1. quick save
    res.writeHead(200).end('ok');                              // 2. answer within 10 s
    if (event.order) queueBuyerEmail(event.order.id);          // 3. slow work only after answering
  });
}).listen(3000);
```

Full file with a body-size limit: [`examples/node-http-webhook.mjs`](examples/node-http-webhook.mjs).

### Next.js App Router route (`app/api/webhooks/shop2topup/route.ts`)

```ts
import { verifyWebhook, Shop2TopupError } from '@shop2topup/sdk';
export const runtime = 'nodejs';

export async function POST(req: Request) {
  // Setup check (unsigned webhook.test when the URL is saved in the panel): 2xx, nothing else.
  if (req.headers.get('x-shop2topup-event') === 'webhook.test' && !req.headers.get('x-shop2topup-signature')) return new Response('ok');
  const raw = Buffer.from(await req.arrayBuffer());
  try {
    const event = verifyWebhook(raw, req.headers.get('x-shop2topup-signature'), { secret: process.env.SHOP2TOPUP_WEBHOOK_SECRET });
    if (event.order) await saveStatus(event.order.id, event.order.status);   // 1. quick save, then 2. answer
    return new Response('ok');                                               // 3. slow work: after() or a queue
  } catch (err) {
    if (err instanceof Shop2TopupError) return new Response(err.code, { status: 400 });
    throw err;
  }
}
```

### Testing a handler with a recorded (old) message

```js
// Test code only: a recorded message is older than 5 minutes, so turn the age check off or pin `now`.
const event = verifyWebhook(recordedBody, recordedSignature, { secret, tolerance: 0 });
const same = verifyWebhook(recordedBody, recordedSignature, { secret, now: Date.parse(recordedTimestamp) });
```

### Checkout: buy, then wait briefly

```js
import { Shop2Topup, Shop2TopupError, newOrderId } from '@shop2topup/sdk';
const s2t = new Shop2Topup();

// When the buyer pays: you already stored pack.id, the catalog.price string you showed and the fields.
export async function fulfil(shopOrder) {
  let order = null;
  if (!shopOrder.s2tOrderId) {
    shopOrder.s2tOrderId = newOrderId();
    await db.save(shopOrder);                       // persist BEFORE buying
  } else {
    // A resumed run (crash, restart, job retry): read the saved id first. Found: that is the order.
    try {
      order = await s2t.orders.get(shopOrder.s2tOrderId);
    } catch (err) {
      if (!(err instanceof Shop2TopupError) || err.code !== 'ORDER_NOT_FOUND') throw err;   // ORDER_NOT_FOUND: buy with the SAME id
    }
  }
  try {
    order ??= await s2t.orders.buy({
      orderId: shopOrder.s2tOrderId,                // same id on every run of this job, never a new one for this purchase
      packId: shopOrder.packId,
      quantity: shopOrder.quantity,
      expectedPrice: shopOrder.shownPrice,          // "0.950000": catalog.price(packId).price, exactly what the buyer saw
      fields: shopOrder.fields,                     // { player_id: '123456789', ... }; {} for gift cards
    });
    const final = await s2t.orders.wait(order.id, { timeout: 120 });
    await db.setStatus(shopOrder.id, mapStatus(final.status), deliveredCodes(final));
  } catch (err) {
    if (!(err instanceof Shop2TopupError)) throw err;
    if (err.code === 'WAIT_TIMEOUT') return db.setStatus(shopOrder.id, 'processing');      // webhook + scheduled getMany finish it
    if (err.orderMayExist || err.retryable) throw err;                                     // job queue retries later with the SAME s2tOrderId
    // A refusal of THIS call (orderMayExist false). Keep s2tOrderId on the row: a refusal on a resumed id does not
    // prove an earlier attempt made no order, so never buy this purchase again under a new id.
    await db.setStatus(shopOrder.id, 'refused', [], err.code);
  }
}

// completed: every code is in order.codes. partial: packs delivered per unit have theirs in each unit's codes.
function deliveredCodes(order) {
  const all = [...order.codes, ...order.units.flatMap((u) => u.codes)].map((c) => c.code);
  return [...new Set(all)];
}
```

### Scheduled job: finish what is still pending

```js
// Every few minutes. getMany takes 50 ids per call and allows 2 calls a minute.
export async function reconcile() {
  const ids = await db.pendingS2tOrderIds({ limit: 100 });     // orders still 'processing' in your database
  if (ids.length === 0) return;
  const { orders } = await s2t.orders.getMany(ids);
  for (const o of orders) if (o.isFinished) await db.setStatus(o.id, mapStatus(o.status), deliveredCodes(o));
}
```

### Map order statuses to your shop

```js
function mapStatus(status) {
  switch (status) {
    case 'completed': return 'delivered';           // everything delivered (all codes in order.codes)
    case 'partial':   return 'partially_delivered'; // part refunded to your wallet: with units, the sum of amount of units
                                                    // with status 'refunded'; gift cards without units: the codes not
                                                    // delivered (quantity minus delivered codes). Refund the buyer for those.
    case 'refunded':  return 'refunded';            // nothing delivered, your wallet was refunded: refund the buyer
    case 'pending':   return 'processing';          // not finished; a failing top-up stays pending until its automatic
                                                    // refund (under an hour to several hours)
    default:          return 'processing';          // a newer status: treat as not finished
  }
}
```

### Show a pack with its live price and form

```js
const [{ price, inStock }, fields] = await Promise.all([s2t.catalog.price(pack.id), s2t.catalog.fields(pack.categoryId)]);
// fields is [] for gift cards. Render one input per field (select → field.options).
// Keep `price` (string) with the cart line: it is the expectedPrice.
```

More: [`GUIDE.md`](GUIDE.md), [`FAQ.md`](FAQ.md), [`README.md`](README.md), [`llms.txt`](llms.txt), [`examples/`](examples/).
