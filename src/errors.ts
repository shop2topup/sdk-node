import { ERROR_CATALOG, ErrorCode } from './error-codes.js';
import { formatMoney } from './money.js';
import type { Order } from './models.js';

/** What the caller should do next. The server may add actions later, so this stays an open string. */
export type ErrorAction =
  | 'FIX_INPUT'
  | 'RETRY_SOON'
  | 'RETRY_LATER'
  | 'TOP_UP'
  | 'CHOOSE_OTHER'
  | 'CONTACT_SUPPORT'
  | 'CHECK_ORDER'
  | 'SIGN_IN'
  | 'NONE'
  | (string & {});

export interface Shop2TopupErrorInit {
  code: string;
  message: string;
  action: ErrorAction;
  retryable: boolean;
  retryAfter?: number | null;
  status?: number;
  details?: Record<string, unknown>;
  orderId?: string | null;
  order?: Order | null;
  raw?: unknown;
  cause?: unknown;
  /** Default: worked out from `code`, `status` and `action` (see `orderMayExistFor`). */
  orderMayExist?: boolean;
}

/** Codes that mean the request may have reached the server and created an order. */
const MAY_EXIST_CODES = new Set<string>([
  ErrorCode.CONNECTION_ERROR,
  ErrorCode.TIMEOUT,
  ErrorCode.UNEXPECTED_RESPONSE,
  ErrorCode.DUPLICATE_ORDER,
]);

/**
 * Contract §10.15. true when the call may have reached the server and created an order: transport errors,
 * TIMEOUT, UNEXPECTED_RESPONSE, any 5xx, DUPLICATE_ORDER, action CHECK_ORDER. false for any other server 4xx
 * refusal and for refusals the SDK made before sending. Decided by code first: a transport error also has status 0.
 */
export function orderMayExistFor(code: string, status: number, action: string): boolean {
  if (MAY_EXIST_CODES.has(code)) return true;
  if (status >= 500) return true;
  return action === 'CHECK_ORDER';
}

/**
 * The one error type of the SDK. Branch on `code` (or on `action` for a code you do not know),
 * never on `message`.
 */
export class Shop2TopupError extends Error {
  /** Server `error.code`, or an SDK code (see `ErrorCode`). Unknown server codes pass through unchanged. */
  readonly code: string;
  /**
   * What to do next: FIX_INPUT, RETRY_SOON, RETRY_LATER, TOP_UP, CHOOSE_OTHER, CONTACT_SUPPORT, CHECK_ORDER, SIGN_IN
   * (not sent by the API today: a wrong or revoked key is INVALID_API_KEY with FIX_INPUT),
   * NONE (nothing to do: `catalog.fields` turns it into `[]`), or a newer server value, passed through unchanged.
   */
  readonly action: ErrorAction;
  /** true when the same request may succeed later. */
  readonly retryable: boolean;
  /** Seconds to wait before trying again (server `retry_after` or the `Retry-After` header), or null. */
  readonly retryAfter: number | null;
  /** HTTP status; 0 for a transport error or an error made before any request. */
  readonly status: number;
  /**
   * `error.details` merged with every other key the server put directly inside `error`
   * (quota fields, `max_quantity`, `player_region`, ...). Always an object.
   */
  readonly details: Record<string, unknown>;
  /** The order id, on errors of `orders.buy`, `orders.get` and `orders.wait`. */
  orderId: string | null;
  /** The last order seen, on `WAIT_TIMEOUT`. */
  readonly order: Order | null;
  /** The parsed error body, or null. */
  readonly raw: unknown;
  /**
   * true when an order may exist for this call (network error, TIMEOUT, UNEXPECTED_RESPONSE, a 5xx,
   * DUPLICATE_ORDER, action CHECK_ORDER): keep the same `orderId` and call `buy` again, or `orders.get(orderId)`.
   * false when the server refused with a 4xx or the SDK refused before sending: this call made no order.
   * Retrying with the same `orderId` is always safe. It speaks only for the call that raised it: after a crash or a
   * restart, read the saved id first (`orders.get`) and never switch to a new id for that purchase just because a
   * resumed call was refused. `players.check` never creates an order: ignore it there.
   */
  orderMayExist: boolean;

  constructor(init: Shop2TopupErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    Object.defineProperty(this, 'name', { value: 'Shop2TopupError', enumerable: false, configurable: true, writable: true });
    this.code = init.code;
    this.action = init.action;
    this.retryable = init.retryable;
    this.retryAfter = init.retryAfter ?? null;
    this.status = init.status ?? 0;
    this.details = init.details ?? {};
    this.orderId = init.orderId ?? null;
    this.order = init.order ?? null;
    this.raw = init.raw ?? null;
    this.orderMayExist = init.orderMayExist ?? orderMayExistFor(this.code, this.status, String(this.action));
  }

  /** true when `code` equals the given code. */
  is(code: string): boolean {
    return this.code === code;
  }

  /** The wallet is too low (`INSUFFICIENT_BALANCE`). */
  isInsufficientBalance(): boolean {
    return this.code === ErrorCode.INSUFFICIENT_BALANCE;
  }

  /** The game confirmed the player id does not exist (`PLAYER_NOT_FOUND`). */
  isPlayerNotFound(): boolean {
    return this.code === ErrorCode.PLAYER_NOT_FOUND;
  }

  /**
   * `OUT_OF_STOCK` (not enough stock for this quantity right now; there may be fewer) or `INSUFFICIENT_STOCK`
   * (some packs only: fewer left than asked, see `availableQuantity`).
   */
  isOutOfStock(): boolean {
    return this.code === ErrorCode.OUT_OF_STOCK || this.code === ErrorCode.INSUFFICIENT_STOCK;
  }

  /** The live price is above your `expectedPrice` (`PRICE_INCREASED`); see `currentPrice` / `expectedPrice`. */
  isPriceIncreased(): boolean {
    return this.code === ErrorCode.PRICE_INCREASED;
  }

  /** `RATE_LIMIT_EXCEEDED` (per-minute bucket or the daily player-check quota). */
  isRateLimited(): boolean {
    return this.code === ErrorCode.RATE_LIMIT_EXCEEDED;
  }

  /** On `PRICE_INCREASED`: the live unit price (six-decimal string) when the account can see prices, else null. */
  get currentPrice(): string | null {
    return formatMoney(this.details['current_unit_price']);
  }

  /** On `PRICE_INCREASED`: the price you sent as `expectedPrice`, else null. */
  get expectedPrice(): string | null {
    return formatMoney(this.details['expected_unit_price']);
  }

  /** On `INSUFFICIENT_STOCK`: how many units can be ordered right now (`max_quantity`), else null. */
  get availableQuantity(): number | null {
    const v = this.details['max_quantity'];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
    return null;
  }

  override toString(): string {
    return `Shop2TopupError [${this.code}] ${this.message}`;
  }
}

const STANDARD_ERROR_KEYS = new Set(['code', 'message', 'action', 'retryable', 'retry_after', 'details']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function catalogEntry(code: string) {
  return ERROR_CATALOG.find((e) => e.code === code);
}

/** Action and retryable for an SDK-made code, from the generated catalog. */
export function sdkError(
  code: string,
  message: string,
  extra: Partial<Omit<Shop2TopupErrorInit, 'code' | 'message'>> = {},
): Shop2TopupError {
  const entry = catalogEntry(code);
  return new Shop2TopupError({
    ...extra,
    code,
    message,
    action: extra.action ?? entry?.action ?? 'CONTACT_SUPPORT',
    retryable: extra.retryable ?? entry?.retryable ?? false,
  });
}

/**
 * Builds the error for a server error body `{success:false, error:{...}}`.
 * Returns null when the body does not have that shape.
 */
export function errorFromBody(body: unknown, status: number, headerRetryAfter: number | null): Shop2TopupError | null {
  if (!isRecord(body) || !isRecord(body['error'])) return null;
  const e = body['error'];
  const code = e['code'];
  if (typeof code !== 'string' || code === '') return null;
  const entry = catalogEntry(code);

  const details: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(e)) {
    if (!STANDARD_ERROR_KEYS.has(k)) details[k] = v;
  }
  if (isRecord(e['details'])) {
    Object.assign(details, e['details']);
  } else if (e['details'] !== undefined && e['details'] !== null) {
    details['details'] = e['details'];
  }

  const bodyRetryAfter = toSeconds(e['retry_after']);
  const action =
    typeof e['action'] === 'string' && e['action'] !== ''
      ? e['action']
      : entry?.action ?? (status >= 500 ? 'RETRY_LATER' : 'CONTACT_SUPPORT');
  const retryable = typeof e['retryable'] === 'boolean' ? e['retryable'] : entry?.retryable ?? status >= 500;

  return new Shop2TopupError({
    code,
    message: typeof e['message'] === 'string' && e['message'] !== '' ? e['message'] : code,
    action,
    retryable,
    retryAfter: bodyRetryAfter ?? headerRetryAfter,
    status,
    details,
    raw: body,
  });
}

/** A non-negative number of seconds, or null. */
export function toSeconds(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim())) return Number(v.trim());
  return null;
}
