// Next.js App Router webhook route: app/api/webhooks/shop2topup/route.ts
// Reads the raw body with req.arrayBuffer() (never req.json(): the signature covers the exact bytes).

import { verifyWebhook, Shop2TopupError, type WebhookEvent } from '@shop2topup/sdk';

export const runtime = 'nodejs'; // the SDK uses node:crypto
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  // Setup check: when you save the webhook URL in your panel, we first send an unsigned check (header
  // X-Shop2Topup-Event: webhook.test, body {"event":"webhook.test","timestamp":"…"}, no signature header).
  // Answer it with any 2xx within 10 s and do nothing else, or the panel refuses the URL. The webhook
  // secret is created only after this check passes. Every other message is signed: verify it.
  if (req.headers.get('x-shop2topup-event') === 'webhook.test' && !req.headers.get('x-shop2topup-signature')) {
    return new Response('ok', { status: 200 });
  }

  const raw = Buffer.from(await req.arrayBuffer());
  let event: WebhookEvent;
  try {
    event = verifyWebhook(raw, req.headers.get('x-shop2topup-signature'), {
      secret: process.env.SHOP2TOPUP_WEBHOOK_SECRET,
    });
  } catch (err) {
    if (err instanceof Shop2TopupError) return new Response(err.code, { status: 400 });
    throw err;
  }

  // 1) save the new status (one quick write, safe to run twice), 2) answer 2xx within 10 s, 3) only then
  // start slow work (emails, delivery) - e.g. with `after()` from 'next/server' or a queue. A 2xx ends the
  // tries; an error answer makes us try again (3 tries in all, dropped 1 h after it was queued).
  if (event.order) {
    // Idempotent: the same order can arrive more than once (a retry; top-ups send one event per unit,
    // gift cards one when the order settles). Update from event.order.status, forward only.
    await saveStatus(event.order.id, event.order.status);
  }
  return new Response('ok', { status: 200 });
}

async function saveStatus(orderId: string, status: string): Promise<void> {
  // Replace with your database update keyed on orderId + status.
  console.log(`order ${orderId} → ${status}`);
}
