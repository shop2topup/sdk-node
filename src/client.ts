import { randomUUID } from 'node:crypto';
import { CatalogCache } from './catalog-cache.js';
import { ErrorCode } from './error-codes.js';
import { Shop2TopupError, sdkError } from './errors.js';
import { Http, isUncertainOutcome, type FetchLike, type QueryValue } from './http.js';
import { isDecimalString, type Money } from './money.js';
import {
  isRecord,
  looksLikeOrder,
  orderFingerprint,
  toAccount,
  toCategory,
  toField,
  toGame,
  toOrder,
  toPack,
  toPackPrice,
  toPlayerCheck,
  type Account,
  type Category,
  type Field,
  type Game,
  type Order,
  type OrderPage,
  type OrderStatus,
  type Pack,
  type PackPrice,
  type PackType,
  type PlayerCheck,
  type Raw,
  type WebhookEvent,
} from './models.js';
import { verifyWebhook, type RawBody, type SignatureHeader, type VerifyWebhookOptions } from './webhooks.js';

export const DEFAULT_BASE_URL = 'https://shop2topup.com/api/endpoints/v1';

/** Any UUID version: xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx (hex). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `<keyId>.<secret>`: one dot, both parts non-empty, printable ASCII without spaces. */
const API_KEY = /^[\x21-\x2D\x2F-\x7E]+\.[\x21-\x2D\x2F-\x7E]+$/;

const BATCH_SIZE = 50;

/** Options of `new Shop2Topup(...)`. Every duration is in seconds. */
export interface Shop2TopupOptions {
  /** `<keyId>.<secret>` from the reseller panel. Default: env `SHOP2TOPUP_API_KEY`. Server-side only. */
  apiKey?: string;
  /** Default: env `SHOP2TOPUP_BASE_URL`, else `https://shop2topup.com/api/endpoints/v1`. */
  baseUrl?: string;
  /** Per HTTP attempt, seconds. Default 30. */
  timeout?: number;
  /** Extra attempts after the first. Default 2 (3 attempts at most). */
  maxRetries?: number;
  /** Longest server `retry_after` (seconds) the SDK sleeps through on its own; longer → it throws. Default 30. */
  maxRetryWait?: number;
  /**
   * How long `catalog.games / categories / packs / find` reuse a loaded list, seconds. Default 300 (5 min).
   * 0 = ask the API on every call (it allows 2 calls a minute per list). `catalog.price` is always live.
   */
  catalogCache?: number;
  /** Only for `webhooks.verify`. */
  webhookSecret?: string;
  /** Appended to the SDK's own User-Agent. */
  userAgent?: string;
  /** For tests: a fetch-compatible function. Default: global `fetch`. */
  fetch?: FetchLike;
  /** For tests: current time, epoch milliseconds. Default `Date.now`. */
  clock?: () => number;
  /** For tests: sleep, milliseconds. Default a real timer. */
  sleep?: (ms: number) => Promise<void>;
}

export interface CatalogListOptions {
  /** Language of `description` (en, fr, es, ru, ar, tr, fa...). Today only `catalog.games` uses it: no effect on categories or packs. */
  locale?: string;
  /** Include `imageUrl`. No effect on packs today (their `imageUrl` is always null). */
  withImages?: boolean;
}

export interface CategoriesOptions extends CatalogListOptions {
  /** Only categories of this game. */
  gameId?: number;
}

export interface PacksOptions extends CatalogListOptions {
  /** Only packs of this category. */
  categoryId?: number;
}

export interface FindOptions {
  /** Only `topup` or only `voucher` packs. */
  type?: PackType;
}

/** Values of the per-game fields. Numbers and booleans are sent as strings. */
export type FieldValues = Record<string, string | number | boolean | bigint | null | undefined>;

export interface PlayerCheckParams {
  packId: number;
  playerId: string | number;
  /** Extra fields from `catalog.fields(categoryId)` (zone_id, server...). */
  fields?: FieldValues;
}

export interface BuyParams {
  packId: number;
  /** Integer ≥ 1. Default 1. */
  quantity?: number;
  /**
   * Required. The exact six-decimal price string you showed your buyer at checkout: `(await catalog.price(packId)).price`.
   * Sent unchanged as the price guard. A higher live price → `PRICE_INCREASED`, nothing charged.
   */
  expectedPrice: Money;
  /** The `field_name` → value map from `catalog.fields(categoryId)`; `{}` for gift cards. */
  fields?: FieldValues;
  /** Your order id (UUID). Make it with `newOrderId()` and save it in your database before calling `buy`. Default: a new UUID v4. */
  orderId?: string;
}

export interface ListOrdersFilters {
  status?: OrderStatus;
  /** Created at or after (ISO string or Date). */
  from?: string | Date;
  /** Created at or before (ISO string or Date). */
  to?: string | Date;
  /** 1-based. Default 1. */
  page?: number;
  /** 1–100. Server default 50 (`listAll` uses 100). */
  limit?: number;
}

export interface WaitOptions {
  /** Seconds. Default 600 (10 min). */
  timeout?: number;
  /** Seconds before the first check (0 = at once). Default 2: most gift cards and many top-ups are done by then. */
  firstPollDelay?: number;
  /** Seconds between the later checks (minimum 1). Default 20 for `wait`, 30 for `waitMany`. */
  pollInterval?: number;
  /** Called each time an order's status or unit counts change (also on the first read). */
  onUpdate?: (order: Order) => void;
}

export interface WaitManyResult {
  finished: Order[];
  /** Orders still `pending` when the timeout came (last state seen). */
  pending: Order[];
  notFound: string[];
  /** Ids never read before the timeout (only with many ids and a short timeout). Normally empty. */
  unchecked: string[];
}

/** A new random order id (UUID v4). Save it in your database, then pass it to `orders.buy`. */
export function newOrderId(): string {
  return randomUUID();
}

function readEnv(name: string): string | undefined {
  if (typeof process === 'undefined' || !process.env) return undefined;
  const v = process.env[name];
  return v === undefined || v === '' ? undefined : v;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function positive(name: string, v: number | undefined, fallback: number, allowZero = false): number {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || (!allowZero && v === 0)) {
    throw new TypeError(`Shop2Topup: ${name} must be a ${allowZero ? 'non-negative' : 'positive'} number of seconds`);
  }
  return v;
}

function stringFields(fields: FieldValues | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (fields === undefined || fields === null) return out;
  if (!isRecord(fields)) {
    throw sdkError(ErrorCode.INVALID_PARAMETER_FORMAT, 'fields must be an object of field_name → value.');
  }
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string') out[k] = v;
    else if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') out[k] = String(v);
    else {
      throw sdkError(ErrorCode.INVALID_PARAMETER_FORMAT, `fields.${k} must be a string or a number.`, { details: { field: k } });
    }
  }
  return out;
}

function fold(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function isoDate(v: string | Date | undefined): string | undefined {
  if (v === undefined) return undefined;
  return v instanceof Date ? v.toISOString() : v;
}

function forUi(withImages: boolean | undefined): QueryValue {
  return withImages ? 'true' : undefined;
}

/** Shared by the resources; kept out of reach of `util.inspect` / `JSON.stringify`. */
interface Core {
  http: Http;
  webhookSecret: string | undefined;
  /** undefined when `catalogCache` is 0. */
  catalogCache: CatalogCache | undefined;
}

/** `account.get()`. */
export class AccountResource {
  readonly #core: Core;
  constructor(core: Core) {
    this.#core = core;
  }

  /** The account email and wallet balance. */
  async get(): Promise<Account> {
    const body = await this.#core.http.request({ method: 'GET', path: '/account' });
    const acc = body['account'];
    if (!isRecord(acc)) throw shapeError(this.#core.http, body, 'no `account` object');
    // §10.18: no readable `wallet` → UNEXPECTED_RESPONSE, never a made-up zero balance.
    const account = toAccount(acc);
    if (!account) throw shapeError(this.#core.http, body, 'no `account.wallet` amount');
    return account;
  }
}

function shapeError(http: Http, body: unknown, why: string): Shop2TopupError {
  // The parsed body is the exact answer (§10.18): redact only the snippet that goes into the error.
  return http.unexpected(200, http.redact(JSON.stringify(body) ?? ''), null, why);
}

function dataArray(http: Http, body: Record<string, unknown>): Raw[] {
  const data = body['data'];
  if (!Array.isArray(data)) throw shapeError(http, body, 'no `data` array');
  return data.filter(isRecord);
}

/** `raw` of a kept list is shared: the caller gets its own copy to change. */
function ownCopy<T extends { raw: Raw }>(item: T): T {
  return { ...item, raw: structuredClone(item.raw) };
}

/**
 * Games → categories → packs, prices, per-game fields.
 *
 * The API allows 2 calls a minute for each of the three lists. So `games`, `categories`, `packs` and `find`
 * load a whole list once, keep it for `catalogCache` seconds (default 5 minutes) and filter it here.
 * `price` and `fields` are always live.
 */
export class CatalogResource {
  readonly #core: Core;
  constructor(core: Core) {
    this.#core = core;
  }

  /** The kept whole list, or undefined when this call must go to the API as it is. */
  async #whole(path: string, query: Record<string, QueryValue> = {}, filterId?: number): Promise<Record<string, unknown> | undefined> {
    const { http, catalogCache } = this.#core;
    if (!catalogCache) return undefined;
    // An id the server refuses is sent to it, so its error stays the same.
    if (filterId !== undefined && filterId !== null && !(Number.isInteger(Number(filterId)) && Number(filterId) > 0 && Number(filterId) <= 999_999_999)) return undefined;
    return catalogCache.get(http.url(path, query), async (once) => {
      const body = await http.request({ method: 'GET', path, query, ...(once ? { maxRetries: 0 } : {}) });
      dataArray(http, body); // a wrong shape is never kept
      return body;
    });
  }

  /** Every game (API: big category). */
  async games(options: CatalogListOptions = {}): Promise<Game[]> {
    const http = this.#core.http;
    const path = '/catalog/big-categories';
    const whole = await this.#whole(path, { locale: options.locale, for_ui: 'true' });
    if (whole) {
      const games = dataArray(http, whole).map((raw) => ownCopy(toGame(raw)));
      return options.withImages ? games : games.map((g) => ({ ...g, imageUrl: null }));
    }
    const body = await http.request({
      method: 'GET',
      path,
      query: { locale: options.locale, for_ui: forUi(options.withImages) },
    });
    return dataArray(http, body).map(toGame);
  }

  /** Categories, optionally of one game. */
  async categories(options: CategoriesOptions = {}): Promise<Category[]> {
    const http = this.#core.http;
    const whole = await this.#wholeCategories(options.gameId);
    if (whole) {
      const wanted = options.gameId === undefined || options.gameId === null ? whole : whole.filter((c) => c.gameId === Number(options.gameId));
      return wanted.map((c) => ({ ...ownCopy(c), imageUrl: options.withImages ? c.imageUrl : null }));
    }
    const body = await http.request({
      method: 'GET',
      path: '/catalog/categories',
      query: { bigCategoryId: options.gameId, locale: options.locale, for_ui: forUi(options.withImages) },
    });
    return dataArray(http, body).map(toCategory);
  }

  async #wholeCategories(gameId?: number): Promise<Category[] | undefined> {
    const body = await this.#whole('/catalog/categories', { for_ui: 'true' }, gameId);
    return body && dataArray(this.#core.http, body).map(toCategory);
  }

  async #wholePacks(categoryId?: number): Promise<Pack[] | undefined> {
    const body = await this.#whole('/catalog/subcategories', {}, categoryId);
    if (!body) return undefined;
    const locked = body['prices_locked'] === true;
    return dataArray(this.#core.http, body).map((raw) => toPack(raw, locked));
  }

  /**
   * Packs, optionally of one category. `price` is the list price formatted to six decimals
   * (null when `pricesLocked`); `catalog.price(packId)` is the exact one to show and to pass as `expectedPrice`.
   */
  async packs(options: PacksOptions = {}): Promise<Pack[]> {
    const http = this.#core.http;
    const whole = await this.#wholePacks(options.categoryId);
    if (whole) {
      const wanted = options.categoryId === undefined || options.categoryId === null ? whole : whole.filter((p) => p.categoryId === Number(options.categoryId));
      return wanted.map(ownCopy);
    }
    const body = await http.request({
      method: 'GET',
      path: '/catalog/subcategories',
      query: { categoryId: options.categoryId, locale: options.locale, for_ui: forUi(options.withImages) },
    });
    const locked = body['prices_locked'] === true;
    return dataArray(http, body).map((raw) => toPack(raw, locked));
  }

  /** The exact price of one pack for your account. Throws RELOAD_REQUIRED when prices are locked. */
  async price(packId: number): Promise<PackPrice> {
    const http = this.#core.http;
    const body = await http.request({ method: 'GET', path: `/catalog/subcategory/${encodeURIComponent(String(packId))}/price` });
    const data = body['data'];
    const price = isRecord(data) ? toPackPrice(data) : null;
    if (!price) throw shapeError(http, body, 'no `data.unit_price`');
    return price;
  }

  /**
   * The inputs a category needs (player id, zone, server...). Build your form from them.
   * `[]` when the category needs no input (every gift-card category): the server's `NO_REQUIREMENTS_FOUND`.
   */
  async fields(categoryId: number): Promise<Field[]> {
    const http = this.#core.http;
    let body: Record<string, unknown>;
    try {
      body = await http.request({ method: 'GET', path: `/catalog/category/${encodeURIComponent(String(categoryId))}/requirements` });
    } catch (e) {
      // Contract §10.16: HTTP 404, action NONE = "this category needs no input". Only this code.
      if (e instanceof Shop2TopupError && e.code === ErrorCode.NO_REQUIREMENTS_FOUND) return [];
      throw e;
    }
    return dataArray(http, body).map(toField);
  }

  /**
   * Packs whose own name, category name or game name contains `text`
   * (case- and accent-insensitive). Searches the kept lists: no API call while they are fresh.
   */
  async find(text: string, options: FindOptions = {}): Promise<Pack[]> {
    const needle = fold(String(text ?? ''));
    const [games, categories, packs] = await Promise.all([
      this.games(),
      this.#wholeCategories().then((kept) => kept ?? this.categories()),
      this.#wholePacks().then((kept) => kept ?? this.packs()),
    ]);
    const gameName = new Map<number, string>(games.map((g) => [g.id, g.name]));
    const categoryText = new Map<number, string>();
    for (const c of categories) {
      categoryText.set(c.id, `${c.name}\u0000${c.gameName ?? gameName.get(c.gameId) ?? ''}`);
    }
    const found = packs.filter((p) => {
      if (options.type !== undefined && p.type !== options.type) return false;
      if (needle === '') return true;
      const hay = [p.name, p.categoryName ?? '', categoryText.get(p.categoryId) ?? ''].join('\u0000');
      return hay.split('\u0000').some((part) => fold(part).includes(needle));
    });
    return found.map(ownCopy);
  }
}

/** `players.check()`: show the player name to the buyer before payment. */
export class PlayersResource {
  readonly #core: Core;
  constructor(core: Core) {
    this.#core = core;
  }

  /**
   * Checks the player for a pack. `needed: false` = this pack needs no check (a success).
   * Throws PLAYER_NOT_FOUND, REGION_MISMATCH, PLAYER_CHECK_UNAVAILABLE, RATE_LIMIT_EXCEEDED (daily quota)...
   */
  async check(params: PlayerCheckParams): Promise<PlayerCheck> {
    const http = this.#core.http;
    const playerId = String(params.playerId ?? '');
    const payload = { ...stringFields(params.fields), sub_category_id: params.packId, player_id: playerId };
    const body = await http.request({ method: 'POST', path: '/player/validate', body: JSON.stringify(payload) });
    const data = body['data'];
    if (!isRecord(data)) throw shapeError(http, body, 'no `data` object');
    return toPlayerCheck(data, playerId);
  }
}

/** Buy, read, list and wait for orders. */
export class OrdersResource {
  readonly #core: Core;
  constructor(core: Core) {
    this.#core = core;
  }

  /**
   * Places an order (debits the wallet) and returns it, normally `pending`. Does not wait: call `wait`.
   *
   * Safe to retry: the SDK sends the same `order_id` and the same body on every attempt; when the server
   * already has the order (`DUPLICATE_ORDER`), the existing order comes back with `alreadyExisted: true`.
   */
  async buy(params: BuyParams): Promise<Order> {
    const p = (params ?? {}) as Partial<BuyParams>;
    const givenId = p.orderId === null ? undefined : p.orderId;
    const errId = typeof givenId === 'string' ? givenId : null;

    const expectedPrice: unknown = p.expectedPrice;
    if (!isDecimalString(expectedPrice)) {
      const why =
        expectedPrice === undefined || expectedPrice === null
          ? 'expectedPrice is required'
          : typeof expectedPrice === 'number'
            ? 'expectedPrice must be a string, not a number (money is never a float)'
            : 'expectedPrice must be a decimal string';
      throw sdkError(
        ErrorCode.MISSING_EXPECTED_PRICE,
        `${why}: pass the exact six-decimal price you showed your buyer, e.g. (await s2t.catalog.price(packId)).price.`,
        { orderId: errId },
      );
    }
    const quantity = p.quantity === undefined ? 1 : p.quantity;
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1) {
      throw sdkError(ErrorCode.INVALID_QUANTITY, 'quantity must be an integer ≥ 1.', { orderId: errId });
    }
    if (givenId !== undefined && (typeof givenId !== 'string' || !UUID.test(givenId))) {
      throw sdkError(ErrorCode.INVALID_UUID_FORMAT, 'orderId must be a UUID (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).', {
        orderId: errId,
      });
    }
    let requirements: Record<string, string>;
    try {
      requirements = stringFields(p.fields);
    } catch (e) {
      if (e instanceof Shop2TopupError) e.orderId = errId;
      throw e;
    }

    // Made once, before the first attempt; every attempt sends these exact bytes.
    const orderId = givenId ?? randomUUID();
    const body = JSON.stringify({
      order_id: orderId,
      sub_category_id: p.packId,
      quantity,
      requirements,
      expected_unit_price: expectedPrice,
    });

    const http = this.#core.http;
    // §10.17: becomes true once any attempt of this call had an uncertain outcome.
    const trace = { uncertain: false };
    let res: Record<string, unknown>;
    try {
      res = await http.request({ method: 'POST', path: '/orders/create', body, trace });
    } catch (e) {
      if (!(e instanceof Shop2TopupError)) throw e;
      if (e.code === ErrorCode.DUPLICATE_ORDER) {
        // Same id already used: the earlier attempt (or the caller's earlier call) created it. Read it.
        let existing: Order;
        try {
          existing = await this.get(orderId);
        } catch (readErr) {
          // The read's error is thrown, but the server just said an order with this id exists.
          if (readErr instanceof Shop2TopupError) {
            readErr.orderMayExist = true;
            readErr.orderId = orderId;
          }
          throw readErr;
        }
        existing.alreadyExisted = true;
        return existing;
      }
      e.orderId = orderId;
      if (trace.uncertain && !isUncertainOutcome(e)) {
        // §10.17 sticky uncertainty. An earlier attempt may have committed while its answer was lost, and the
        // server checks price, player and stock BEFORE its duplicate check, so this later refusal
        // (PRICE_INCREASED, OUT_OF_STOCK, a player error, a 429...) does not prove there is no order. Read it.
        let existing: Order;
        try {
          existing = await this.get(orderId);
        } catch {
          // Not found, or the read failed: the first attempt may still be committing. Never say "no order".
          e.orderMayExist = true;
          throw e;
        }
        existing.alreadyExisted = true;
        return existing;
      }
      throw e;
    }

    const outer = res['data'];
    let raw: Raw | null = null;
    if (isRecord(outer) && looksLikeOrder(outer['data'])) raw = outer['data'];
    else if (looksLikeOrder(outer)) raw = outer;
    if (!raw) {
      const err = shapeError(http, res, 'no order at `data.data`; the order may exist: read it with orders.get(orderId)');
      err.orderId = orderId;
      throw err;
    }
    return toOrder(raw);
  }

  /** One order with its units and codes. Limit: 3 reads a minute per order. */
  async get(orderId: string): Promise<Order> {
    return this.#get(orderId, true);
  }

  async #get(orderId: string, retry429: boolean): Promise<Order> {
    if (typeof orderId !== 'string' || !UUID.test(orderId)) {
      throw sdkError(ErrorCode.INVALID_UUID_FORMAT, 'orderId must be a UUID.', {
        orderId: typeof orderId === 'string' ? orderId : null,
      });
    }
    const http = this.#core.http;
    try {
      const body = await http.request({ method: 'GET', path: `/orders/${encodeURIComponent(orderId)}`, retry429 });
      if (!looksLikeOrder(body['data'])) throw shapeError(http, body, 'no order at `data`');
      return toOrder(body['data']);
    } catch (e) {
      if (e instanceof Shop2TopupError) e.orderId = orderId;
      throw e;
    }
  }

  /**
   * Many orders at once (50 per call; the SDK splits). Unknown ids come back in `notFound`. Limit: 2 calls a minute.
   * The first call follows the normal retry rules; between later calls a 429 sleeps `retryAfter` (whatever its
   * length) and sends the same ids again, like `listAll` (contract §10.20).
   */
  async getMany(orderIds: readonly string[]): Promise<{ orders: Order[]; notFound: string[] }> {
    return this.#getMany(orderIds, true);
  }

  async #getMany(orderIds: readonly string[], retry429: boolean): Promise<{ orders: Order[]; notFound: string[] }> {
    if (!Array.isArray(orderIds) || orderIds.some((id) => typeof id !== 'string')) {
      throw sdkError(ErrorCode.INVALID_ORDER_IDS_FORMAT, 'orderIds must be an array of order id strings.');
    }
    const http = this.#core.http;
    const orders: Order[] = [];
    const notFound: string[] = [];
    for (let i = 0; i < orderIds.length; i += BATCH_SIZE) {
      const chunk = orderIds.slice(i, i + BATCH_SIZE);
      const payload = JSON.stringify({ order_ids: chunk });
      // §10.20: after the first chunk the 2-a-minute batch limit is expected; a 429 there sleeps and resends
      // the same chunk instead of dropping the orders already read. `waitMany` (retry429 false) sends one chunk.
      const absorb429 = retry429 && i > 0;
      let body: Record<string, unknown>;
      for (;;) {
        try {
          body = await http.request({ method: 'POST', path: '/orders/batch', body: payload, retry429: retry429 && !absorb429 });
          break;
        } catch (e) {
          if (absorb429 && e instanceof Shop2TopupError && e.status === 429) {
            await http.sleep(Math.max(1, e.retryAfter ?? 30) * 1000);
            continue;
          }
          throw e;
        }
      }
      const data = body['data'];
      if (!isRecord(data) || !Array.isArray(data['orders'])) throw shapeError(http, body, 'no `data.orders` array');
      for (const o of data['orders'] as unknown[]) if (looksLikeOrder(o)) orders.push(toOrder(o));
      if (Array.isArray(data['not_found'])) {
        for (const id of data['not_found'] as unknown[]) if (typeof id === 'string') notFound.push(id);
      }
    }
    return { orders, notFound };
  }

  /**
   * One page of your orders, newest first (no codes in this view). Limit: 2 calls a minute.
   * Rows without an order id (prepaid-code purchases, not orders) are left out; `total` and the page numbers are
   * the server's and still count them.
   */
  async list(filters: ListOrdersFilters = {}): Promise<OrderPage> {
    return (await this.#list(filters, true)).page;
  }

  /** One page, plus how many rows the server sent (orders and left-out rows), so `listAll` knows a page was not empty. */
  async #list(filters: ListOrdersFilters, retry429: boolean): Promise<{ page: OrderPage; rows: number }> {
    const http = this.#core.http;
    const body = await http.request({
      method: 'GET',
      path: '/orders',
      query: {
        page: filters.page,
        limit: filters.limit,
        status: filters.status,
        created_after: isoDate(filters.from),
        created_before: isoDate(filters.to),
      },
      retry429,
    });
    const data = body['data'];
    if (!isRecord(data) || !Array.isArray(data['orders'])) throw shapeError(http, body, 'no `data.orders` array');
    const pg = isRecord(data['pagination']) ? data['pagination'] : {};
    const all = data['orders'] as unknown[];
    const rows = all.filter(looksLikeOrder);
    // §10.20: a row without an order id is a prepaid-code purchase, not an order: left out. The page numbers stay
    // the server's (which still count those rows).
    const orders = rows.filter((o) => (o['order_id'] as string).trim() !== '').map(toOrder);
    const n = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
    return {
      page: {
        orders,
        page: n(pg['page'], filters.page ?? 1),
        limit: n(pg['limit'], filters.limit ?? rows.length),
        total: n(pg['total'], rows.length),
        totalPages: n(pg['totalPages'], 1),
      },
      rows: all.length,
    };
  }

  /**
   * Every order matching the filters, page after page (100 per page unless `limit` is given).
   * The list limit is 2 calls a minute: a 429 here sleeps `retryAfter` and goes on. Rows without an order id are
   * left out, as in `list`.
   */
  async *listAll(filters: ListOrdersFilters = {}): AsyncGenerator<Order, void, undefined> {
    const http = this.#core.http;
    let page = filters.page ?? 1;
    const limit = filters.limit ?? 100;
    for (;;) {
      let result: { page: OrderPage; rows: number };
      try {
        result = await this.#list({ ...filters, page, limit }, false);
      } catch (e) {
        if (e instanceof Shop2TopupError && e.status === 429) {
          await http.sleep(Math.max(1, e.retryAfter ?? 30) * 1000);
          continue;
        }
        throw e;
      }
      for (const o of result.page.orders) yield o;
      // A page whose rows were all left out (no order id) is not the end: stop on an empty server page only.
      if (result.rows === 0 || page >= result.page.totalPages) return;
      page += 1;
    }
  }

  /**
   * Polls one order until it is `completed`, `refunded` or `partial`.
   * First check after `firstPollDelay` (default 2 s), then every `pollInterval` (default 20 s; the API allows
   * 3 checks a minute per order); a 429 sleeps `retryAfter` and never ends the wait. On timeout (default 10 min)
   * throws WAIT_TIMEOUT with `err.order` = last order seen. The last read happens when the timeout comes, so the
   * call can end up to that one read's own duration after `timeout`.
   */
  async wait(orderId: string, options: WaitOptions = {}): Promise<Order> {
    const http = this.#core.http;
    const timeoutMs = positive('timeout', options.timeout, 600, true) * 1000;
    const firstMs = positive('firstPollDelay', options.firstPollDelay, 2, true) * 1000;
    const pollMs = Math.max(1, positive('pollInterval', options.pollInterval, 20)) * 1000;
    const deadline = http.clock() + timeoutMs;
    let last: Order | null = null;
    let lastPrint = '';
    let delay = firstMs;
    for (;;) {
      const remaining = deadline - http.clock();
      if (remaining <= 0) break;
      const d = Math.min(delay, remaining);
      if (d > 0) await http.sleep(d);
      let order: Order;
      try {
        order = await this.#get(orderId, false);
      } catch (e) {
        if (e instanceof Shop2TopupError && e.status === 429) {
          delay = Math.max(1, e.retryAfter ?? pollMs / 1000) * 1000;
          // §10.18: the server's wait reaches past the deadline → end now (WAIT_TIMEOUT), no read at the deadline.
          if (e.retryAfter !== null && http.clock() + delay > deadline) break;
          continue;
        }
        throw e;
      }
      last = order;
      const print = orderFingerprint(order);
      if (print !== lastPrint) {
        lastPrint = print;
        options.onUpdate?.(order);
      }
      if (order.isFinished) return order;
      delay = pollMs;
    }
    throw sdkError(
      ErrorCode.WAIT_TIMEOUT,
      `Order is still ${last ? last.status : 'not read'} after ${timeoutMs / 1000} s. It is not lost: check it later with orders.get(orderId) or wait for its webhook.`,
      { orderId, order: last },
    );
  }

  /**
   * Polls many orders with `orders/batch` (50 ids per call, one call per tick): first tick after `firstPollDelay`
   * (default 2 s), then every `pollInterval` (default 30 s), until none is pending or the timeout (default 10 min)
   * comes. Never throws on timeout: unfinished orders are in `pending`.
   */
  async waitMany(orderIds: readonly string[], options: WaitOptions = {}): Promise<WaitManyResult> {
    if (!Array.isArray(orderIds) || orderIds.some((id) => typeof id !== 'string')) {
      throw sdkError(ErrorCode.INVALID_ORDER_IDS_FORMAT, 'orderIds must be an array of order id strings.');
    }
    const http = this.#core.http;
    const timeoutMs = positive('timeout', options.timeout, 600, true) * 1000;
    const firstMs = positive('firstPollDelay', options.firstPollDelay, 2, true) * 1000;
    const pollMs = Math.max(1, positive('pollInterval', options.pollInterval, 30)) * 1000;
    const deadline = http.clock() + timeoutMs;

    let pending: string[] = [...new Set(orderIds)];
    const finished: Order[] = [];
    const notFound: string[] = [];
    const lastSeen = new Map<string, Order>();
    const prints = new Map<string, string>();
    let cursor = 0;
    let delay = firstMs;

    while (pending.length > 0) {
      const remaining = deadline - http.clock();
      if (remaining <= 0) break;
      const d = Math.min(delay, remaining);
      if (d > 0) await http.sleep(d);
      if (cursor >= pending.length) cursor = 0;
      const chunk = pending.slice(cursor, cursor + BATCH_SIZE);
      let result: { orders: Order[]; notFound: string[] };
      try {
        result = await this.#getMany(chunk, false);
      } catch (e) {
        if (e instanceof Shop2TopupError && e.status === 429) {
          delay = Math.max(1, e.retryAfter ?? pollMs / 1000) * 1000;
          // §10.18: the server's wait reaches past the deadline → stop now, no read at the deadline.
          if (e.retryAfter !== null && http.clock() + delay > deadline) break;
          continue;
        }
        throw e;
      }
      delay = pollMs;
      const done = new Set<string>();
      for (const order of result.orders) {
        if (!chunk.includes(order.id)) continue;
        lastSeen.set(order.id, order);
        const print = orderFingerprint(order);
        if (prints.get(order.id) !== print) {
          prints.set(order.id, print);
          options.onUpdate?.(order);
        }
        if (order.isFinished) {
          finished.push(order);
          done.add(order.id);
        }
      }
      for (const id of result.notFound) {
        if (chunk.includes(id) && !done.has(id)) {
          notFound.push(id);
          done.add(id);
        }
      }
      const kept = chunk.filter((id) => !done.has(id)).length;
      pending = pending.filter((id) => !done.has(id));
      cursor += kept;
    }

    const stillPending: Order[] = [];
    const unchecked: string[] = [];
    for (const id of pending) {
      const o = lastSeen.get(id);
      if (o) stillPending.push(o);
      else unchecked.push(id);
    }
    return { finished, pending: stillPending, notFound, unchecked };
  }
}

/** `webhooks.verify()`, using the client's `webhookSecret` when no `secret` is passed. */
export class WebhooksResource {
  readonly #core: Core;
  constructor(core: Core) {
    this.#core = core;
  }

  /** Verifies a delivery on its raw body. See `verifyWebhook`. */
  verify(rawBody: RawBody, signatureHeader: SignatureHeader, options: VerifyWebhookOptions = {}): WebhookEvent {
    const secret = options.secret ?? this.#core.webhookSecret;
    const opts: VerifyWebhookOptions = { ...options };
    if (secret !== undefined) opts.secret = secret;
    if (opts.now === undefined) opts.now = this.#core.http.clock();
    return verifyWebhook(rawBody, signatureHeader, opts);
  }
}

const INSPECT = Symbol.for('nodejs.util.inspect.custom');

/**
 * The Shop2Topup Reseller API client.
 *
 * ```ts
 * const s2t = new Shop2Topup({ apiKey: process.env.SHOP2TOPUP_API_KEY });
 * ```
 */
export class Shop2Topup {
  readonly account: AccountResource;
  readonly catalog: CatalogResource;
  readonly players: PlayersResource;
  readonly orders: OrdersResource;
  readonly webhooks: WebhooksResource;
  /** The public half of the key (safe to log). */
  readonly keyId: string;
  readonly baseUrl: string;

  /** A new random order id (UUID v4). Same as the named export `newOrderId()`. */
  static newOrderId(): string {
    return randomUUID();
  }

  constructor(options: Shop2TopupOptions = {}) {
    const rawKey = options.apiKey ?? readEnv('SHOP2TOPUP_API_KEY');
    const apiKey = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!API_KEY.test(apiKey)) {
      throw sdkError(
        ErrorCode.INVALID_API_KEY_FORMAT,
        rawKey === undefined || rawKey === ''
          ? 'No API key: pass { apiKey } or set SHOP2TOPUP_API_KEY. It looks like <keyId>.<secret>.'
          : 'The API key does not look like <keyId>.<secret> (one dot, both parts non-empty, no spaces).',
      );
    }

    const rawBase = options.baseUrl ?? readEnv('SHOP2TOPUP_BASE_URL') ?? DEFAULT_BASE_URL;
    const baseUrl = String(rawBase).trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^/\s]+/i.test(baseUrl)) {
      throw new TypeError('Shop2Topup: baseUrl must be an http(s) URL');
    }

    const maxRetries = options.maxRetries ?? 2;
    if (!Number.isInteger(maxRetries) || maxRetries < 0) {
      throw new TypeError('Shop2Topup: maxRetries must be an integer ≥ 0');
    }

    const fetchFn: FetchLike | undefined =
      options.fetch ??
      (typeof globalThis.fetch === 'function'
        ? (url, init) => globalThis.fetch(url, init as RequestInit) as unknown as ReturnType<FetchLike>
        : undefined);
    if (!fetchFn) throw new TypeError('Shop2Topup: no global fetch (Node 18+ needed), pass options.fetch');

    const http = new Http({
      apiKey,
      baseUrl,
      timeout: positive('timeout', options.timeout, 30),
      maxRetries,
      maxRetryWait: positive('maxRetryWait', options.maxRetryWait, 30, true),
      userAgent: options.userAgent,
      webhookSecret: options.webhookSecret,
      fetch: fetchFn,
      clock: options.clock ?? Date.now,
      sleep: options.sleep ?? defaultSleep,
    });
    const catalogCache = positive('catalogCache', options.catalogCache, 300, true);
    const core: Core = {
      http,
      webhookSecret: options.webhookSecret,
      catalogCache: catalogCache > 0 ? new CatalogCache(catalogCache * 1000, http.clock) : undefined,
    };

    this.keyId = apiKey.slice(0, apiKey.indexOf('.'));
    this.baseUrl = baseUrl;
    this.account = new AccountResource(core);
    this.catalog = new CatalogResource(core);
    this.players = new PlayersResource(core);
    this.orders = new OrdersResource(core);
    this.webhooks = new WebhooksResource(core);
  }

  /** Masked: `Shop2Topup(keyId=…, apiKey=…****)`. The key never appears. */
  toString(): string {
    return `Shop2Topup(keyId=${this.keyId}, apiKey=${this.keyId}.****, baseUrl=${this.baseUrl})`;
  }

  toJSON(): Record<string, string> {
    return { keyId: this.keyId, apiKey: `${this.keyId}.****`, baseUrl: this.baseUrl };
  }

  [INSPECT](): string {
    return this.toString();
  }
}
