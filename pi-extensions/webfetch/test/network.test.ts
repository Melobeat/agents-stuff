import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import assert from "node:assert/strict";
import { test } from "node:test";
import { FetchFailure } from "../errors.ts";
import { isBlockedIp } from "../lib.ts";
import {
  assertReachable,
  createPinnedLookup,
  fetchPinned,
} from "../network.ts";
import type { FetchPinnedOptions, LookupAddress, ResolveFn } from "../network.ts";

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

async function startServer(handler: Handler): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return { server, port };
}

async function stopServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function isFailure(kind: string, pattern?: RegExp): (error: unknown) => boolean {
  return (error) => {
    if (!(error instanceof FetchFailure) || error.kind !== kind) return false;
    return pattern ? pattern.test(error.message) : true;
  };
}

function fixedResolver(address: string, family = 4): ResolveFn {
  return async () => [{ address, family }];
}

test("assertReachable blocks loopback IP literals unless allowPrivate is set", async () => {
  const noDns: ResolveFn = async () => {
    throw new Error("resolver must not run for IP literals");
  };

  for (const [href, address, family] of [
    ["http://127.0.0.1/", "127.0.0.1", 4],
    ["http://[::1]/", "::1", 6],
  ] as const) {
    await assert.rejects(
      assertReachable(new URL(href), false, noDns),
      isFailure("blocked", /PI_WEBFETCH_ALLOW_PRIVATE=1/),
    );
    assert.deepEqual(await assertReachable(new URL(href), true, noDns), [
      { address, family },
    ]);
  }
});

test("fetchPinned dials the first validated address without resolving again", async (t) => {
  let requests = 0;
  let seenHost: string | undefined;
  const { server, port } = await startServer((request, response) => {
    requests++;
    seenHost = request.headers.host;
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("pinned ok");
  });
  t.after(() => stopServer(server));

  // Control: the second answer is in a blocked range. If the server were
  // re-resolved for the actual connection, that second answer would be used
  // (and rejected when allowPrivate is false). The pinned lookup must not ask
  // for it at all.
  const answers: LookupAddress[] = [
    { address: "127.0.0.1", family: 4 },
    { address: "203.0.113.9", family: 4 },
  ];
  let resolves = 0;
  const resolver: ResolveFn = async (hostname, options) => {
    resolves++;
    assert.equal(hostname, "pinned.test");
    assert.deepEqual(options, { all: true, verbatim: true });
    return [answers[Math.min(resolves - 1, answers.length - 1)]!];
  };

  const result = await fetchPinned(
    `http://pinned.test:${port}/`,
    AbortSignal.timeout(5000),
    { allowPrivate: true, resolver },
  );

  assert.equal(result.status, 200);
  assert.equal(new TextDecoder().decode(result.bytes), "pinned ok");
  assert.equal(result.cut, false);
  assert.equal(result.url, `http://pinned.test:${port}/`);
  assert.equal(seenHost, `pinned.test:${port}`);
  assert.equal(resolves, 1);
  assert.equal(requests, 1);
  assert.equal(isBlockedIp(answers[1]!.address), true);
});

test("fetchPinned rejects a private DNS answer before connecting when allowPrivate is false", async (t) => {
  let requests = 0;
  const { server, port } = await startServer((_request, response) => {
    requests++;
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("should not be reached");
  });
  t.after(() => stopServer(server));

  let resolves = 0;
  const resolver: ResolveFn = async (hostname) => {
    resolves++;
    assert.equal(hostname, "private.test");
    return [{ address: "127.0.0.1", family: 4 }];
  };

  await assert.rejects(
    fetchPinned(`http://private.test:${port}/`, AbortSignal.timeout(5000), {
      allowPrivate: false,
      resolver,
    }),
    isFailure("blocked", /PI_WEBFETCH_ALLOW_PRIVATE=1/),
  );
  assert.equal(resolves, 1);
  assert.equal(requests, 0);
});

test("fetchPinned aborts a resolver that never answers", async () => {
  const resolver: ResolveFn = () => new Promise(() => {});
  const started = Date.now();
  await assert.rejects(
    fetchPinned("http://hang.test/", AbortSignal.timeout(50), {
      allowPrivate: true,
      resolver,
    }),
    (error: unknown) => (error as { name?: string })?.name === "TimeoutError",
  );
  assert.ok(Date.now() - started < 2_000);
});

test("fetchPinned rejects a redirect to a non-http scheme", async (t) => {
  const { server, port } = await startServer((_request, response) => {
    response.writeHead(302, { location: "file:///etc/passwd" });
    response.end();
  });
  t.after(() => stopServer(server));

  let resolves = 0;
  const resolver: ResolveFn = async () => {
    resolves++;
    return [{ address: "127.0.0.1", family: 4 }];
  };

  await assert.rejects(
    fetchPinned(`http://redirect.test:${port}/to-file`, AbortSignal.timeout(5000), {
      allowPrivate: true,
      resolver,
    }),
    isFailure("scheme"),
  );
  assert.equal(resolves, 1);
});

test("fetchPinned stops a redirect chain longer than maxRedirects", async (t) => {
  let requests = 0;
  const { server, port } = await startServer((request, response) => {
    requests++;
    const path = new URL(request.url ?? "/", "http://local.test").pathname;
    const step = Number(path.slice("/chain/".length));
    if (step < 10) {
      response.writeHead(302, { location: `/chain/${step + 1}` });
      response.end();
    } else {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("done");
    }
  });
  t.after(() => stopServer(server));

  await assert.rejects(
    fetchPinned(`http://chain.test:${port}/chain/0`, AbortSignal.timeout(5000), {
      allowPrivate: true,
      resolver: fixedResolver("127.0.0.1"),
      maxRedirects: 2,
    }),
    isFailure("redirect", /limit 2/),
  );
  assert.equal(requests, 3);
});

test("a redirect hop to a private address is blocked when allowPrivate is false", async (t) => {
  let requests = 0;
  const paths: string[] = [];
  const { server, port } = await startServer((request, response) => {
    requests++;
    paths.push(request.url ?? "");
    response.writeHead(302, {
      location: `http://private.test:${port}/secret`,
    });
    response.end();
  });
  t.after(() => stopServer(server));

  const resolver: ResolveFn = async (hostname) => {
    assert.ok(hostname === "start.test" || hostname === "private.test");
    return [{ address: "127.0.0.1", family: 4 }];
  };

  // The first hop needs allowPrivate for the loopback fixture. The getter then
  // returns false for the redirected hop, exactly as a caller using the normal
  // boolean policy would do when reaching a private destination.
  let reads = 0;
  const options: FetchPinnedOptions = {
    resolver,
    get allowPrivate() {
      return reads++ === 0;
    },
  };

  await assert.rejects(
    fetchPinned(`http://start.test:${port}/start`, AbortSignal.timeout(5000), options),
    isFailure("blocked", /PI_WEBFETCH_ALLOW_PRIVATE=1/),
  );
  assert.equal(reads, 2);
  assert.equal(requests, 1);
  assert.deepEqual(paths, ["/start"]);
});

test("createPinnedLookup returns only pre-resolved addresses and filters families", async () => {
  const v4: LookupAddress = { address: "127.0.0.1", family: 4 };
  const v6: LookupAddress = { address: "::1", family: 6 };
  const pinned = createPinnedLookup([v4, v6]);

  let answeredSynchronously = false;
  const allPromise = new Promise<LookupAddress[]>((resolve, reject) => {
    // An unresolvable hostname proves this lookup never consults DNS.
    pinned("unresolvable.invalid", { all: true }, (error: unknown, addresses: LookupAddress[]) => {
      answeredSynchronously = true;
      if (error) reject(error);
      else resolve(addresses);
    });
  });
  assert.equal(answeredSynchronously, true);
  assert.deepEqual(await allPromise, [v4, v6]);

  const v4Promise = new Promise<LookupAddress[]>((resolve, reject) => {
    pinned("unresolvable.invalid", { all: true, family: 4 }, (error: unknown, addresses: LookupAddress[]) => {
      if (error) reject(error);
      else resolve(addresses);
    });
  });
  assert.deepEqual(await v4Promise, [v4]);

  const v6Promise = new Promise<LookupAddress[]>((resolve, reject) => {
    pinned("unresolvable.invalid", { all: true, family: 6 }, (error: unknown, addresses: LookupAddress[]) => {
      if (error) reject(error);
      else resolve(addresses);
    });
  });
  assert.deepEqual(await v6Promise, [v6]);

  const single = await new Promise<{ address: string; family: number }>((resolve, reject) => {
    pinned("unresolvable.invalid", { all: false, family: 6 }, (error: unknown, address: string, family: number) => {
      if (error) reject(error);
      else resolve({ address, family });
    });
  });
  assert.deepEqual(single, { address: "::1", family: 6 });

  const v4Only = createPinnedLookup([v4]);
  await assert.rejects(
    new Promise<LookupAddress[]>((resolve, reject) => {
      v4Only("unresolvable.invalid", { all: true, family: 6 }, (error: unknown, addresses: LookupAddress[]) => {
        if (error) reject(error);
        else resolve(addresses);
      });
    }),
    (error: unknown) => (error as { code?: string }).code === "ENOTFOUND",
  );
});

test("fetchPinned does not follow a 304 response even with a Location header", async (t) => {
  let requests = 0;
  const { server, port } = await startServer((_request, response) => {
    requests++;
    response.writeHead(304, { location: "/other" });
    response.end();
  });
  t.after(() => stopServer(server));

  const result = await fetchPinned(`http://not-modified.test:${port}/cache`, AbortSignal.timeout(5000), {
    allowPrivate: true,
    resolver: fixedResolver("127.0.0.1"),
  });

  assert.equal(result.status, 304);
  assert.equal(requests, 1);
  assert.equal(result.bytes.length, 0);
});

test("fetchPinned keeps partial bytes when the connection ends early", async (t) => {
  let requests = 0;
  const { server, port } = await startServer((_request, response) => {
    requests++;
    response.writeHead(200, { "content-type": "text/plain", "content-length": "1000" });
    response.write("a".repeat(200));
    setTimeout(() => response.socket?.destroy(), 20);
  });
  t.after(() => stopServer(server));

  const result = await fetchPinned(`http://truncated.test:${port}/partial`, AbortSignal.timeout(5000), {
    allowPrivate: true,
    resolver: fixedResolver("127.0.0.1"),
    retries: 0,
  });

  assert.equal(result.incomplete, true);
  assert.ok(result.bytes.length > 0);
  assert.ok(result.bytes.length < 1000);
  assert.equal(requests, 1);
});

test("fetchPinned retries a truncated body once", async (t) => {
  let requests = 0;
  const full = Buffer.alloc(1000, 0x62);
  const { server, port } = await startServer((_request, response) => {
    requests++;
    response.writeHead(200, { "content-type": "text/plain", "content-length": String(full.length) });
    if (requests === 1) {
      response.write(full.subarray(0, 200));
      setTimeout(() => response.socket?.destroy(), 20);
    } else {
      response.end(full);
    }
  });
  t.after(() => stopServer(server));

  const result = await fetchPinned(`http://truncated-retry.test:${port}/partial`, AbortSignal.timeout(5000), {
    allowPrivate: true,
    resolver: fixedResolver("127.0.0.1"),
    retries: 1,
    retryDelayMs: () => 1,
  });

  assert.equal(requests, 2);
  assert.equal(result.incomplete, false);
  assert.equal(result.bytes.length, 1000);
});

test("fetchPinned exposes Retry-After on 429 without retrying", async (t) => {
  let requests = 0;
  const { server, port } = await startServer((_request, response) => {
    requests++;
    response.writeHead(429, { "content-type": "text/plain", "retry-after": "60" });
    response.end("slow down");
  });
  t.after(() => stopServer(server));

  const result = await fetchPinned(`http://rate-limit.test:${port}/limited`, AbortSignal.timeout(5000), {
    allowPrivate: true,
    resolver: fixedResolver("127.0.0.1"),
    retries: 1,
    retryDelayMs: () => 1,
  });

  assert.equal(result.status, 429);
  assert.equal(result.retryAfter, "60 s");
  assert.equal(requests, 1);
  assert.equal(result.bytes.length, 0);
});

test("fetchPinned retries one 503 and returns the successful response", async (t) => {
  let requests = 0;
  const { server, port } = await startServer((_request, response) => {
    requests++;
    if (requests === 1) {
      response.writeHead(503, { "content-type": "text/plain", "retry-after": "1" });
      response.end("busy");
      return;
    }
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("recovered");
  });
  t.after(() => stopServer(server));

  const result = await fetchPinned(`http://retry-503.test:${port}/busy`, AbortSignal.timeout(5000), {
    allowPrivate: true,
    resolver: fixedResolver("127.0.0.1"),
    retries: 1,
    retryDelayMs: () => 1,
  });

  assert.equal(requests, 2);
  assert.equal(result.status, 200);
  assert.equal(new TextDecoder().decode(result.bytes), "recovered");
});

test("fetchPinned skips a 503 retry when Retry-After is too long", async (t) => {
  let requests = 0;
  const { server, port } = await startServer((_request, response) => {
    requests++;
    response.writeHead(503, { "content-type": "text/plain", "retry-after": "120" });
    response.end("busy");
  });
  t.after(() => stopServer(server));

  const result = await fetchPinned(`http://long-retry.test:${port}/busy`, AbortSignal.timeout(5000), {
    allowPrivate: true,
    resolver: fixedResolver("127.0.0.1"),
    retries: 1,
    retryDelayMs: () => 1,
  });

  assert.equal(requests, 1);
  assert.equal(result.status, 503);
  assert.equal(result.retryAfter, "120 s");
});

test("fetchPinned retries a 503 immediately when Retry-After is zero", async (t) => {
  let requests = 0;
  const { server, port } = await startServer((_request, response) => {
    requests++;
    if (requests === 1) {
      response.writeHead(503, { "content-type": "text/plain", "retry-after": "0" });
      response.end("busy");
      return;
    }
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("recovered");
  });
  t.after(() => stopServer(server));

  const result = await fetchPinned(`http://zero-retry.test:${port}/busy`, AbortSignal.timeout(5000), {
    allowPrivate: true,
    resolver: fixedResolver("127.0.0.1"),
    retries: 1,
  });

  assert.equal(requests, 2);
  assert.equal(result.status, 200);
  assert.equal(new TextDecoder().decode(result.bytes), "recovered");
});

test("fetchPinned sends a custom Accept header", async (t) => {
  let seenAccept: string | undefined;
  const { server, port } = await startServer((request, response) => {
    seenAccept = request.headers.accept;
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("ok");
  });
  t.after(() => stopServer(server));

  const accept = "text/markdown, text/plain;q=0.9";
  const result = await fetchPinned(`http://accept.test:${port}/`, AbortSignal.timeout(5000), {
    allowPrivate: true,
    resolver: fixedResolver("127.0.0.1"),
    accept,
  });

  assert.equal(result.status, 200);
  assert.equal(seenAccept, accept);
});

test("fetchPinned aborting during a retry delay rejects promptly and clears the timer", async (t) => {
  let delayRequested!: () => void;
  const inRetryDelay = new Promise<void>((resolve) => {
    delayRequested = resolve;
  });
  const { server, port } = await startServer((_request, response) => {
    response.writeHead(503, { "content-type": "text/plain" });
    response.end("busy");
  });
  t.after(() => stopServer(server));

  const timeouts = (): number =>
    process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
  const timeoutsBefore = timeouts();
  const controller = new AbortController();
  const reason = new Error("cancel retry");
  const fetch = fetchPinned(`http://retry-abort.test:${port}/busy`, controller.signal, {
    allowPrivate: true,
    resolver: fixedResolver("127.0.0.1"),
    retries: 1,
    retryDelayMs: () => {
      delayRequested();
      return 60_000;
    },
  });

  await inRetryDelay;
  // sleep() creates its timer synchronously after computing the delay.
  assert.ok(timeouts() > timeoutsBefore);
  const started = Date.now();
  controller.abort(reason);
  await assert.rejects(fetch, (error: unknown) => error === reason);
  assert.ok(Date.now() - started < 1_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(timeouts() <= timeoutsBefore);
});

test("fetchPinned caps the body at maxBytes", async (t) => {
  const body = Buffer.alloc(64, 0x61);
  const { server, port } = await startServer((_request, response) => {
    response.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": String(body.length),
    });
    response.end(body);
  });
  t.after(() => stopServer(server));

  const result = await fetchPinned(
    `http://cap.test:${port}/big`,
    AbortSignal.timeout(5000),
    { allowPrivate: true, resolver: fixedResolver("127.0.0.1"), maxBytes: 16 },
  );

  assert.equal(result.cut, true);
  assert.equal(result.bytes.length, 16);
  assert.equal(new TextDecoder().decode(result.bytes), "a".repeat(16));
});
