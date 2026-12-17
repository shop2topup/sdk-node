import { ErrorCode } from './error-codes.js';
import { Shop2TopupError, errorFromBody, sdkError } from './errors.js';
import { isRecord } from './models.js';
import { VERSION } from './version.js';

/** The subset of a fetch `Response` the SDK reads. A global `Response` satisfies it. */
export interface FetchResponseLike {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}

/** The request the SDK hands to `fetch`. */
export interface FetchInitLike {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  redirect?: 'manual';
}

/** A `fetch`-compatible function (Node 18+ global `fetch`, undici, a test fake...). */
export type FetchLike = (url: string, init: FetchInitLike) => Promise<FetchResponseLike>;

export interface HttpConfig {
  apiKey: string;
  baseUrl: string;
  /** Per-attempt timeout, seconds. */
  timeout: number;
  maxRetries: number;
  /** Seconds. */
  maxRetryWait: number;
  userAgent?: string;
  /** The client's webhook secret, if any: redacted from response text like the key (§10.18). */
  webhookSecret?: string;
  fetch: FetchLike;
  /** Epoch milliseconds. */
  clock: () => number;
  /** Milliseconds. */
  sleep: (ms: number) => Promise<void>;
}

export type QueryValue = string | number | boolean | null | undefined;

export interface RequestSpec {
  method: 'GET' | 'POST';
  path: string;
  query?: Record<string, QueryValue>;
  /** JSON text, serialised once by the caller so every attempt sends the same bytes. */
  body?: string;
  /** false inside `wait` / `waitMany` / `listAll`: a 429 is handed back to the poll loop at once. */
  retry429?: boolean;
  /** Extra attempts for this request only. Default: the client's `maxRetries`. */
  maxRetries?: number;
  /** Set by `request`: `uncertain` becomes true once any attempt had an uncertain outcome (§10.17). */
  trace?: { uncertain: boolean };
}

/**
 * Contract §10.17: an attempt whose outcome is unknown (the request may have reached the server and
 * created an order): transport error, TIMEOUT, UNEXPECTED_RESPONSE, any 5xx.
 */
export function isUncertainOutcome(err: Shop2TopupError): boolean {
  return (
    err.code === ErrorCode.CONNECTION_ERROR ||
    err.code === ErrorCode.TIMEOUT ||
    err.code === ErrorCode.UNEXPECTED_RESPONSE ||
    err.status >= 500
  );
}

const BODY_SNIPPET = 500;

function runtimeTag(): string {
  const v = typeof process !== 'undefined' && process.versions && process.versions.node;
  return v ? `node/${v}` : 'unknown-runtime';
}

/** Parses a `Retry-After` header (delta-seconds or an HTTP date) into seconds, or null. */
export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (value === null) return null;
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Number(v);
  const at = Date.parse(v);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

function causeCode(e: unknown): string | null {
  if (!isRecord(e) && !(e instanceof Error)) return null;
  const direct = (e as { code?: unknown }).code;
  if (typeof direct === 'string') return direct;
  const inner = (e as { cause?: unknown }).cause;
  if (inner && typeof inner === 'object') {
    const c = (inner as { code?: unknown }).code;
    if (typeof c === 'string') return c;
  }
  return null;
}

function causeMessage(e: unknown): string {
  if (e instanceof Error) {
    const inner = (e as { cause?: unknown }).cause;
    const innerMsg = inner instanceof Error && inner.message ? `: ${inner.message}` : '';
    return `${e.message}${innerMsg}`;
  }
  return String(e);
}

/** Internal HTTP client: headers, timeout, the retry rules of SDK_CONTRACT.md §5. Holds the key in a private field. */
export class Http {
  readonly #apiKey: string;
  readonly #secret: string;
  readonly #webhookSecret: string;
  readonly baseUrl: string;
  readonly timeout: number;
  readonly maxRetries: number;
  readonly maxRetryWait: number;
  readonly userAgent: string;
  readonly fetch: FetchLike;
  readonly clock: () => number;
  readonly sleep: (ms: number) => Promise<void>;

  constructor(cfg: HttpConfig) {
    this.#apiKey = cfg.apiKey;
    this.#secret = cfg.apiKey.slice(cfg.apiKey.indexOf('.') + 1);
    this.#webhookSecret = typeof cfg.webhookSecret === 'string' ? cfg.webhookSecret : '';
    this.baseUrl = cfg.baseUrl;
    this.timeout = cfg.timeout;
    this.maxRetries = cfg.maxRetries;
    this.maxRetryWait = cfg.maxRetryWait;
    const own = `shop2topup-node/${VERSION} (${runtimeTag()})`;
    this.userAgent = cfg.userAgent ? `${own} ${cfg.userAgent}` : own;
    this.fetch = cfg.fetch;
    this.clock = cfg.clock;
    this.sleep = cfg.sleep;
  }

  /** Replaces the key, its secret part and the webhook secret with `****` in any text that leaves the SDK. */
  redact(text: string): string {
    let out = text;
    if (this.#apiKey && out.includes(this.#apiKey)) out = out.split(this.#apiKey).join('****');
    if (this.#secret && this.#secret.length >= 4 && out.includes(this.#secret)) out = out.split(this.#secret).join('****');
    const wh = this.#webhookSecret;
    if (wh && wh.length >= 4 && out.includes(wh)) out = out.split(wh).join('****');
    return out;
  }

  url(path: string, query?: Record<string, QueryValue>): string {
    let u = this.baseUrl + path;
    if (query) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null) continue;
        params.append(k, String(v));
      }
      const qs = params.toString();
      if (qs) u += '?' + qs;
    }
    return u;
  }

  /** Sends the request with the §5 retry rules. Resolves with the parsed JSON object of a 2xx answer. */
  async request(spec: RequestSpec): Promise<Record<string, unknown>> {
    const url = this.url(spec.path, spec.query);
    const maxRetries = spec.maxRetries ?? this.maxRetries;
    let retries = 0;
    for (;;) {
      try {
        return await this.attempt(url, spec);
      } catch (e) {
        if (!(e instanceof Shop2TopupError)) throw e;
        if (spec.trace && isUncertainOutcome(e)) spec.trace.uncertain = true;
        const delay = this.retryDelayMs(e, retries + 1, spec.retry429 !== false);
        if (delay === null || retries >= maxRetries) throw e;
        retries += 1;
        await this.sleep(delay);
      }
    }
  }

  /**
   * §5: how long to wait before retry number `n` (1-based), or null when the error is not retried.
   * - transport failure / TIMEOUT → 0.5 s × 2^(n-1) + up to 250 ms jitter;
   * - UNEXPECTED_RESPONSE below 500 (a 3xx, an unclassified 4xx, a 2xx without the documented shape) → never (§10.18),
   *   except a 429 with a `Retry-After` ≤ maxRetryWait (a proxy's rate limit): wait it, then retry;
   * - a `retryAfter` above `maxRetryWait` → never (throw at once);
   * - HTTP 5xx → the server's `retryAfter` when it gave one, else the back-off above;
   * - `retryable` with a `retryAfter` → `retryAfter` + jitter (429 buckets, PLAYER_BUSY, PRICING_UPDATING);
   * - everything else → never.
   */
  retryDelayMs(err: Shop2TopupError, n: number, allow429: boolean): number | null {
    if (err.status === 429 && !allow429) return null;
    if (err.code === ErrorCode.CONNECTION_ERROR || err.code === ErrorCode.TIMEOUT) return this.backoff(n);
    // §10.18: except a 429 with a Retry-After (a proxy's rate limit without our envelope), handled below.
    if (err.code === ErrorCode.UNEXPECTED_RESPONSE && err.status < 500 && err.status !== 429) return null;
    if (err.retryAfter !== null && err.retryAfter > this.maxRetryWait) return null;
    if (err.status >= 500) return err.retryAfter !== null ? err.retryAfter * 1000 + jitter() : this.backoff(n);
    if (err.retryable && err.retryAfter !== null) return err.retryAfter * 1000 + jitter();
    return null;
  }

  private backoff(n: number): number {
    return 500 * 2 ** (n - 1) + jitter();
  }

  private async attempt(url: string, spec: RequestSpec): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#apiKey}`,
      Accept: 'application/json',
      'User-Agent': this.userAgent,
    };
    if (spec.method === 'POST') headers['Content-Type'] = 'application/json';

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(1, Math.round(this.timeout * 1000)));

    const where = `${spec.method} ${spec.path}`;
    let res: FetchResponseLike;
    let text: string;
    let redirected = false;
    try {
      const init: FetchInitLike = { method: spec.method, headers, signal: controller.signal, redirect: 'manual' };
      if (spec.body !== undefined) init.body = spec.body;
      res = await this.fetch(url, init);
      // §10.18: a 3xx is decided from the status alone. Its body is only a diagnostic snippet, so a failed
      // read of it is still UNEXPECTED_RESPONSE (never a retried transport error).
      if (res.status >= 300 && res.status < 400) {
        redirected = true;
        try {
          text = await res.text();
        } catch {
          text = '';
        }
      } else {
        text = await res.text();
      }
    } catch (e) {
      if (timedOut) {
        throw sdkError(ErrorCode.TIMEOUT, `No answer from the Shop2Topup API within ${this.timeout} s (${where}).`);
      }
      const code = causeCode(e);
      throw sdkError(
        ErrorCode.CONNECTION_ERROR,
        `Could not reach the Shop2Topup API (${where}): ${this.redact(causeMessage(e))}`,
        { details: code ? { cause: this.redact(code) } : {} },
      );
    } finally {
      clearTimeout(timer);
    }

    const status = res.status;
    const headerRetryAfter = parseRetryAfter(res.headers.get('retry-after'), this.clock());

    // §10.18: any 3xx is UNEXPECTED_RESPONSE (never retried), whatever its body says.
    if (redirected) {
      throw this.unexpected(status, this.redact(text), headerRetryAfter, `the API answered a redirect (HTTP ${status}), which the SDK does not follow; check baseUrl`);
    }

    // The body is parsed from the exact bytes received: redaction never alters a body parsed into models
    // (§10.18) — a secret-looking substring inside an order UUID must come back unchanged.
    let body: unknown = undefined;
    let parsed = false;
    if (text.trim() !== '') {
      try {
        body = JSON.parse(text);
        parsed = true;
      } catch {
        parsed = false;
      }
    }

    if (status >= 200 && status < 300 && parsed && isRecord(body) && body['success'] !== false) {
      return body;
    }
    // Error path only: everything that goes into the error (message, details, raw, snippet) is redacted.
    if (parsed) {
      const err = errorFromBody(this.redactValue(body), status, headerRetryAfter);
      if (err) throw err;
    }
    throw this.unexpected(status, this.redact(text), headerRetryAfter, parsed ? 'the JSON is not the documented shape' : 'the body is not JSON');
  }

  /** `redact` applied to every string (keys included) of a parsed JSON value; the structure is kept. */
  private redactValue(v: unknown): unknown {
    if (typeof v === 'string') return this.redact(v);
    if (Array.isArray(v)) return v.map((x) => this.redactValue(x));
    if (isRecord(v)) {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) {
        // defineProperty: a `__proto__` key from JSON stays a plain own property.
        Object.defineProperty(out, this.redact(k), { value: this.redactValue(x), enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
    return v;
  }

  /** UNEXPECTED_RESPONSE with the first 500 characters of the body; the caller passes it already redacted. */
  unexpected(status: number, safeText: string, retryAfter: number | null, why: string): Shop2TopupError {
    return sdkError(ErrorCode.UNEXPECTED_RESPONSE, `Unexpected answer from the Shop2Topup API (HTTP ${status}): ${why}.`, {
      status,
      retryAfter,
      details: { body: safeText.slice(0, BODY_SNIPPET) },
    });
  }
}

function jitter(): number {
  return Math.floor(Math.random() * 251);
}
