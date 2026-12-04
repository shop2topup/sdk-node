// Test helpers: a scripted fake fetch and a fake clock. No network, no real waiting.
import { existsSync } from 'node:fs';
import { Shop2Topup } from '../../dist/esm/index.js';

/** URL of a spec file: spec/ sits next to the package in the public sdk-node repo, one level up in the source repo. */
export function specUrl(name) {
  const local = new URL(`../../spec/${name}`, import.meta.url);
  return existsSync(local) ? local : new URL(`../../../spec/${name}`, import.meta.url);
}

export const BASE = 'https://api.test/endpoints/v1';
export const KEY_ID = 'kid_test01';
export const KEY_SECRET = 'S3cretPart_9f8e7d6c5b4a3210';
export const KEY = `${KEY_ID}.${KEY_SECRET}`;

/** A JSON Response. */
export function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** A text Response. */
export function text(status, body, headers = {}) {
  return new Response(body, { status, headers });
}

/** A server error body. */
export function errBody(code, extra = {}) {
  return {
    success: false,
    error: { code, message: `${code} message`, action: 'FIX_INPUT', retryable: false, retry_after: null, ...extra },
  };
}

/**
 * Scripted fetch. Each call consumes the next responder: a Response, an Error (thrown = transport failure),
 * the string 'hang' (never answers until aborted), or a function (req) => one of those.
 */
export function fakeFetch(...responders) {
  const calls = [];
  const queue = [...responders];
  const fn = async (url, init) => {
    const req = {
      url,
      path: url.startsWith(BASE) ? url.slice(BASE.length) : url,
      method: init.method,
      headers: { ...init.headers },
      body: init.body,
      redirect: init.redirect,
    };
    calls.push(req);
    if (queue.length === 0) throw new Error(`fake fetch: unexpected call ${init.method} ${url}`);
    let r = queue.shift();
    if (typeof r === 'function') r = await r(req);
    if (r === 'hang') {
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => {
          const e = new Error('This operation was aborted');
          e.name = 'AbortError';
          reject(e);
        });
      });
    }
    if (r instanceof Error) throw r;
    return r;
  };
  fn.calls = calls;
  fn.remaining = () => queue.length;
  return fn;
}

/** A fake clock: `sleep` advances `now` at once and records each duration (ms). */
export function fakeClock(start = Date.parse('2026-12-02T10:00:00.000Z')) {
  const clock = { now: start, sleeps: [] };
  clock.clock = () => clock.now;
  clock.sleep = async (ms) => {
    clock.sleeps.push(ms);
    clock.now += ms;
  };
  return clock;
}

/** A client wired to a fake fetch and a fake clock. */
export function makeClient(fetch, clock = fakeClock(), extra = {}) {
  const client = new Shop2Topup({ apiKey: KEY, baseUrl: BASE, fetch, clock: clock.clock, sleep: clock.sleep, ...extra });
  return { client, clock, fetch };
}

/** Runs fn and returns the error it throws (fails when it does not throw). */
export async function catchErr(fn) {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  throw new Error('expected an error, none thrown');
}

export function orderRaw(over = {}) {
  return {
    order_id: '0b6f3c2e-6a51-4d7e-9a43-1f2d3c4b5a69',
    status: 'pending',
    player_id: '123456789',
    player_name: 'ProGamer99',
    subcategory_name: 'FF 100 Diamonds',
    quantity: 1,
    charged_amount: '0.950000',
    currency: 'USD',
    created_at: '2026-12-02T10:00:00Z',
    completed_at: null,
    ...over,
  };
}
