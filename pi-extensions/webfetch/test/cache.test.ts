import assert from "node:assert/strict";
import test from "node:test";
import { cacheKey, createFailureCache, createPageCache, rawCacheKey } from "../cache.ts";

interface Page {
  text: string;
}

test("cache expires entries by TTL", () => {
  let now = 0;
  const cache = createPageCache<Page>({ ttlMs: 100, maxEntries: 3, maxTotalChars: 100, now: () => now });
  cache.set("a", { text: "alpha" });
  assert.equal(cache.get("a")?.text, "alpha");
  now = 101;
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.size(), 0);
});

test("cache evicts least recently used entries", () => {
  const cache = createPageCache<Page>({ ttlMs: 1_000, maxEntries: 2, maxTotalChars: 100 });
  cache.set("a", { text: "a" });
  cache.set("b", { text: "b" });
  assert.equal(cache.get("a")?.text, "a");
  cache.set("c", { text: "c" });
  assert.equal(cache.get("a")?.text, "a");
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("c")?.text, "c");
});

test("cache keeps a total-character budget and skips oversized pages", () => {
  const cache = createPageCache<Page>({ ttlMs: 1_000, maxEntries: 10, maxTotalChars: 10 });
  cache.set("a", { text: "123456" });
  cache.set("b", { text: "abcdef" });
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.get("b")?.text, "abcdef");
  assert.equal(cache.totalChars(), 6);

  cache.set("huge", { text: "x".repeat(11) });
  assert.equal(cache.get("huge"), undefined);
  assert.equal(cache.totalChars(), 6);
});

test("cache key separates policy, format, selector, and canonical URL", () => {
  const base = cacheKey("https://example.com/a", "markdown", undefined, false);
  assert.notEqual(base, cacheKey("https://example.com/a", "markdown", undefined, true));
  assert.notEqual(base, cacheKey("https://example.com/a", "text", undefined, false));
  assert.notEqual(base, cacheKey("https://example.com/a", "markdown", "main", false));
  assert.notEqual(base, cacheKey("https://example.com/b", "markdown", undefined, false));
});

test("raw cache key separates policy, Accept headers, and URL", () => {
  const accept = "text/html,application/xhtml+xml";
  assert.equal(
    rawCacheKey("https://example.com/a", false, accept),
    rawCacheKey("https://example.com/a", false, accept),
  );
  assert.notEqual(
    rawCacheKey("https://example.com/a", false, accept),
    rawCacheKey("https://example.com/a", true, accept),
  );
  assert.notEqual(
    rawCacheKey("https://example.com/a", false, accept),
    rawCacheKey("https://example.com/a", false, "text/plain"),
  );
  assert.notEqual(
    rawCacheKey("https://example.com/a", false, accept),
    rawCacheKey("https://example.com/b", false, accept),
  );
});

test("sized cache entries are bounded by bytes, not characters", () => {
  const cache = createPageCache<{ bytes: Uint8Array }>({
    ttlMs: 1_000,
    maxEntries: 3,
    maxTotalChars: 10,
    sizeOf: (page) => page.bytes.length,
  });
  cache.set("a", { bytes: new Uint8Array(4) });
  cache.set("b", { bytes: new Uint8Array(4) });
  assert.equal(cache.get("a")?.bytes.length, 4);
  assert.equal(cache.totalChars(), 8);
  cache.set("c", { bytes: new Uint8Array(4) });
  assert.equal(cache.get("a")?.bytes.length, 4);
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("c")?.bytes.length, 4);
});

test("failure cache expires and evicts old failures", () => {
  let now = 0;
  const cache = createFailureCache<Error>({ ttlMs: 100, maxEntries: 2, now: () => now });
  const first = new Error("first");
  cache.set("a", first);
  assert.equal(cache.get("a"), first);
  now = 101;
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.size(), 0);

  cache.set("a", new Error("a"));
  cache.set("b", new Error("b"));
  cache.set("c", new Error("c"));
  assert.equal(cache.size(), 2);
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.get("c")?.message, "c");
});

test("cache deduplicates concurrent identical loads", async () => {
  const cache = createPageCache<Page>({ ttlMs: 1_000, maxEntries: 3, maxTotalChars: 100 });
  let calls = 0;
  let release!: (page: Page) => void;
  const gate = new Promise<Page>((resolve) => {
    release = resolve;
  });
  const loader = async () => {
    calls++;
    return gate;
  };

  const first = cache.run("key", loader);
  const second = cache.run("key", loader);
  await Promise.resolve();
  assert.equal(calls, 1);
  release({ text: "shared" });

  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.page.text, "shared");
  assert.equal(a.cached, false);
  assert.equal(b.page.text, "shared");
  assert.equal(b.cached, false); // joined an in-flight load, not a cache hit

  const third = await cache.run("key", loader);
  assert.equal(third.cached, true);
  assert.equal(third.page.text, "shared");
  assert.equal(calls, 1);
});

test("a non-cacheable page is returned but not stored", async () => {
  let calls = 0;
  const cache = createPageCache<Page>({
    ttlMs: 1_000,
    maxEntries: 3,
    maxTotalChars: 100,
    cacheable: (page) => page.text !== "partial",
  });
  const loader = async () => {
    calls++;
    return { text: "partial" };
  };

  const first = await cache.run("key", loader);
  assert.equal(first.page.text, "partial");
  assert.equal(cache.get("key"), undefined);
  const second = await cache.run("key", loader);
  assert.equal(second.page.text, "partial");
  assert.equal(calls, 2);
});

test("cache does not poison a key when the loader throws", async () => {
  const cache = createPageCache<Page>({ ttlMs: 1_000, maxEntries: 3, maxTotalChars: 100 });
  let calls = 0;
  const failing = async () => {
    calls++;
    throw new Error("boom");
  };
  await assert.rejects(cache.run("key", failing), /boom/);
  await assert.rejects(cache.run("key", failing), /boom/);
  assert.equal(calls, 2);

  const ok = await cache.run("key", async () => ({ text: "ok" }));
  assert.equal(ok.page.text, "ok");
  assert.equal(ok.cached, false);
});

test("one waiter aborting does not cancel a shared load for another", async () => {
  const cache = createPageCache<Page>({ ttlMs: 1_000, maxEntries: 3, maxTotalChars: 100 });
  let release!: (page: Page) => void;
  const gate = new Promise<Page>((resolve) => {
    release = resolve;
  });
  let sharedSignal: AbortSignal | undefined;
  const loader = async (signal: AbortSignal) => {
    sharedSignal = signal;
    return gate;
  };

  const firstController = new AbortController();
  const first = cache.run("key", loader, { signal: firstController.signal });
  const second = cache.run("key", loader);
  await Promise.resolve();

  firstController.abort();
  await assert.rejects(first);
  assert.equal(sharedSignal?.aborted, false);

  release({ text: "shared" });
  const result = await second;
  assert.equal(result.page.text, "shared");
  assert.equal(result.cached, false);
  assert.equal(cache.get("key")?.text, "shared");
});

test("the shared load aborts when every waiter has gone away", async () => {
  const cache = createPageCache<Page>({ ttlMs: 1_000, maxEntries: 3, maxTotalChars: 100 });
  let sharedSignal: AbortSignal | undefined;
  const loader = async (signal: AbortSignal) => {
    sharedSignal = signal;
    return new Promise<Page>(() => {});
  };
  const firstController = new AbortController();
  const secondController = new AbortController();
  const first = cache.run("key", loader, { signal: firstController.signal });
  const second = cache.run("key", loader, { signal: secondController.signal });
  await Promise.resolve();

  firstController.abort();
  secondController.abort();
  await assert.rejects(first);
  await assert.rejects(second);
  assert.equal(sharedSignal?.aborted, true);
  assert.equal(cache.get("key"), undefined);
});

test("a caller timeout aborts only that caller's wait", async () => {
  const cache = createPageCache<Page>({ ttlMs: 1_000, maxEntries: 3, maxTotalChars: 100 });
  const never = new Promise<Page>(() => {});
  await assert.rejects(cache.run("key", async () => never, { signal: AbortSignal.timeout(20) }));
  assert.equal(cache.get("key"), undefined);
});
