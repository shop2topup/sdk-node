import { Shop2TopupError } from './errors.js';
import { isUncertainOutcome } from './http.js';

/** An old list is still served this long when loading a new one fails. */
const OLD_LIST_MS = 60 * 60 * 1000;
/** While an old list is served, how long until the next try to load a new one. */
const TRY_AGAIN_MS = 60 * 1000;

type Body = Record<string, unknown>;

interface Kept {
  at: number;
  /** Not before this time when the last reload failed. */
  nextTry: number;
  body: Body;
}

/**
 * Keeps the whole catalogue lists (SDK_CONTRACT.md §10.21): the API allows 2 calls a minute per list, so
 * every filter and search is done on one kept copy. Memory only, one per client.
 */
export class CatalogCache {
  readonly #keepMs: number;
  readonly #now: () => number;
  readonly #kept = new Map<string, Kept>();
  readonly #loading = new Map<string, Promise<Body>>();

  constructor(keepMs: number, now: () => number) {
    this.#keepMs = keepMs;
    this.#now = now;
  }

  /** `load(true)` must make one attempt only: an old list is at hand, so nobody waits for retries. */
  get(key: string, load: (once: boolean) => Promise<Body>): Promise<Body> {
    const kept = this.#kept.get(key);
    const now = this.#now();
    const age = kept ? now - kept.at : -1;
    if (kept && age >= 0 && age < this.#keepMs) return Promise.resolve(kept.body);
    const old = kept && age >= 0 && age < OLD_LIST_MS ? kept : undefined;
    if (old && now < old.nextTry) return Promise.resolve(old.body);

    let loading = this.#loading.get(key);
    if (!loading) {
      loading = this.#reload(key, old, load).finally(() => this.#loading.delete(key));
      this.#loading.set(key, loading);
    }
    return loading;
  }

  async #reload(key: string, old: Kept | undefined, load: (once: boolean) => Promise<Body>): Promise<Body> {
    try {
      const body = await load(old !== undefined);
      this.#kept.set(key, { at: this.#now(), nextTry: 0, body });
      return body;
    } catch (e) {
      // Busy, down or unreachable: the old list is better than nothing. A refusal of the key or the account is not hidden.
      if (old && e instanceof Shop2TopupError && (e.status === 429 || isUncertainOutcome(e))) {
        old.nextTry = this.#now() + TRY_AGAIN_MS;
        return old.body;
      }
      this.#kept.delete(key);
      throw e;
    }
  }
}
