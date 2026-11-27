import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Value } from "typebox/value";
import { FetchFailure } from "../errors.ts";
import { fetchPage, webfetchTool } from "../index.ts";

const ARTICLE = `<!doctype html>
<html>
<head><title>Integration Article — Fixture</title></head>
<body>
<nav>NAVIGATION SHOULD DISAPPEAR</nav>
<article>
  <h1>Integration Article</h1>
  <p>The first paragraph contains enough words to be recognized as an article body by the local reader extractor.</p>
  <p>The second paragraph continues the fixture with additional prose so extraction produces a useful result.</p>
  ${Array.from(
    { length: 14 },
    (_, index) =>
      `<p>Section ${index + 1} adds distinct local prose so the extracted article is comfortably longer than one tool chunk and can be continued with an exact offset.</p>`,
  ).join("\n  ")}
</article>
<footer>FOOTER SHOULD DISAPPEAR</footer>
</body>
</html>`;

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

async function startServer(handler: Handler): Promise<{ server: ReturnType<typeof createServer>; port: number }> {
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

async function startFixture(): Promise<{ server: ReturnType<typeof createServer>; port: number; requests: () => number }> {
  let count = 0;
  const { server, port } = await startServer((_request, response) => {
    count++;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(ARTICLE);
  });
  return { server, port, requests: () => count };
}

async function stopServer(server: ReturnType<typeof createServer>): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function allowPrivate(t: { after(callback: () => void): void }): void {
  const previous = process.env.PI_WEBFETCH_ALLOW_PRIVATE;
  process.env.PI_WEBFETCH_ALLOW_PRIVATE = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEBFETCH_ALLOW_PRIVATE;
    else process.env.PI_WEBFETCH_ALLOW_PRIVATE = previous;
  });
}

function call(params: Record<string, unknown>, id = "call") {
  return webfetchTool.execute(id, params as any, undefined, undefined, {} as any);
}

function textOf(result: Awaited<ReturnType<typeof call>>): string {
  return result.content[0]?.type === "text" ? result.content[0].text : "";
}

test("the tool exposes annotations, an output schema, and typed details", () => {
  assert.deepEqual(webfetchTool.annotations, { readOnlyHint: true, openWorldHint: true });
  assert.ok(webfetchTool.outputSchema);
  assert.equal(webfetchTool.name, "webfetch");
  assert.equal(typeof webfetchTool.execute, "function");
});

test("fetchPage extracts locally and caches identical requests", async (t) => {
  const { server, port, requests } = await startFixture();
  t.after(() => stopServer(server));
  const url = `http://127.0.0.1:${port}/article`;

  const first = await fetchPage({ url, format: "markdown", timeoutMs: 5000, allowPrivate: true });
  assert.equal(first.extracted, true);
  assert.equal(first.cached, false);
  assert.equal(first.status, 200);
  assert.match(first.text, /first paragraph/i);
  assert.match(first.text, /second paragraph/i);
  assert.doesNotMatch(first.text, /NAVIGATION SHOULD DISAPPEAR/);
  assert.doesNotMatch(first.text, /FOOTER SHOULD DISAPPEAR/);

  const second = await fetchPage({ url, format: "markdown", timeoutMs: 5000, allowPrivate: true });
  assert.equal(second.cached, true);
  assert.equal(second.text, first.text);
  assert.equal(requests(), 1);
});

test("raw responses are cached across markdown, text, and html", async (t) => {
  const { server, port, requests } = await startFixture();
  t.after(() => stopServer(server));
  const url = `http://127.0.0.1:${port}/formats`;

  await fetchPage({ url, format: "markdown", timeoutMs: 5000, allowPrivate: true });
  await fetchPage({ url, format: "text", timeoutMs: 5000, allowPrivate: true });
  const html = await fetchPage({ url, format: "html", timeoutMs: 5000, allowPrivate: true });

  assert.match(html.text, /Integration Article/);
  assert.equal(requests(), 1);
});

test("the tool returns a chunk with an exact continuation offset", async (t) => {
  const { server, port } = await startFixture();
  t.after(() => stopServer(server));
  const url = `http://127.0.0.1:${port}/chunked`;
  allowPrivate(t);

  const page = await fetchPage({ url, format: "markdown", timeoutMs: 5000, allowPrivate: true });
  const first = await call({ url, maxChars: 500 }, "call-1");
  assert.equal(first.isError, undefined);
  assert.equal(first.details?.kind, "page");
  if (first.details?.kind !== "page") return;
  assert.equal(first.details.format, "markdown");
  assert.equal(first.details.truncated, true);
  assert.ok(first.details.nextOffset! > 0);
  assert.ok(first.structuredContent);
  assert.equal(Value.Check(webfetchTool.outputSchema!, first.structuredContent), true);
  assert.equal(first.structuredContent.text, textOf(first));
  assert.equal(first.structuredContent.chunkStart, 0);
  assert.equal(first.structuredContent.chunkEnd, first.details.chunkEnd);
  assert.equal(first.structuredContent.textId, first.details.textId);
  assert.ok(textOf(first).length <= 500);

  const firstText = textOf(first);
  const firstMarker = firstText.indexOf("\n\n[webfetch: chars ");
  assert.ok(firstMarker > 0);
  // The first chunk has a title prefix; the page slice starts after it.
  assert.ok(firstText.slice(0, firstMarker).endsWith(page.text.slice(0, first.details.nextOffset!)));

  const second = await call(
    { url, offset: first.details.nextOffset, maxChars: 500, textId: first.details.textId },
    "call-2",
  );
  assert.equal(second.isError, undefined);
  assert.equal(second.details?.kind, "page");
  if (second.details?.kind !== "page") return;
  assert.ok(second.structuredContent);
  assert.equal(second.structuredContent.text, textOf(second));
  assert.equal(second.structuredContent.chunkStart, first.details.nextOffset);
  assert.ok(textOf(second).length <= 500);

  const secondText = textOf(second);
  const secondMarker = secondText.indexOf("\n\n[webfetch: chars ");
  const secondBody = secondMarker === -1 ? secondText : secondText.slice(0, secondMarker);
  const expectedEnd = second.details.nextOffset ?? page.text.length;
  assert.equal(secondBody, page.text.slice(first.details.nextOffset!, expectedEnd));
});

test("textId rejects a mismatched continuation and a different format", async (t) => {
  const { server, port } = await startFixture();
  t.after(() => stopServer(server));
  const url = `http://127.0.0.1:${port}/identity`;
  allowPrivate(t);

  const first = await call({ url, maxChars: 500 }, "identity-1");
  assert.equal(first.details?.kind, "page");
  if (first.details?.kind !== "page") return;

  const mismatch = await call(
    { url, offset: first.details.nextOffset, maxChars: 500, textId: "000000000000" },
    "identity-2",
  );
  assert.equal(mismatch.isError, true);
  assert.equal(mismatch.details?.kind, "offset");
  if (mismatch.details?.kind !== "offset") return;
  assert.match(mismatch.details.error, /textId/);

  const otherFormat = await call(
    { url, format: "html", offset: first.details.nextOffset, maxChars: 500, textId: first.details.textId },
    "identity-3",
  );
  assert.equal(otherFormat.isError, true);
  assert.equal(otherFormat.details?.kind, "offset");
  if (otherFormat.details?.kind !== "offset") return;
  assert.match(otherFormat.details.error, /textId/);
});

test("an error result stays isError and has no structuredContent", async () => {
  const result = await call({ url: "http://127.0.0.1:2/" }, "error-shape");
  assert.equal(result.isError, true);
  assert.equal(result.details?.kind, "error");
  assert.equal(result.structuredContent, undefined);
  if (result.details?.kind !== "error") return;
  assert.equal(result.details.fetchKind, "blocked");
  assert.match(result.details.error, /^\[webfetch:blocked\]/);
});

test("the tool slices chunks exactly and preserves a whitespace boundary", async (t) => {
  const body = `${"x".repeat(387)}  ${"y".repeat(200)}`;
  const { server, port } = await startServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    response.end(body);
  });
  t.after(() => stopServer(server));
  const url = `http://127.0.0.1:${port}/text`;
  allowPrivate(t);

  const page = await fetchPage({ url, format: "text", timeoutMs: 5000, allowPrivate: true });
  const result = await call({ url, format: "text", maxChars: 500 }, "call-whitespace");
  assert.equal(result.isError, undefined);
  assert.equal(result.details?.kind, "page");
  if (result.details?.kind !== "page") return;
  assert.equal(result.details.truncated, true);

  const text = textOf(result);
  const marker = text.indexOf("\n\n[webfetch: chars ");
  assert.ok(marker > 0);
  const chunk = text.slice(0, marker);
  assert.match(chunk, / +$/);
  assert.equal(chunk, body.slice(0, result.details.nextOffset!));

  const second = await call(
    { url, format: "text", offset: result.details.nextOffset, maxChars: 500, textId: result.details.textId },
    "call-whitespace-2",
  );
  assert.equal(second.isError, undefined);
  assert.equal(chunk + textOf(second), page.text);
});

test("a whitespace-only chunk is preserved instead of becoming a placeholder", async (t) => {
  const body = `${" ".repeat(600)}<p>hello</p>`;
  const { server, port } = await startServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(body);
  });
  t.after(() => stopServer(server));
  const url = `http://127.0.0.1:${port}/spaces`;
  allowPrivate(t);

  const page = await fetchPage({ url, format: "html", timeoutMs: 5000, allowPrivate: true });
  const first = await call({ url, format: "html", maxChars: 500 }, "spaces-1");
  assert.equal(first.isError, undefined);
  assert.equal(first.details?.kind, "page");
  if (first.details?.kind !== "page") return;

  const firstText = textOf(first);
  const marker = firstText.indexOf("\n\n[webfetch: chars ");
  assert.ok(marker > 0);
  const chunk = firstText.slice(0, marker);
  assert.match(chunk, /^ +$/);
  assert.equal(chunk, page.text.slice(0, first.details.chunkEnd));
  assert.doesNotMatch(firstText, /no text content/);

  const second = await call(
    { url, format: "html", offset: first.details.nextOffset, maxChars: 500, textId: first.details.textId },
    "spaces-2",
  );
  assert.equal(second.isError, undefined);
  assert.equal(chunk + textOf(second), page.text);
});

test("a cut response notes the truncation only on the first chunk", async (t) => {
  const big = "a".repeat(6 * 1024 * 1024);
  const { server, port } = await startServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-length": String(big.length) });
    response.end(big);
  });
  t.after(() => stopServer(server));
  const url = `http://127.0.0.1:${port}/big`;
  allowPrivate(t);

  const page = await fetchPage({ url, format: "text", timeoutMs: 5000, allowPrivate: true });
  assert.equal(page.cut, true);

  const first = await call({ url, format: "text", maxChars: 500 }, "cut-1");
  assert.equal(first.isError, undefined);
  assert.equal(first.details?.kind, "page");
  if (first.details?.kind !== "page") return;
  assert.match(textOf(first), /response larger than 5 MB and was cut/);
  assert.equal(first.structuredContent?.notes.length, 1);

  const second = await call(
    { url, format: "text", offset: first.details.nextOffset, maxChars: 500, textId: first.details.textId },
    "cut-2",
  );
  assert.equal(second.isError, undefined);
  assert.equal(second.details?.kind, "page");
  if (second.details?.kind !== "page") return;
  assert.doesNotMatch(textOf(second), /response larger than/);
  assert.equal(second.structuredContent?.notes.length, 1);

  const marker = textOf(second).indexOf("\n\n[webfetch: chars ");
  const secondBody = marker === -1 ? textOf(second) : textOf(second).slice(0, marker);
  assert.equal(
    secondBody,
    page.text.slice(first.details.nextOffset!, second.details.nextOffset ?? page.text.length),
  );
});

test("a recent failure is not re-requested from the network", async (t) => {
  let requests = 0;
  const { server, port } = await startServer((_request, response) => {
    requests++;
    response.writeHead(404, { "content-type": "text/html" });
    response.end("<h1>missing</h1>");
  });
  t.after(() => stopServer(server));
  const url = `http://127.0.0.1:${port}/missing`;
  allowPrivate(t);

  const first = await call({ url }, "missing-1");
  assert.equal(first.isError, true);
  assert.equal(requests, 1);

  const second = await call({ url }, "missing-2");
  assert.equal(second.isError, true);
  assert.equal(requests, 1);
  assert.equal(second.details?.kind, "error");
  if (second.details?.kind !== "error") return;
  assert.match(second.details.error, /moments ago/);
});

test("a redirect to a 404 reports the requested and final URLs", async (t) => {
  const { server, port } = await startServer((request, response) => {
    if (request.url === "/start") {
      response.writeHead(302, { location: "/missing" });
      response.end();
      return;
    }
    response.writeHead(404, { "content-type": "text/html" });
    response.end("<h1>missing</h1>");
  });
  t.after(() => stopServer(server));
  const url = `http://127.0.0.1:${port}/start`;
  allowPrivate(t);

  const result = await call({ url }, "redirect-404");
  assert.equal(result.isError, true);
  assert.equal(result.details?.kind, "error");
  if (result.details?.kind !== "error") return;
  assert.equal(result.details.status, 404);
  assert.ok(result.details.requestedUrl?.endsWith("/start"));
  assert.ok(result.details.finalUrl?.endsWith("/missing"));
  assert.match(result.details.error, /^\[webfetch:status 404\]/);
  assert.match(result.details.error, /redirected from/);
});

test("a title-only page and a bot wall are error results", async (t) => {
  const empty = `<!doctype html><html><head><title>Only a title</title></head><body>${'<div class="spacer"></div>'.repeat(400)}</body></html>`;
  const emptyServer = await startServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(empty);
  });
  t.after(() => stopServer(emptyServer.server));
  allowPrivate(t);

  const emptyResult = await call({ url: `http://127.0.0.1:${emptyServer.port}/empty` }, "empty-page");
  assert.equal(emptyResult.isError, true);
  assert.equal(emptyResult.details?.kind, "error");
  if (emptyResult.details?.kind !== "error") return;
  assert.equal(emptyResult.details.fetchKind, "empty");
  assert.match(emptyResult.details.error, /^\[webfetch:empty\]/);

  const shellBody = "<p>You signed in with another tab or window. Reload to refresh your session. You signed out in another tab or window. Reload to refresh your session.</p>".repeat(8);
  const shell = `<!doctype html><html><head><title>Home · octocat/Hello-World Wiki · GitHub</title></head><body><article><h1>Home</h1>${shellBody}</article></body></html>`;
  const wallServer = await startServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(shell);
  });
  t.after(() => stopServer(wallServer.server));

  const wallResult = await call({ url: `http://127.0.0.1:${wallServer.port}/wiki` }, "bot-wall");
  assert.equal(wallResult.isError, true);
  assert.equal(wallResult.details?.kind, "error");
  if (wallResult.details?.kind !== "error") return;
  assert.equal(wallResult.details.fetchKind, "blocked");
  assert.match(wallResult.details.error, /GitHub login shell/);
});

test("PI_WEBFETCH_USER_AGENT overrides the default user agent", async (t) => {
  let seen: string | undefined;
  const { server, port } = await startServer((request, response) => {
    seen = request.headers["user-agent"];
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    response.end("custom agent fixture text");
  });
  t.after(() => stopServer(server));
  allowPrivate(t);

  const previous = process.env.PI_WEBFETCH_USER_AGENT;
  process.env.PI_WEBFETCH_USER_AGENT = "custom-agent/1.0";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEBFETCH_USER_AGENT;
    else process.env.PI_WEBFETCH_USER_AGENT = previous;
  });

  await fetchPage({
    url: `http://127.0.0.1:${port}/user-agent`,
    format: "text",
    timeoutMs: 5000,
    allowPrivate: true,
  });
  assert.equal(seen, "custom-agent/1.0");
});

test("a large page times out during extraction instead of blocking", async (t) => {
  // Many small elements make the synchronous reader slow on this device: this
  // fixture is ~750 KB and took ~21 s to extract before the worker/timeout.
  const row = (index: number) =>
    `<div class="row"><span class="k">key${index}</span><span class="v">value ${index} with some prose words</span><a href="https://example.com/${index}">link</a></div>`;
  const html = `<!doctype html><html><head><title>Large extraction fixture</title></head><body><article>${Array.from(
    { length: 5000 },
    (_, index) => row(index),
  ).join("\n")}</article></body></html>`;
  assert.ok(html.length > 500_000);
  const { server, port } = await startServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
  });
  t.after(() => stopServer(server));

  const started = Date.now();
  await assert.rejects(
    fetchPage({
      url: `http://127.0.0.1:${port}/large`,
      format: "markdown",
      timeoutMs: 1000,
      allowPrivate: true,
    }),
    (error: unknown) => {
      assert.ok(error instanceof FetchFailure);
      assert.equal(error.kind, "timeout");
      assert.match(error.message, /timed out|extracting/i);
      return true;
    },
  );
  assert.ok(Date.now() - started < 5000, "extraction timeout must return promptly");
});

test("binary octet-stream bodies are rejected instead of returned as text", async (t) => {
  const png = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01,
  ]);
  const { server, port } = await startServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(png.length) });
    response.end(png);
  });
  t.after(() => stopServer(server));

  await assert.rejects(
    fetchPage({
      url: `http://127.0.0.1:${port}/image.png`,
      format: "text",
      timeoutMs: 5000,
      allowPrivate: true,
    }),
    (error: unknown) => {
      assert.ok(error instanceof FetchFailure);
      assert.equal(error.kind, "content-type");
      assert.match(error.message, /binary/i);
      return true;
    },
  );
});

test("maxChars caps a long title plus fallback note", async (t) => {
  const documentTitle = `A deliberately long document title ${"detail ".repeat(25)}`.slice(0, 200);
  const shownTitle = `A long but valid page title ${"that still consumes room ".repeat(6)}`.slice(0, 150);
  const extra = Array.from(
    { length: 30 },
    (_, index) =>
      `Paragraph ${index} contains enough prose to make the fallback text comfortably longer than five hundred characters and more than forty words.`,
  ).join(" ");
  const html = `<!doctype html><html><head><title>${documentTitle}</title><meta property="og:title" content="${shownTitle}"></head><body><article><p>Short intro.</p></article><textarea>${extra}</textarea></body></html>`;
  const { server, port } = await startServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
  });
  t.after(() => stopServer(server));
  allowPrivate(t);

  const result = await call({ url: `http://127.0.0.1:${port}/long-title`, maxChars: 500 }, "long-title");
  assert.equal(result.isError, undefined);
  assert.equal(result.details?.kind, "page");
  if (result.details?.kind !== "page") return;
  assert.equal(result.details.extracted, false);
  assert.ok(result.details.notes.length > 0);
  assert.ok(textOf(result).length <= 500, `content length ${textOf(result).length} exceeds maxChars`);
});

test("429 exposes Retry-After in structured error details", async (t) => {
  let requests = 0;
  const { server, port } = await startServer((_request, response) => {
    requests++;
    response.writeHead(429, { "content-type": "text/plain", "retry-after": "60" });
    response.end("slow down");
  });
  t.after(() => stopServer(server));
  allowPrivate(t);
  const url = `http://127.0.0.1:${port}/limited`;

  const result = await call({ url }, "rate-limited");
  assert.equal(result.isError, true);
  assert.equal(result.details?.kind, "error");
  if (result.details?.kind !== "error") return;
  assert.equal(result.details.status, 429);
  assert.equal(result.details.retryAfter, "60 s");
  assert.match(result.details.error, /Retry-After: 60 s/);
  assert.equal(requests, 1);

  const repeat = await call({ url }, "rate-limited-2");
  assert.equal(repeat.isError, true);
  assert.equal(requests, 1);
});

test("a malformed userinfo URL is redacted in the error", async () => {
  const result = await call({ url: "user:pass@bad host" }, "userinfo");
  assert.equal(result.isError, true);
  assert.equal(result.details?.kind, "error");
  if (result.details?.kind !== "error") return;
  assert.doesNotMatch(result.details.error, /pass/i);
  assert.match(result.details.error, /\[redacted\]@/);
});

test("html mode also rejects a bot wall and an empty shell", async (t) => {
  const shellBody = "<p>You signed in with another tab or window. Reload to refresh your session.</p>".repeat(20);
  const shell = `<!doctype html><html><head><title>GitHub</title></head><body>${shellBody}</body></html>`;
  const empty = `<html><head><title>App</title></head><body><div id="root"></div></body></html>`;
  const { server, port } = await startServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(request.url === "/empty" ? empty : shell);
  });
  t.after(() => stopServer(server));
  allowPrivate(t);

  const wall = await call({ url: `http://127.0.0.1:${port}/wall`, format: "html" }, "html-wall");
  assert.equal(wall.isError, true);
  assert.equal(wall.details?.kind, "error");
  if (wall.details?.kind !== "error") return;
  assert.equal(wall.details.fetchKind, "blocked");

  const blank = await call({ url: `http://127.0.0.1:${port}/empty`, format: "html" }, "html-empty");
  assert.equal(blank.isError, true);
  assert.equal(blank.details?.kind, "error");
  if (blank.details?.kind !== "error") return;
  assert.equal(blank.details.fetchKind, "empty");
});

test("blocked private addresses surface as structured errors", async () => {
  const previous = process.env.PI_WEBFETCH_ALLOW_PRIVATE;
  delete process.env.PI_WEBFETCH_ALLOW_PRIVATE;
  try {
    const result = await call({ url: "http://127.0.0.1:1/" }, "call-blocked");
    assert.equal(result.isError, true);
    assert.equal(result.details?.kind, "error");
    if (result.details?.kind !== "error") return;
    assert.equal(result.details.fetchKind, "blocked");
    assert.match(result.details.error, /PI_WEBFETCH_ALLOW_PRIVATE=1/);
  } finally {
    if (previous === undefined) delete process.env.PI_WEBFETCH_ALLOW_PRIVATE;
    else process.env.PI_WEBFETCH_ALLOW_PRIVATE = previous;
  }
});
