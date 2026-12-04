import { createHmac, timingSafeEqual } from 'node:crypto';
import { ErrorCode } from './error-codes.js';
import { sdkError } from './errors.js';
import { isRecord, toOrder, type WebhookEvent } from './models.js';

/** The raw request body exactly as received: a string or the bytes (Buffer / Uint8Array / ArrayBuffer). */
export type RawBody = string | Uint8Array | ArrayBuffer;

/** The `X-Shop2Topup-Signature` header value (Express may give an array; a missing header is null/undefined). */
export type SignatureHeader = string | readonly string[] | null | undefined;

export interface VerifyWebhookOptions {
  /** Your webhook secret (from the reseller panel). On `client.webhooks.verify` it defaults to the client's `webhookSecret`. */
  secret?: string;
  /** Largest allowed gap, in seconds, between `now` and the body `timestamp` (either way). Default 300. 0 turns the check off. */
  tolerance?: number;
  /** The verifier's clock: a Date or epoch milliseconds. Default: now. */
  now?: Date | number;
}

const SIGNATURE = /^sha256=([0-9a-fA-F]{64})$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

function toBytes(body: RawBody): Buffer {
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof ArrayBuffer) return Buffer.from(new Uint8Array(body));
  return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
}

function invalidSignature(why: string) {
  return sdkError(ErrorCode.WEBHOOK_SIGNATURE_INVALID, `Webhook signature is not valid: ${why}.`);
}

function invalidPayload(why: string) {
  return sdkError(ErrorCode.WEBHOOK_PAYLOAD_INVALID, `Webhook body is signed correctly but is not a Shop2Topup event: ${why}.`);
}

/**
 * Verifies a Shop2Topup webhook and returns the event (SDK_CONTRACT.md §7).
 * Hash the raw bytes exactly as received: never a re-serialised `JSON.parse` result.
 * Throws `Shop2TopupError` with WEBHOOK_SECRET_MISSING, WEBHOOK_SIGNATURE_INVALID,
 * WEBHOOK_PAYLOAD_INVALID or WEBHOOK_TIMESTAMP_TOO_OLD.
 */
export function verifyWebhook(rawBody: RawBody, signatureHeader: SignatureHeader, options: VerifyWebhookOptions = {}): WebhookEvent {
  const secret = options.secret;
  if (typeof secret !== 'string' || secret === '') {
    throw sdkError(ErrorCode.WEBHOOK_SECRET_MISSING, 'No webhook secret: pass { secret } (or set webhookSecret on the client).');
  }

  let header: string | null = null;
  if (typeof signatureHeader === 'string') header = signatureHeader;
  else if (Array.isArray(signatureHeader) && signatureHeader.length === 1 && typeof signatureHeader[0] === 'string') header = signatureHeader[0];
  if (header === null || header.trim() === '') throw invalidSignature('the X-Shop2Topup-Signature header is missing');
  const m = SIGNATURE.exec(header.trim());
  if (!m) throw invalidSignature('the header is not sha256=<64 hex characters>');

  if (typeof rawBody !== 'string' && !(rawBody instanceof Uint8Array) && !(rawBody instanceof ArrayBuffer)) {
    throw invalidSignature('the body must be the raw request body (string or Buffer), not a parsed object');
  }
  const bytes = toBytes(rawBody);
  const expected = createHmac('sha256', secret).update(bytes).digest();
  const given = Buffer.from(m[1]!.toLowerCase(), 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw invalidSignature('HMAC mismatch (wrong secret, or the body was changed or re-serialised)');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw invalidPayload('the body is not JSON');
  }
  if (!isRecord(parsed)) throw invalidPayload('the body is not a JSON object');
  const type = parsed['event'];
  const timestamp = parsed['timestamp'];
  if (typeof type !== 'string' || type === '') throw invalidPayload('`event` is missing');
  if (typeof timestamp !== 'string' || !ISO_DATE.test(timestamp) || Number.isNaN(Date.parse(timestamp))) {
    throw invalidPayload('`timestamp` is not an ISO date');
  }

  const tolerance = options.tolerance ?? 300;
  if (tolerance > 0) {
    const now = options.now === undefined ? Date.now() : options.now instanceof Date ? options.now.getTime() : options.now;
    const ageSeconds = Math.abs(now - Date.parse(timestamp)) / 1000;
    if (ageSeconds > tolerance) {
      throw sdkError(
        ErrorCode.WEBHOOK_TIMESTAMP_TOO_OLD,
        `Webhook timestamp is ${Math.round(ageSeconds)} s away from now (tolerance ${tolerance} s): replayed, or the server clock is off.`,
      );
    }
  }

  const data = parsed['data'];
  const order = type.startsWith('order.') && isRecord(data) ? toOrder(data) : null;
  const message = isRecord(data) && typeof data['message'] === 'string' ? data['message'] : null;
  return { type, sentAt: timestamp, order, message, raw: parsed };
}
