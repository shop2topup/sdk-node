// Express webhook receiver. Needs: npm install express @shop2topup/sdk
//
//   SHOP2TOPUP_WEBHOOK_SECRET=<secret from the panel> node examples/express-webhook.mjs
//
// The signature covers the RAW body bytes: use express.raw() on this route, never express.json().

import express from 'express';
import { verifyWebhook, Shop2TopupError } from '@shop2topup/sdk';

const secret = process.env.SHOP2TOPUP_WEBHOOK_SECRET;
const app = express();

app.post('/webhooks/shop2topup', express.raw({ type: '*/*' }), async (req, res) => {
  // Setup check: when you save the webhook URL in your panel, we first send an unsigned check (header
  // X-Shop2Topup-Event: webhook.test, body {"event":"webhook.test","timestamp":"…"}, no signature header).
  // Answer it with any 2xx within 10 s and do nothing else, or the panel refuses the URL. The webhook
  // secret is created only after this check passes. Every other message is signed: verify it.
  if (req.get('X-Shop2Topup-Event') === 'webhook.test' && !req.get('X-Shop2Topup-Signature')) {
    return res.sendStatus(200);
  }

  let event;
  try {
    event = verifyWebhook(req.body, req.get('X-Shop2Topup-Signature'), { secret });
  } catch (err) {
    if (err instanceof Shop2TopupError) return res.status(400).send(err.code);
    throw err;
  }

  if (event.type === 'webhook.test') {
    // The panel's signed "Test" send (verified above).
    console.log('test webhook:', event.message);
    return res.sendStatus(200);
  }

  // 1) save the new status (one quick write, safe to run twice), 2) answer 2xx within 10 s, 3) only then
  // start slow work (emails, delivery to your buyer). A 2xx ends the tries; an error answer makes us try
  // again (3 tries in all: now, +30 s, +1 min; dropped 1 h after it was queued). So the same message can
  // arrive more than once.
  if (event.order) {
    // Top-ups: one message per unit delivered or refunded. Gift cards: one message when the order settles
    // (order.refunded also for partial; the delivered codes in event.order.codes).
    // event.order.status is the whole order's status (completed | refunded | partial | pending): forward only.
    try {
      await saveStatus(event.order.id, event.order.status, event.order.codes.map((c) => c.code));
    } catch (e) {
      console.error('saveStatus failed', e); // we try again; your scheduled orders.getMany catches up a lost one
      return res.sendStatus(500);
    }
  }
  res.sendStatus(200);

  if (event.order) {
    notifyBuyer(event.order.id).catch((e) => console.error('notifyBuyer failed', e));
  }
});

async function saveStatus(orderId, status, codes) {
  // Your database update, idempotent and quick: UPDATE orders SET status = $2 WHERE s2t_order_id = $1 AND status <> $2
  console.log(`order ${orderId} → ${status}`, codes.length ? `${codes.length} code(s)` : '');
}

async function notifyBuyer(orderId) {
  // Slow work after the answer: email the buyer, hand over the codes...
  console.log(`notify buyer of ${orderId}`);
}

app.listen(3000, () => console.log('listening on :3000'));
