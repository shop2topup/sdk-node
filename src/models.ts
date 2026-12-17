import { formatMoney, type Money } from './money.js';

/** Raw server object, kept untouched on every model so a new server field is never lost. */
export type Raw = Record<string, unknown>;

/** `GET /account`. */
export interface Account {
  email: string;
  /** Wallet balance (six-decimal USD string). */
  balance: Money;
  raw: Raw;
}

/** A game (API: big category), e.g. "Mobile Games". */
export interface Game {
  id: number;
  name: string;
  description: string | null;
  /** Only with `withImages: true`. */
  imageUrl: string | null;
  raw: Raw;
}

/** A category (one game or brand), e.g. "Free Fire Diamonds (Global)". */
export interface Category {
  id: number;
  name: string;
  description: string | null;
  imageUrl: string | null;
  gameId: number;
  gameName: string | null;
  /**
   * Who can order from this category (countries, account or edition, sign-in needs), in plain English;
   * null when none is written. Always set by the SDK; optional in the type so a 1.0-shaped object you build
   * yourself (a test fixture) still type-checks.
   */
  regionNote?: string | null;
  raw: Raw;
}

/** `topup` = credited to a player account; `voucher` = gift card, the order returns codes. */
export type PackType = 'topup' | 'voucher' | (string & {});

/** A pack (API: subcategory), the thing you buy, e.g. "FF 100 Diamonds". */
export interface Pack {
  /** API `item_id`: pass it as `packId`. */
  id: number;
  name: string;
  description: string | null;
  imageUrl: string | null;
  categoryId: number;
  categoryName: string | null;
  type: PackType;
  /** Whether it can be ordered right now (in a list: up to 5 minutes old; not a reservation). */
  inStock: boolean;
  /**
   * Your unit price from the list, formatted to six decimals. null when prices are locked.
   * The list sends a number: `catalog.price(packId)` is the exact value to show and to pass as `expectedPrice`.
   */
  price: Money | null;
  /** true when the account's prices are hidden (never reloaded, first 7 days over): reload the wallet. */
  pricesLocked: boolean;
  raw: Raw;
}

/** `GET /catalog/subcategory/{packId}/price`: the exact price for your account. */
export interface PackPrice {
  packId: number;
  packName: string | null;
  /** What one unit costs you. Show it, store it, pass it unchanged as `expectedPrice`. */
  price: Money;
  /** Undiscounted list price, or null. */
  listPrice: Money | null;
  /** Discount already applied (USD), or null. */
  discount: Money | null;
  inStock: boolean;
  /** When the price was computed (ISO string), or null. */
  at: string | null;
  raw: Raw;
}

export type FieldType = 'text' | 'number' | 'single_select' | 'multi_select' | (string & {});

/** One input the buyer must fill for a category (player id, zone, server...). */
export interface Field {
  /** Key to use in `fields` (`orders.buy`, `players.check`). */
  name: string;
  type: FieldType;
  placeholder: string | null;
  /** Allowed values for select types; empty otherwise. */
  options: string[];
  raw: Raw;
}

/** Result of `players.check`. */
export interface PlayerCheck {
  /** false when this pack needs no player check (a success: go on and buy). */
  needed: boolean;
  playerId: string | null;
  /** The in-game name: show it to the buyer before payment. */
  playerName: string | null;
  region: string | null;
  zoneId: string | null;
  raw: Raw;
}

export type OrderStatus = 'pending' | 'completed' | 'refunded' | 'partial' | (string & {});

/** A gift-card code. Treat it like cash. */
export interface Code {
  code: string;
  serial: string | null;
  expiresAt: string | null;
  raw: Raw;
}

/** One of the `quantity` deliveries of an order. */
export interface Unit {
  /** Position in the order, 1…n. */
  n: number;
  status: 'pending' | 'completed' | 'refunded' | (string & {});
  playerId: string | null;
  playerName: string | null;
  amount: Money | null;
  createdAt: string | null;
  finishedAt: string | null;
  codes: Code[];
  raw: Raw;
}

export interface OrderSummary {
  total: number;
  completed: number;
  pending: number;
  refunded: number;
}

export interface Order {
  /** Your order id (UUID). */
  id: string;
  /** `pending` until every unit is delivered or refunded; then `completed`, `refunded` or `partial`. */
  status: OrderStatus;
  /** status is not `pending`. */
  isFinished: boolean;
  playerId: string | null;
  playerName: string | null;
  packName: string | null;
  quantity: number;
  /** Total debited from the wallet. */
  charged: Money | null;
  currency: string;
  createdAt: string | null;
  finishedAt: string | null;
  /**
   * Codes (empty in `orders.list`). When `completed`, all the order's codes are here. On `partial`, gift cards from
   * stock have their delivered codes here; packs delivered per unit (top-ups, and some gift-card packs) have them in
   * each unit's `codes`. Collect from both; do not decide from the pack type.
   */
  codes: Code[];
  /** Per-unit breakdown (from `orders.get`): top-ups and some gift-card packs; empty for gift cards from stock. */
  units: Unit[];
  summary: OrderSummary | null;
  /** true when `orders.buy` found the order already created (same `orderId`): you were charged once. */
  alreadyExisted: boolean;
  raw: Raw;
}

export interface OrderPage {
  orders: Order[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

/** A verified webhook delivery. */
export interface WebhookEvent {
  /**
   * `order.completed`, `order.refunded`, `webhook.test`, or a newer event name. Top-ups: one event per unit
   * delivered or refunded. Gift cards: one event when the order settles (`order.refunded` also for `partial`).
   * Read `order.status`, the whole order's status.
   */
  type: string;
  /** Body `timestamp` (ISO string). */
  sentAt: string;
  /** The order, for `order.*` events; null for `webhook.test`. */
  order: Order | null;
  /** `data.message` of a test event, else null. */
  message: string | null;
  raw: Raw;
}

// ---- mappers -------------------------------------------------------------------------------

export function isRecord(v: unknown): v is Raw {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function nonEmpty(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

function num(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return NaN;
}

function int(v: unknown, fallback = 0): number {
  const n = num(v);
  return Number.isFinite(n) ? n : fallback;
}

/** null when `wallet` is missing or not a money value (the caller turns that into UNEXPECTED_RESPONSE). */
export function toAccount(raw: Raw): Account | null {
  const balance = formatMoney(raw['wallet']);
  if (balance === null) return null;
  return { email: str(raw['email']) ?? '', balance, raw };
}

export function toGame(raw: Raw): Game {
  return {
    id: num(raw['id']),
    name: str(raw['name']) ?? '',
    description: str(raw['description']),
    imageUrl: str(raw['image_url']),
    raw,
  };
}

export function toCategory(raw: Raw): Category {
  return {
    id: num(raw['id']),
    name: str(raw['name']) ?? '',
    description: str(raw['description']),
    imageUrl: str(raw['image_url']),
    gameId: num(raw['big_category_id']),
    gameName: str(raw['big_category_name']),
    regionNote: str(raw['region_note']),
    raw,
  };
}

export function toPack(raw: Raw, pricesLocked: boolean): Pack {
  const type = str(raw['product_type']) ?? (raw['returns_voucher'] === true ? 'voucher' : 'topup');
  return {
    id: num(raw['item_id'] ?? raw['id']),
    name: str(raw['name']) ?? '',
    description: str(raw['description']),
    imageUrl: str(raw['image_url']),
    categoryId: num(raw['category_id']),
    categoryName: str(raw['category_name']),
    type,
    inStock: raw['in_stock'] === true,
    price: pricesLocked ? null : formatMoney(raw['price']),
    pricesLocked,
    raw,
  };
}

export function toPackPrice(raw: Raw): PackPrice | null {
  const price = formatMoney(raw['unit_price']);
  if (price === null) return null;
  return {
    packId: num(raw['item_id']),
    packName: str(raw['item_name']),
    price,
    listPrice: formatMoney(raw['original_price']),
    discount: formatMoney(raw['discount_applied']),
    inStock: raw['in_stock'] === true,
    at: str(raw['timestamp']),
    raw,
  };
}

export function toField(raw: Raw): Field {
  const options = Array.isArray(raw['select_options'])
    ? (raw['select_options'] as unknown[]).map((o) => (typeof o === 'string' ? o : String(o)))
    : [];
  return {
    name: str(raw['field_name']) ?? '',
    type: str(raw['data_type']) ?? 'text',
    placeholder: str(raw['placeholder']),
    options,
    raw,
  };
}

export function toPlayerCheck(raw: Raw, askedPlayerId: string): PlayerCheck {
  if (raw['validated'] === false && raw['reason'] === 'NO_PLAYER_VALIDATION_REQUIRED') {
    return { needed: false, playerId: null, playerName: null, region: null, zoneId: null, raw };
  }
  return {
    needed: true,
    playerId: nonEmpty(raw['player_id']) ?? askedPlayerId,
    playerName: nonEmpty(raw['player_name']),
    region: nonEmpty(raw['region']),
    zoneId: nonEmpty(raw['zone_id']),
    raw,
  };
}

function toCode(raw: unknown): Code | null {
  if (typeof raw === 'string') return { code: raw, serial: null, expiresAt: null, raw: { code: raw } };
  if (!isRecord(raw) || typeof raw['code'] !== 'string') return null;
  return { code: raw['code'], serial: nonEmpty(raw['serial_number']), expiresAt: nonEmpty(raw['expiry_date']), raw };
}

function toCodes(v: unknown): Code[] {
  if (!Array.isArray(v)) return [];
  const out: Code[] = [];
  for (const item of v) {
    const c = toCode(item);
    if (c) out.push(c);
  }
  return out;
}

function toUnit(raw: Raw): Unit {
  return {
    n: int(raw['id']),
    status: str(raw['status']) ?? 'pending',
    playerId: nonEmpty(raw['player_id']),
    playerName: nonEmpty(raw['player_name']),
    amount: formatMoney(raw['amount']),
    createdAt: str(raw['created_at']),
    finishedAt: nonEmpty(raw['completed_at']),
    codes: toCodes(raw['voucher_codes']),
    raw,
  };
}

/** true when the object looks like an order (has an `order_id` string and a `status` string). */
export function looksLikeOrder(v: unknown): v is Raw {
  return isRecord(v) && typeof v['order_id'] === 'string' && typeof v['status'] === 'string';
}

export function toOrder(raw: Raw): Order {
  const status = str(raw['status']) ?? 'pending';
  const s = raw['sub_transaction_summary'];
  const summary: OrderSummary | null = isRecord(s)
    ? { total: int(s['total']), completed: int(s['completed']), pending: int(s['pending']), refunded: int(s['refunded']) }
    : null;
  return {
    id: str(raw['order_id']) ?? '',
    status,
    isFinished: status !== 'pending',
    playerId: nonEmpty(raw['player_id']),
    playerName: nonEmpty(raw['player_name']),
    packName: str(raw['subcategory_name']),
    quantity: int(raw['quantity'], 1),
    charged: formatMoney(raw['charged_amount']),
    currency: str(raw['currency']) ?? 'USD',
    createdAt: str(raw['created_at']),
    finishedAt: nonEmpty(raw['completed_at']),
    codes: toCodes(raw['vouchers']),
    units: Array.isArray(raw['sub_transactions']) ? (raw['sub_transactions'] as unknown[]).filter(isRecord).map(toUnit) : [],
    summary,
    alreadyExisted: false,
    raw,
  };
}

/** A short text that changes when the order's status, units or codes change (drives `onUpdate`). */
export function orderFingerprint(o: Order): string {
  const s = o.summary;
  return [
    o.status,
    s ? `${s.total}/${s.completed}/${s.pending}/${s.refunded}` : '-',
    o.units.map((u) => u.status).join(','),
    String(o.codes.length),
  ].join('|');
}
