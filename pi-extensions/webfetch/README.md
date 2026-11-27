# webfetch

Pi extension: read a web page as clean markdown.

- **Engine** — `linkedom` + `defuddle` (the extractor behind Obsidian Web Clipper). Extraction runs locally; there is no hosted reader. Defuddle is forced into synchronous mode (`useAsync: false`) with a fail-closed `fetch` override, so its YouTube/Reddit/Bilibili/X/C2 async enrichment is disabled and never makes third-party requests. Markdown/text extraction runs in a worker thread and is terminated when the request times out or its last shared waiter goes away; `html` mode stays on the direct path.
- **Formats** — `markdown` (default), `text`, `html`. HTML pages get reader extraction for markdown/text; text and JSON pass through. `html` returns the raw response body, or only the selected element's HTML when `selector` is supplied. Raw HTML mode builds no DOM without a selector.
- **Chunking** — `maxChars` (default 30000) is the total returned per call, including title, notes, and the continuation marker. Long titles and notes are capped so the total stays within that limit. The end of a chunk may be nudged backward to a word boundary or to avoid splitting an emoji/surrogate pair, but the next offset starts exactly there; concatenating chunks reproduces the extracted text without dropping words. Notes and titles are prepended only at `offset=0`; on a continuation call the pre-marker payload is byte-for-byte `page.text.slice(start, end)`. The marker carries `format` and a `textId`, and the optional `textId` parameter rejects a continuation after a format/page change. Raw HTML chunks are opaque character slices and may split a tag; use a `selector` when you need a self-contained fragment.
- **Codemode** — `tools.webfetch()` resolves to the structured result: the page body is in `.text`, with `chunkStart`, `chunkEnd`, `textId`, `notes`, and the usual metadata. Error results have no structured content, so a script call rejects with the failure text.
- **Cache** — two in-memory layers: raw responses (keyed by canonical URL and private-network policy, 12 MB budget) and extracted pages (keyed additionally by format and selector, 15 minutes, 20 entries, 8M-character budget). Both are LRU with in-flight deduplication, and neither stores a partial response. A short 45-second negative cache stops the same failing URL from being re-requested immediately; extraction failures (`blocked`, `empty`) are keyed by format and selector so a failed markdown read does not hide a raw-HTML read. Each caller has its own abortable wait: one caller's timeout or cancellation does not cancel a shared load for the others, and the shared load is aborted when every waiter has gone away.

## Parameters

| name | default | meaning |
|---|---|---|
| `url` | — | absolute http(s) URL; a bare host (including `host:port`) becomes `https://` |
| `format` | `markdown` | `markdown` \| `text` \| `html` |
| `maxChars` | `30000` | total characters returned per call, including title/notes/marker |
| `offset` | `0` | exact start position for chunked reads |
| `selector` | — | CSS selector when auto-extraction picks the wrong element; also scopes `html` to that element |
| `textId` | — | optional result identity; rejects a continuation after a format/page change |
| `timeoutMs` | `20000` | overall request and extraction timeout; the extraction worker is terminated at the deadline |

## Network policy

- `http` and `https` only.
- Loopback, private, link-local, CGNAT, and reserved addresses are refused, including on every redirect hop.
- DNS is resolved once per hop, every answer is checked, and the validated address is pinned for the actual socket connection. A DNS answer that changes between the check and the connection cannot redirect the request to a private address.
- IPv4-mapped IPv6 is checked against the IPv4 ranges. IPv4-translated and IPv4-compatible forms, NAT64 (`64:ff9b::/96` and local-use `64:ff9b:1::/48`), 6to4 (`2002::/16`), Teredo (`2001::/32`), ULA, deprecated site-local (`fec0::/10`), link-local, multicast, and scoped addresses with a zone ID are blocked.
- Reaching your own dev server: `PI_WEBFETCH_ALLOW_PRIVATE=1 pi`, then fetch `http://localhost:3000` explicitly (bare hosts default to `https://`). This is an environment variable on purpose — a model reading a hostile page cannot turn it on.
- `PI_WEBFETCH_USER_AGENT` overrides the default `pi-webfetch/0.1` user agent for sites that reject it. It is read per request and cannot be set by a fetched page.
- Error messages redact URL userinfo and sensitive query values, including tokens, secrets, signatures (`X-Amz-Signature`, `X-Goog-Signature`), credentials, passwords, sessions, API keys, and OAuth codes. Malformed URLs have userinfo and all query values redacted.
- Only 301/302/303/307/308 redirects are followed, with every hop re-checked. A dropped or truncated body keeps the bytes that arrived and is marked `incomplete`; retryable transport errors and 502/503/504 get one retry (HTTP/1.1 on the retry). `Retry-After` is exposed for 429/503 and 429 is not retried blindly. For a retryable 502/503/504 with a short `Retry-After` (up to 5 seconds), that value becomes the retry delay; a longer value skips the retry and is reported to the caller.
- Status errors report the requested URL and the final URL after redirects, plus HTTP status, transport code, and `Retry-After` in details.

## Extraction

- Charset detection order: BOM, HTTP `charset`, `<meta charset>` / `<meta http-equiv>`, then UTF-8. An unsupported charset label falls through to the next candidate.
- A body served as `application/octet-stream` (or with no usable content type) is still read as text or HTML when it looks textual, but a binary payload is rejected with a `content-type` failure instead of returning NULs or replacement characters.
- Markdown/text extraction runs in a worker thread and is terminated when `timeoutMs` expires, so a huge page cannot block the process past its request budget.
- Empty pages, bot/login walls (GitHub shells, Cloudflare checks, reader-proxy blocks), and JavaScript shells are errors rather than successful title-only results. Reddit and `r.jina.ai` get a site-specific hint instead of a mirror-retry suggestion.
- The reader result must pass a multi-signal gate (word count, extraction ratio, link/image density, explicit selector); a thin result on a large page falls through a ladder of `main`, `article`, `[role=main]`, then the whole body before failing.
- Markup leaks (raw `<table>`, SVG, script, block tags), cookie/newsletter boilerplate, soft hyphens, and zero-width spaces are removed before the result and its word count are produced.
- Titles prefer Defuddle's title, then `og:title`, then `h1`, then `<title>`, rejecting site wordmarks, generic shells (`Home`), and overlong descriptions.
- The fallback extractor is block-aware, so adjacent `<div>`, `<p>`, and `<li>` text is newline-separated instead of glued together.
- `tidy()` preserves Markdown hard breaks (two trailing spaces) and blank lines inside fenced code blocks. `<pre>` content in the fallback path is preserved verbatim. Defuddle's own Markdown conversion may normalize some blank runs inside code blocks before `tidy()` sees them; that is an upstream extractor behavior, not a `tidy()` loss.
- Titles are added to markdown/text only when the body does not already start with the title (including common `Title | Site` suffixes), and are stripped of newlines, ANSI/OSC escapes, and other control characters.
- TUI metadata is stripped of terminal control sequences.

## Not supported

JavaScript-rendered pages (no browser), PDFs and other binary formats (binary `application/octet-stream` payloads are rejected, not decoded as text), crawling, and search. For search use the Brave MCP server.

## Tests

```sh
cd pi-extensions/webfetch   # from the repo root
npm test
```

`node --test` runs the TypeScript files directly using Node's type stripping. `test/pi-modules.ts` resolves pi's host-provided packages so the integration test can import `index.ts` outside pi.

## Install

Dependencies (`defuddle`, `linkedom`, `undici`) live in `node_modules/` and are
not committed; run `npm install` in this directory after cloning or moving it.
