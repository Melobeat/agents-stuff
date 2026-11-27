import type { FetchFormat } from "./lib.ts";

export interface CacheablePage {
  text: string;
}

export interface PageCacheOptions<T> {
  ttlMs: number;
  maxEntries: number;
  maxTotalChars: number;
  /** Memory cost of one entry. Defaults to the character length of `text`. */
  sizeOf?: (page: T) => number;
  /** Return false to return a result without keeping it (e.g. a partial response). */
  cacheable?: (page: T) => boolean;
  now?: () => number;
}

export interface CacheRun<T> {
  page: T;
  cached: boolean;
}

export interface RunOptions {
  signal?: AbortSignal;
}

interface Inflight<T> {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
  abandoned: boolean;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}

/** Race a shared load against one caller's signal without cancelling the load for others. */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortReason(signal));

  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener("abort", onAbort);
    const onAbort = (): void => {
      cleanup();
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * A small TTL + LRU cache with in-flight dedupe. The total-character budget
 * lets long pages be cached without letting 20 multi-megabyte pages pile up in
 * memory.
 *
 * Concurrent callers share one loader, but each caller has its own abortable
 * wait: one caller's timeout or cancellation does not cancel the load for the
 * others. The shared load is aborted only when every waiter has gone away.
 */
export function createPageCache<T>(options: PageCacheOptions<T>) {
  const entries = new Map<string, { at: number; size: number; page: T }>();
  const inflight = new Map<string, Inflight<T>>();
  const now = options.now ?? (() => Date.now());
  const sizeOf = options.sizeOf ?? ((page: T) => (page as { text?: string }).text?.length ?? 0);
  let totalChars = 0;

  function remove(key: string): void {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    totalChars -= entry.size;
  }

  function get(key: string): T | undefined {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (now() - entry.at > options.ttlMs) {
      remove(key);
      return undefined;
    }
    // Refresh LRU position without changing the timestamp.
    entries.delete(key);
    entries.set(key, entry);
    return entry.page;
  }

  function set(key: string, page: T): void {
    const size = sizeOf(page);
    if (size > options.maxTotalChars) return;
    remove(key);
    entries.set(key, { at: now(), size, page });
    totalChars += size;
    while (entries.size > options.maxEntries || totalChars > options.maxTotalChars) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      remove(oldest);
    }
  }

  function run(
    key: string,
    loader: (signal: AbortSignal) => Promise<T>,
    runOptions: RunOptions = {},
  ): Promise<CacheRun<T>> {
    if (runOptions.signal?.aborted) return Promise.reject(abortReason(runOptions.signal));

    const hit = get(key);
    if (hit) return Promise.resolve({ page: hit, cached: true });

    let entry = inflight.get(key);
    if (!entry) {
      const controller = new AbortController();
      const promise = Promise.resolve().then(() => loader(controller.signal));
      entry = { promise, controller, waiters: 0, abandoned: false };
      inflight.set(key, entry);

      const current = entry;
      promise
        .then((page) => {
          if (!current.abandoned && (options.cacheable?.(page) ?? true)) set(key, page);
        })
        .catch(() => {
          // The error is delivered to each waiter through `promise`.
        })
        .finally(() => {
          if (inflight.get(key) === current) inflight.delete(key);
        });
    }

    const shared = entry;
    shared.waiters++;
    return abortable(shared.promise, runOptions.signal)
      .then((page) => ({ page, cached: false }))
      .finally(() => {
        shared.waiters--;
        if (shared.waiters === 0) {
          // Nobody is waiting. Stop the shared work and detach it so a later
          // call starts fresh instead of joining a load nobody wants.
          shared.abandoned = true;
          shared.controller.abort();
          if (inflight.get(key) === shared) inflight.delete(key);
        }
      });
  }

  return {
    get,
    set,
    run,
    clear(): void {
      entries.clear();
      totalChars = 0;
      for (const entry of inflight.values()) {
        entry.abandoned = true;
        entry.controller.abort();
      }
      inflight.clear();
    },
    size(): number {
      return entries.size;
    },
    totalChars(): number {
      return totalChars;
    },
  };
}

export type PageCache<T extends CacheablePage> = ReturnType<typeof createPageCache<T>>;

/** Include every input that changes the page result, including private-network policy. */
export function cacheKey(url: string, format: FetchFormat, selector: string | undefined, allowPrivate: boolean): string {
  return `${allowPrivate ? "1" : "0"}\u0000${format}\u0000${selector ?? ""}\u0000${url}`;
}

/** The raw response is format-independent; extraction is cached separately per format/selector. */
export function rawCacheKey(url: string, allowPrivate: boolean): string {
  return `${allowPrivate ? "1" : "0"}\u0000raw\u0000${url}`;
}

export interface FailureCacheOptions {
  ttlMs: number;
  maxEntries: number;
  now?: () => number;
}

/** A short negative cache: stop a model from re-requesting the same failing URL immediately. */
export function createFailureCache<T extends Error>(options: FailureCacheOptions) {
  const entries = new Map<string, { at: number; failure: T }>();
  const now = options.now ?? (() => Date.now());

  function remove(key: string): void {
    entries.delete(key);
  }

  function get(key: string): T | undefined {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (now() - entry.at > options.ttlMs) {
      remove(key);
      return undefined;
    }
    entries.delete(key);
    entries.set(key, entry);
    return entry.failure;
  }

  function set(key: string, failure: T): void {
    remove(key);
    entries.set(key, { at: now(), failure });
    while (entries.size > options.maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      remove(oldest);
    }
  }

  return {
    get,
    set,
    clear(): void {
      entries.clear();
    },
    size(): number {
      return entries.size;
    },
  };
}

export type FailureCache<T extends Error> = ReturnType<typeof createFailureCache<T>>;
