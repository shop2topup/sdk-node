// Webhook receiver with plain node:http (no framework). Needs: npm install @shop2topup/sdk
//
//   SHOP2TOPUP_WEBHOOK_SECRET=<secret from the panel> node examples/node-http-webhook.mjs
//
// What arrives (GUIDE.md §8): POST, Content-Type: application/json,
//   X-Shop2Topup-Signature: sha256=<hex HMAC-SHA256 of the raw body>, X-Shop2Topup-Event: order.completed,
//   body {"event":"order.completed","timestamp":"…","data":{"order_id":"…","status":"completed",…}}
// and, once when you save the URL in the panel, an UNSIGNED setup check (X-Shop2Topup-Event: webhook.test,
// no signature header, body {"event":"webhook.test","timestamp":"…"}).
// The signature covers the RAW body bytes: collect them from the request stream and verify those bytes.

import { createServer } from 'node:http';
import { verifyWebhook, Shop2TopupError } from '@shop2topup/sdk';

const secret = process.env.SHOP2TOPUP_WEBHOOK_SECRET;
const MAX_BODY = 1024 * 1024; // a webhook body is a few kB; refuse anything huge

const server = createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/webhooks/shop2topup') {
    res.writeHead(404).end();
    return;
  }

  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY) {
      res.writeHead(413).end();
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });

  req.on('end', async () => {
    if (size > MAX_BODY) return;

    // Setup check: when you save the webhook URL in your panel, we first send an unsigned check (header
    // X-Shop2Topup-Event: webhook.test, body {"event":"webhook.test","timestamp":"…"}, no signature header).
    // Answer it with any 2xx within 10 s and do nothing else, or the panel refuses the URL. The webhook
    // secret is created only after this check passes. Every other message is signed: verify it.
    if (req.headers['x-shop2topup-event'] === 'webhook.test' && !req.headers['x-shop2topup-signature']) {
      res.writeHead(200).end('ok');
      return;
    }

    const raw = Buffer.concat(chunks); // the exact bytes that were signed: never JSON.parse + stringify them
    let event;
    try {
      // Node lower-cases header names: req.headers['x-shop2topup-signature'].
      event = verifyWebhook(raw, req.headers['x-shop2topup-signature'], { secret });
    } catch (err) {
      if (err instanceof Shop2TopupError) {
        res.writeHead(400, { 'Content-Type': 'text/plain' }).end(err.code);
        return;
      }
      res.writeHead(500).end();
      return;
    }

    if (event.type === 'webhook.test') {
      // The panel's signed "Test" send (verified above).
      console.log('test webhook:', event.message);
      res.writeHead(200).end('ok');
      return;
    }

    // 1) save the new status (one quick write, safe to run twice), 2) answer 2xx within 10 s, 3) only then
    // start slow work (emails, delivery). A 2xx ends the tries; an error answer makes us try again (3 tries
    // in all: now, +30 s, +1 min), so the same message can arrive more than once. A message still waiting
    // 1 h after it was queued is dropped: keep a scheduled orders.getMany for orders still pending.
    if (event.order) {
      // Top-ups: one message per unit delivered or refunded. Gift cards: one message when the order settles
      // (order.refunded also for partial, the delivered codes in event.order.codes). event.order.status is
      // the WHOLE order's status at that moment (a top-up's order.refunded can say pending while other
      // units run). Move your order forward only.
      try {
        await saveStatus(event.order.id, event.order.status, event.order.codes.map((c) => c.code));
      } catch (e) {
        console.error('saveStatus failed', e);
        res.writeHead(500).end();
        return;
      }
    }
    res.writeHead(200).end('ok');

    if (event.order) {
      notifyBuyer(event.order.id).catch((e) => console.error('notifyBuyer failed', e));
    }
  });
});

const FINAL = new Set(['completed', 'refunded', 'partial']);

async function saveStatus(orderId, status, codes) {
  // Your database update, quick, safe to run twice and forward-only:
  //   UPDATE orders SET status = $2 WHERE s2t_order_id = $1 AND status = 'pending'
  // The message can arrive before your orders.buy call returned: the row exists if you saved orderId first.
  if (!FINAL.has(status)) return;
  console.log(`order ${orderId} → ${status}`, codes.length ? `${codes.length} code(s)` : '');
}

async function notifyBuyer(orderId) {
  // Slow work after the answer: email the buyer, hand over the codes...
  console.log(`notify buyer of ${orderId}`);
}

server.listen(3000, () => console.log('listening on :3000'));
