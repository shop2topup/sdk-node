# Changelog

## 1.1.0 — 2026-12-17

- `catalog.games / categories / packs / find` load each whole list once, keep it 5 minutes (new option `catalogCache`, seconds; 0 = off) and filter it on your side, because the API now allows 2 calls a minute per list. Calls that start together share one load; when a reload fails the old list is used for up to one hour. `pack.price` and `pack.inStock` in a list can be up to 5 minutes old; `catalog.price`, `catalog.fields`, `players` and `orders` are unchanged and always live. `raw` of a category or game may carry `image_url` without `withImages`.
- `Category.regionNote`: who can order from the category (countries, account or game edition, sign-in needs), in plain English, from the API's new `region_note`; `null` when none is written. Match your buyer to it before picking one of a game's categories.

## 1.0.0 — 2026-12-02

First release. Covers the 11 endpoints of the Shop2Topup Reseller API v1 (prepaid codes are not in this version).

- `new Shop2Topup({ apiKey })`: key from the option or `SHOP2TOPUP_API_KEY`, checked locally; never printed.
- `account.get()`; `catalog.games / categories / packs / price / fields / find`; `players.check`.
- `orders.buy` with a required `expectedPrice` price guard and a safe retry: one order id, the same body on every attempt, `DUPLICATE_ORDER` turned into the existing order (`alreadyExisted: true`).
- `orders.get / getMany / list / listAll / wait / waitMany`, polling inside the server's rate limits; the first check comes after `firstPollDelay` (default 2 s), then every `pollInterval`.
- `err.orderMayExist`: whether the failed call may have created an order (a new `orderId` is safe only when it is false).
- Uncertainty is sticky inside one `orders.buy` call: after an attempt with an unknown outcome (network error, timeout, unexpected answer, 5xx), a later refusal (`PRICE_INCREASED`, `OUT_OF_STOCK`, a player error, a long 429...) is checked with `orders.get`: the order found is returned with `alreadyExisted: true`; otherwise the refusal is thrown with `orderMayExist: true`. Every error from `buy` after the order id is made carries `orderId`.
- The configured `webhookSecret` is redacted from response text like the API key, only in what goes into an error (message, `details`, `raw`, the body snippet): a successful answer is parsed from the exact bytes, so an order id that happens to contain the secret comes back unchanged.
- `account.get()` without a readable `wallet` is `UNEXPECTED_RESPONSE`, never a zero balance.
- `wait` / `waitMany` stop (`WAIT_TIMEOUT` / the current result) when a server `Retry-After` reaches past the deadline, instead of reading once more at the deadline.
- `UNEXPECTED_RESPONSE` below HTTP 500 (an unclassified 4xx or any 3xx) is never retried, except a 429 with a `Retry-After` up to `maxRetryWait` (a proxy's rate limit: waited, then retried); any 3xx is `UNEXPECTED_RESPONSE` whatever its body, decided from the status before the body is read (a failed read of a 3xx body is not a retried network error).
- `catalog.fields` returns `[]` for a category that needs no input (`NO_REQUIREMENTS_FOUND`, action `NONE`).
- `orders.getMany` with more than 50 ids: the first call follows the normal retry rules; between later calls a 429 sleeps `retryAfter` (whatever its length) and sends the same ids again, like `listAll`, instead of throwing and dropping the orders already read (the batch endpoint allows 2 calls a minute).
- `orders.list` / `listAll` leave out rows without an order id (prepaid-code purchases, not orders); `total` and the page numbers stay the server's. `listAll` does not stop at a page whose rows were all left out.
- A transport error's `details.cause` goes through the same redactor as the message (API key, its secret part, the webhook secret).
- Every webhook receiver example and snippet answers the panel's unsigned setup check (`X-Shop2Topup-Event: webhook.test` without `X-Shop2Topup-Signature`) with 200 and does nothing else; everything else is verified as before. The docs describe webhook retries (3 tries, dropped after 1 h), gift-card webhooks, crash recovery with the saved order id, codes on `partial`, and refund timing.
- `GUIDE.md` and `FAQ.md` ship inside the package; plain `node:http` webhook example.
- `webhooks.verify` and the standalone `verifyWebhook` (raw-body HMAC, constant-time compare, timestamp tolerance).
- One error type, `Shop2TopupError`, with `code`, `action`, `retryable`, `retryAfter`, `details` and helpers; `ErrorCode` constants generated from the API's error catalog.
- `newOrderId()` / `Shop2Topup.newOrderId()`.
- Zero runtime dependencies; Node 18+; ESM, CommonJS and TypeScript types.
