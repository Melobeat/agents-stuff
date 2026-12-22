import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { test } from "node:test";
import { FetchFailure } from "../errors.ts";
import { extract, fallbackText, looksLikeNavigation } from "../extract.ts";

function isFailure(kind: string): (error: unknown) => boolean {
  return (error) => error instanceof FetchFailure && error.kind === kind;
}

const ARTICLE = `<!doctype html>
<html>
<head><title>Inside Title — Example</title></head>
<body>
<nav>OUTSIDE NAVIGATION</nav>
<article id="entry">
  <h1>Inside Title</h1>
  <p>Inside paragraph one has enough words to look like the beginning of an article body.</p>
  <p>Inside paragraph two continues the article with more useful local content.</p>
</article>
<footer>OUTSIDE FOOTER</footer>
</body>
</html>`;

test("extract from a selector keeps only the selected article text", async () => {
  const result = await extract(ARTICLE, "https://example.com/article", "markdown", "#entry");

  assert.equal(result.extracted, true);
  assert.match(result.text, /Inside paragraph one/);
  assert.match(result.text, /Inside paragraph two/);
  assert.doesNotMatch(result.text, /OUTSIDE NAVIGATION/);
  assert.doesNotMatch(result.text, /OUTSIDE FOOTER/);
  assert.match(result.title ?? "", /Inside Title/);
});

test("invalid and unmatched selectors fail with kind selector in markdown and html modes", async () => {
  for (const format of ["markdown", "html"] as const) {
    await assert.rejects(
      extract(ARTICLE, "https://example.com/article", format, "[unclosed"),
      isFailure("selector"),
    );
    await assert.rejects(
      extract(ARTICLE, "https://example.com/article", format, "#does-not-exist"),
      isFailure("selector"),
    );
  }
});

test("html format returns the selected outerHTML or the raw input unchanged", async () => {
  const html = `<!doctype html>
<html>
<head><title>HTML Title</title></head>
<body>
<div id="pick"><p>INSIDE PICK</p></div>
<div id="other"><p>OUTSIDE OTHER</p></div>
</body>
</html>`;

  const selected = await extract(html, "https://example.com/html", "html", "#pick");
  assert.equal(selected.extracted, true);
  assert.ok(selected.words > 0);
  assert.equal(selected.title, "HTML Title");
  assert.match(selected.text, /^<div id="pick">/);
  assert.match(selected.text, /INSIDE PICK/);
  assert.doesNotMatch(selected.text, /OUTSIDE OTHER/);
  assert.doesNotMatch(selected.text, /<html/);

  const raw = await extract(html, "https://example.com/html", "html");
  assert.equal(raw.text, html);
  assert.ok(raw.words > 0);
  assert.equal(raw.extracted, true);
  assert.equal(raw.title, "HTML Title");
});

test("fallbackText scopes to the selector and otherwise includes the body", () => {
  const html = `<!doctype html>
<html>
<head><title>Fallback Title</title></head>
<body>
<section id="pick"><p>INSIDE FALLBACK</p></section>
<section id="other"><p>OUTSIDE FALLBACK</p></section>
</body>
</html>`;

  const picked = fallbackText(html, "#pick");
  assert.match(picked, /INSIDE FALLBACK/);
  assert.doesNotMatch(picked, /OUTSIDE FALLBACK/);

  const wholePage = fallbackText(html);
  assert.match(wholePage, /INSIDE FALLBACK/);
  assert.match(wholePage, /OUTSIDE FALLBACK/);
});

test("fallbackText preserves block boundaries instead of gluing words", () => {
  const text = fallbackText("<html><body><div>word</div><div>word</div></body></html>");

  assert.doesNotMatch(text, /wordword/);
  assert.deepEqual(
    text.split(/\n+/).map((line) => line.trim()).filter(Boolean),
    ["word", "word"],
  );
});

test("extract stays local even for YouTube and Reddit URLs", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let blockedFetchCalls = 0;
  const spy = (() => {
    calls++;
    throw new Error("network access must not happen during extraction");
  }) as unknown as typeof globalThis.fetch;

  const blockedFetchChannel = channel("pi.webfetch.blocked-fetch");
  const onBlockedFetch = () => {
    blockedFetchCalls++;
  };
  blockedFetchChannel.subscribe(onBlockedFetch);
  globalThis.fetch = spy;
  try {
    const html = `<!doctype html>
<html>
<head><title>Local Page</title></head>
<body><article><h1>Local Page</h1><p>This local fixture has no remote media or discussions attached to it.</p></article></body>
</html>`;

    for (const url of [
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      "https://www.reddit.com/r/test/comments/abc123/a_local_post/",
    ]) {
      // noNetworkFetch throws a FetchFailure, which extract rethrows, so a
      // call through the Defuddle fetch option would fail this assertion.
      const result = await extract(html, url, "markdown");
      assert.equal(result.text.length > 0, true);
    }

    assert.equal(calls, 0);
    assert.equal(blockedFetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    blockedFetchChannel.unsubscribe(onBlockedFetch);
  }
});

test("a short selected result is not replaced by whole-page fallback text", async () => {
  const outside = "OUTSIDE ".repeat(500);
  const html = `<!doctype html>
<html>
<head><title>Short Page</title></head>
<body>
<div id="pick">SHORT PICKED</div>
<div id="other"><p>${outside}</p></div>
</body>
</html>`;

  const result = await extract(html, "https://example.com/short", "markdown", "#pick");

  assert.equal(result.extracted, true);
  assert.match(result.text, /SHORT PICKED/);
  assert.doesNotMatch(result.text, /OUTSIDE/);
  assert.equal(result.note, undefined);
});

test("a GitHub login shell is reported as blocked, not as extracted content", async () => {
  const body = "<p>You signed in with another tab or window. Reload to refresh your session. You signed out in another tab or window. Reload to refresh your session.</p>".repeat(8);
  const shell = `<!doctype html><html><head><title>Home · octocat/Hello-World Wiki · GitHub</title></head><body><article><h1>Home</h1>${body}</article></body></html>`;

  await assert.rejects(
    extract(shell, "https://github.com/octocat/Hello-World/wiki", "markdown"),
    (error: unknown) =>
      error instanceof FetchFailure && error.kind === "blocked" && /GitHub login shell/.test(error.message),
  );
});

test("a Cloudflare bot check is reported as blocked", async () => {
  const body = "<div>Making sure you're not a bot! Checking your browser before accessing the site.</div>".repeat(8);
  const wall = `<!doctype html><html><head><title>Just a moment...</title></head><body>${body}</body></html>`;

  await assert.rejects(
    extract(wall, "https://wiki.example.com/wiki/Styling", "markdown"),
    (error: unknown) =>
      error instanceof FetchFailure && error.kind === "blocked" && /bot check/i.test(error.message),
  );
});

test("a title-only page is an empty result, not a successful title", async () => {
  const empty = `<!doctype html><html><head><title>Only a title</title></head><body>${'<div class="spacer"></div>'.repeat(400)}</body></html>`;

  await assert.rejects(
    extract(empty, "https://example.com/empty", "markdown"),
    (error: unknown) => error instanceof FetchFailure && error.kind === "empty",
  );
});

test("an empty Reddit page carries the site-specific hint", async () => {
  const empty = `<!doctype html><html><head><title>Reddit</title></head><body>${'<div></div>'.repeat(500)}</body></html>`;

  await assert.rejects(
    extract(empty, "https://www.reddit.com/r/test/comments/abc123/post/", "markdown"),
    (error: unknown) =>
      error instanceof FetchFailure && error.kind === "empty" && /Reddit blocks automated readers/.test(error.message),
  );
});

test("a meta-refresh shell reports the destination", async () => {
  const html = `<!doctype html><html><head><title>Redirecting...</title><meta http-equiv="refresh" content="0; url=https://example.com/en/"></head><body><h1>Redirecting...</h1><a href="https://example.com/en/">Click here</a></body></html>`;

  await assert.rejects(
    extract(html, "https://example.com/", "markdown"),
    (error: unknown) =>
      error instanceof FetchFailure && error.kind === "blocked" && /example\.com\/en\//.test(error.message),
  );
});

test("html with a selector can inspect meta-refresh, bot-wall, and empty shells", async () => {
  const metaShell = `<!doctype html><html><head><title>Redirecting...</title><meta http-equiv="refresh" content="0; url=https://example.com/en/"></head><body><a id="dest" href="https://example.com/en/">Click here</a></body></html>`;
  const meta = await extract(metaShell, "https://example.com/", "html", "#dest");
  assert.equal(meta.extracted, true);
  assert.match(meta.text, /^<a id="dest"/);
  assert.match(meta.text, /Click here/);
  assert.ok(meta.words > 0);
  for (const format of ["markdown", "text"] as const) {
    await assert.rejects(extract(metaShell, "https://example.com/", format, "#dest"), isFailure("blocked"));
  }

  const wallShell = `<!doctype html><html><head><title>Just a moment...</title></head><body><div id="wall">Making sure you're not a bot! Checking your browser before accessing the site.</div></body></html>`;
  const wall = await extract(wallShell, "https://example.com/wall", "html", "#wall");
  assert.equal(wall.extracted, true);
  assert.match(wall.text, /^<div id="wall">/);
  assert.match(wall.text, /Making sure/);
  for (const format of ["markdown", "text"] as const) {
    await assert.rejects(extract(wallShell, "https://example.com/wall", format, "#wall"), isFailure("blocked"));
  }

  const emptyShell = `<!doctype html><html><head><title>Empty Shell</title></head><body><main id="empty"></main></body></html>`;
  const empty = await extract(emptyShell, "https://example.com/empty", "html", "#empty");
  assert.equal(empty.extracted, true);
  assert.equal(empty.words, 0);
  assert.match(empty.text, /^<main id="empty">/);
  for (const format of ["markdown", "text"] as const) {
    await assert.rejects(extract(emptyShell, "https://example.com/empty", format, "#empty"), isFailure("empty"));
  }
});

test("raw html without a selector still rejects shells and empty pages", async () => {
  const metaShell = `<!doctype html><html><head><title>Redirecting...</title><meta http-equiv="refresh" content="0; url=https://example.com/en/"></head><body><a id="dest" href="https://example.com/en/">Click here</a></body></html>`;
  await assert.rejects(extract(metaShell, "https://example.com/", "html"), isFailure("blocked"));

  const wallShell = `<!doctype html><html><head><title>Just a moment...</title></head><body><div id="wall">Making sure you're not a bot! Checking your browser before accessing the site.</div></body></html>`;
  await assert.rejects(extract(wallShell, "https://example.com/wall", "html"), isFailure("blocked"));

  const emptyShell = `<!doctype html><html><head><title>Empty Shell</title></head><body><main id="empty"></main></body></html>`;
  await assert.rejects(extract(emptyShell, "https://example.com/empty", "html"), isFailure("empty"));
});

test("extracted metadata strips control sequences, bidi controls, and zero-width characters", async () => {
  const prose = "<p>This article paragraph contains enough ordinary prose to pass the extraction gate and describe the subject clearly.</p>".repeat(12);
  const html = `<!doctype html><html><head><title>Metadata Test</title>
    <meta property="og:site_name" content="\x1b[31mSite\u202e\u200b\u2060\u00adName\x1b[0m">
    <meta name="author" content="\x1b]0;hidden\x07Author\u202d\u200bName">
    <meta property="article:published_time" content="\x1b[32m2024-01-02\u202e\u200b\x1b[0m">
  </head><body><article><h1>Metadata Test</h1>${prose}</article></body></html>`;

  const result = await extract(html, "https://example.com/article", "markdown");
  assert.equal(result.extracted, true);
  assert.equal(result.site, "SiteName");
  assert.equal(result.author, "AuthorName");
  assert.equal(result.published, "2024-01-02");
  const unsafe = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200b\u2060\u00ad]/;
  for (const value of [result.site, result.author, result.published]) {
    assert.match(value ?? "", /\S/);
    assert.doesNotMatch(value ?? "", unsafe);
  }
});

test("titles skip a site wordmark and a generic Home shell", async () => {
  const prose = "<p>This model card describes a compact language model with enough prose to pass the extraction gate and explain its intended use in detail.</p>".repeat(6);
  const huggingFace = `<!doctype html><html><head><title>Hugging Face</title><meta property="og:site_name" content="Hugging Face"><meta property="og:title" content="Hugging Face"></head><body><article><h1>meta-llama/Llama-3.2-1B</h1>${prose}</article></body></html>`;
  const hf = await extract(huggingFace, "https://huggingface.co/meta-llama/Llama-3.2-1B", "markdown");
  assert.equal(hf.title, "meta-llama/Llama-3.2-1B");

  const github = `<!doctype html><html><head><title>Home · octocat/Hello-World Wiki · GitHub</title></head><body><article><h1>Home</h1>${prose}</article></body></html>`;
  const wiki = await extract(github, "https://github.com/octocat/Hello-World/wiki", "markdown");
  assert.match(wiki.title ?? "", /Hello-World/);
  assert.doesNotMatch(wiki.title ?? "", /^Home$/);
});

test("a link-heavy short body is recognized as navigation", () => {
  const nav =
    Array.from({ length: 20 }, (_, index) => `[Item ${index}](https://example.com/${index})`).join("\n") +
    "\nOne short sentence.";
  assert.equal(looksLikeNavigation(nav), true);

  const prose = `# Real Article\n\n${"This paragraph contains ordinary prose with several words. ".repeat(40)}`;
  assert.equal(looksLikeNavigation(prose), false);
});

test("the fallback ladder prefers main over the whole body", () => {
  const nav = "NAV ".repeat(300);
  const main = "<p>INSIDE MAIN CONTENT</p>" + "<p>Main paragraph text.</p>".repeat(20);
  const footer = "FOOTER ".repeat(300);
  const html = `<html><body><nav>${nav}</nav><main>${main}</main><footer>${footer}</footer></body></html>`;
  const text = fallbackText(html);
  assert.match(text, /INSIDE MAIN CONTENT/);
  assert.doesNotMatch(text, /NAV NAV|FOOTER FOOTER/);
});
