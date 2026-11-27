# webfetch review

Scope: `~/.pi/agent/extensions/webfetch/` (`index.ts`, `README.md`, `package.json`, installed `defuddle`/`linkedom`).
Review method: full source read, pi extension docs/types, local Node checks. No files were changed.

## Summary

The extraction pipeline, redirect handling, byte cap, cache, and tool metadata are solid. The highest-value fixes are:

1. Chunked continuation currently drops text.
2. The SSRF guard has a DNS-rebinding TOCTOU gap.
3. Defuddle can make unmonitored third-party requests despite the README saying it is local-only.
4. A TypeScript parameter property blocks Node-native tests.
5. `selector` is ignored on the fallback path and in HTML mode.

## High

### 1. Chunked continuation loses text

Where: `index.ts:525-529`, `index.ts:654-668`

`snapStart()` searches *forward* for whitespace, but `nextOffset` is already an exact character index. Every continuation therefore skips the first word.

Reproduced with a 60-character window:

- first chunk ends `"...Pack my box "`
- next chunk starts `"five..."`, dropping `"with"`
- concatenating chunks does not reproduce the page text

If the remaining tail has no later whitespace, the tail can disappear entirely. This contradicts the README claim “Long pages are never silently dropped.”

Fix:

- Return exact offsets and delete `snapStart`, or snap backward only.
- Use `start` instead of `offset` in the empty-slice fallback at `index.ts:658`.
- Add a test asserting `chunks.join("") === page.text`.

### 2. DNS rebinding defeats the SSRF check

Where: `index.ts:105-137`, `index.ts:158`

`assertReachable()` resolves the host with `dns.lookup()`, then `fetch()` resolves it again. A hostile resolver can return a public IP for the check and `127.0.0.1` or `169.254.169.254` for the actual connection. Every redirect hop repeats the same TOCTOU.

Fix:

- Validate the address actually dialed: use an undici `Agent({ connect: { lookup } })` passed as a dispatcher, or connect to the validated IP with the correct `Host` header and TLS `servername`.
- Add a test with a stub resolver whose answer changes between calls.

### 3. Defuddle may make unmonitored third-party requests

Where: `index.ts:299-302`

Defuddle’s `useAsync` defaults to `true`. Its node wrapper always calls `parseAsync()`, which runs preferred async extractors for sites such as YouTube, Reddit, and social platforms. Those extractors call external APIs outside `assertReachable`, `timeoutMs`, and the caller’s signal. The README statement “nothing is sent to a third party” is therefore false for those pages.

Fix:

- Pass `useAsync: false` for strict local-only behavior.
- Or provide a guarded `fetch` in Defuddle options that applies the same network policy, timeout, and abort signal.
- Document any remaining egress.

## Medium

### 4. `selector` is ignored on fallback and in HTML mode

Where: `index.ts:282-284`, `index.ts:324`

The selector is validated and passed to Defuddle as `contentSelector`, so the happy path works. But:

- `format: "html"` returns before the selector is checked.
- If Defuddle throws or returns a short result, `fallbackText(html)` returns the whole page, not the selected element.

Fix:

- Make `fallbackText(html, selector?)` scope to `document.querySelector(selector)`.
- When a selector is supplied, skip the short-result heuristic or honor the selector in the fallback.
- Either serialize the selected element in HTML mode or reject `selector` with `format: "html"`.

### 5. TypeScript parameter property blocks Node-native tests

Where: `index.ts:34`

`readonly kind: string` in the constructor is a TypeScript parameter property. Node’s strip-only type stripping rejects it:

```
ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX:
TypeScript parameter property is not supported in strip-only mode
```

So `node --test` cannot import `index.ts` directly, even though this repo runs Node 26 and the subagent tests already use `node --test`.

Fix:

```ts
class FetchFailure extends Error {
  readonly kind: string;

  constructor(kind: string, message: string) {
    super(message);
    this.name = "FetchFailure";
    this.kind = kind;
  }
}
```

Move pure helpers (`snapStart`, `snapEnd`, `decode`, `isHtml`, `cacheKey`, `withTitle`) into a host-independent module so they are easy to test.

### 6. Extraction fidelity issues

Where: `index.ts:208-217`, `index.ts:243-248`, `index.ts:252-259`, `index.ts:515-521`

- Charset detection reads only the HTTP header and strips only a UTF-8 BOM. Pages declaring charset in `<meta>` or using UTF-16 BOM decode incorrectly.
- `tidy()` strips trailing spaces, which breaks Markdown hard line breaks, and collapses `\n{3,}`, which removes blank lines inside fenced code blocks.
- `fallbackText()` uses `textContent`, gluing block-level text together (for example `wordword` on minified pages).
- `withTitle()` can duplicate the title for `text` format and for Markdown titles with site suffixes.

Fix:

- Sniff BOM, then HTTP charset, then `<meta charset>` within the first ~1 KB, then UTF-8.
- Keep Markdown-significant trailing spaces and code-block blank lines.
- Build fallback text from block-aware HTML (`htmlToText`) instead of raw `textContent`.
- Make `withTitle()` idempotent for both formats.

### 7. Cache behavior

Where: `index.ts:364-409`

- `allowPrivate` is not part of the cache key.
- There is no in-flight dedupe; concurrent identical calls perform duplicate downloads.
- Pages over `CACHE_MAX_CHARS` (400k) are not cached, so every chunk of a very long page re-downloads up to 5 MB.
- URLs are not canonicalized (`https://x` vs `https://x/` vs fragments).

Fix:

- Include `allowPrivate` in the key.
- Add `Map<string, Promise<PageResult>>` for in-flight requests.
- Consider caching a truncated full text or the raw bytes for long pages.
- Normalize with `new URL(...).href`.

### 8. IPv6 hardening

Where: `index.ts:65-88`

Canonical and expanded IPv4-mapped forms are blocked by Node’s `BlockList`; I verified `::ffff:127.0.0.1`, `::ffff:7f00:1`, and `0:0:0:0:0:ffff:7f00:1`. Not covered:

- `64:ff9b::/96` (NAT64)
- `2002::/16` (6to4)
- `2001::/32` (Teredo)

These matter on IPv6-only/CLAT networks. Add the prefixes and tests. The DNS rebinding issue above is the more important network gap.

## Low / docs

- `format: "html"` returns raw HTML, but the tool description says navigation, ads, and scripts are stripped (`index.ts:546-547`). Either change the description or strip HTML mode.
- Add `annotations: { readOnlyHint: true, openWorldHint: true }` so permission extensions can reason about webfetch.
- Error messages echo the full URL, including query tokens and userinfo (`index.ts:431`, `index.ts:437`). Redact credentials and sensitive query values.
- Consider `outputSchema` + `structuredContent` for codemode callers.
- `renderResult` casts `details` to `any` (`index.ts:598`). Define a discriminated `WebfetchDetails` type and use `defineTool()` for inference.
- Title text and page content are rendered through `Text`; consider stripping terminal control sequences from page metadata.

## Pi API opportunities

- `defineTool()` plus `Static<typeof schema>` for typed parameters and details.
- `annotations` on the tool definition.
- `useAsync: false` or a guarded `fetch` for Defuddle.
- Keep `isError: true` on returned errors; the current code already does this correctly.

## Suggested tests

- Chunk round-trip: `chunks.join("") === page.text` for many window sizes and whitespace layouts.
- `isBlockedIp` matrix: IPv4, canonical/expanded IPv4-mapped IPv6, NAT64, 6to4, Teredo, hostnames.
- Redirect policy: every hop checked, private hop rejected, scheme change rejected.
- Selector: happy path, invalid selector, no match, fallback path, HTML mode.
- Cache: TTL, LRU cap, `allowPrivate` separation, in-flight dedupe.
- Decode: UTF-8 BOM, UTF-16 BOM, `meta charset`, unsupported charset fallback.
- `tidy()` preserves Markdown hard breaks and code-block blank lines.

## Open questions

1. Is DNS-rebinding SSRF in scope? If not, document the residual risk rather than adding a dispatcher.
2. Is Defuddle’s async third-party enrichment acceptable? If not, `useAsync: false` should be the default.
3. Is `format: "html"` intentionally raw? If so, update the description and decide what `selector` should do.
4. Should very long pages be cached by raw bytes, extracted text, or not at all?
