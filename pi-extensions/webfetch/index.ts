/**
 * webfetch — read a web page as clean markdown.
 *
 * Local extraction (linkedom + defuddle), no hosted reader, no JS rendering.
 * Network policy: http(s) only, private/loopback/link-local blocked unless
 * PI_WEBFETCH_ALLOW_PRIVATE=1, checked again on every redirect hop. DNS answers
 * are pinned so the address that passed the check is the address actually
 * dialed.
 */
import { Worker } from "node:worker_threads";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { cacheKey, createFailureCache, createPageCache, rawCacheKey } from "./cache.ts";
import { FetchFailure, type FetchFailureDetails } from "./errors.ts";
import { extract, siteHint, type Extracted } from "./extract.ts";
import {
  chunkText,
  countWords,
  decode,
  isHtml,
  isTexty,
  normalizeCharacters,
  normalizeUrl,
  redactUrl,
  sanitizeDisplay,
  textId,
  tidy,
  withTitle,
  type FetchFormat,
  type TextChunk,
} from "./lib.ts";
import { fetchPinned } from "./network.ts";

const DEFAULT_MAX_CHARS = 30_000;
const MAX_CHARS_LIMIT = 200_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_MAX_ENTRIES = 20;
// A total budget, not a per-page cap: long pages stay cached without letting
// twenty multi-megabyte results pile up in memory.
const CACHE_MAX_TOTAL_CHARS = 8_000_000;
// Raw responses are shared only when request Accept headers match; budget is in bytes.
const RAW_CACHE_MAX_TOTAL_BYTES = 12_000_000;
const FAILURE_TTL_MS = 45_000;
const FAILURE_MAX_ENTRIES = 100;

const ACCEPT_BY_FORMAT: Record<FetchFormat, string> = {
  markdown:
    "text/markdown;q=1.0, text/plain;q=0.9, text/html;q=0.8, application/xhtml+xml;q=0.8, */*;q=0.1",
  text: "text/plain;q=1.0, text/markdown;q=0.8, text/html;q=0.7, application/xhtml+xml;q=0.7, */*;q=0.1",
  html: "text/html;q=1.0, application/xhtml+xml;q=0.9, */*;q=0.1",
};

interface RawResult {
  bytes: Uint8Array;
  contentType: string;
  status: number;
  finalUrl: string;
  cut: boolean;
  incomplete: boolean;
  code?: string;
}

interface PageResult extends Extracted {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  charset: string;
  bytes: number;
  cut: boolean;
  incomplete: boolean;
  code?: string;
  ms: number;
  cached: boolean;
}

export interface FetchRequest {
  url: string;
  format: FetchFormat;
  selector?: string;
  timeoutMs: number;
  allowPrivate: boolean;
  signal?: AbortSignal;
  /** Optional progress hook, called before extraction begins. */
  onPhase?: (phase: "fetching" | "extracting") => void;
}

const pageCache = createPageCache<PageResult>({
  ttlMs: CACHE_TTL_MS,
  maxEntries: CACHE_MAX_ENTRIES,
  maxTotalChars: CACHE_MAX_TOTAL_CHARS,
  // A partial page may be useful now, but a later call should retry the network.
  cacheable: (page) => !page.incomplete,
});

const rawCache = createPageCache<RawResult>({
  ttlMs: CACHE_TTL_MS,
  maxEntries: CACHE_MAX_ENTRIES,
  maxTotalChars: RAW_CACHE_MAX_TOTAL_BYTES,
  sizeOf: (page) => page.bytes.length,
  cacheable: (page) => !page.incomplete,
});

const failureCache = createFailureCache<FetchFailure>({
  ttlMs: FAILURE_TTL_MS,
  maxEntries: FAILURE_MAX_ENTRIES,
});

/** Failures worth not repeating for the same URL within the failure TTL. */
const NEGATIVE_CACHE_KINDS = new Set([
  "status",
  "network",
  "dns",
  "blocked",
  "empty",
  "content-type",
  "redirect",
]);

interface ExtractWorkerMessage {
  id: number;
  ok: boolean;
  result?: Extracted;
  kind?: string;
  message?: string;
  details?: FetchFailureDetails;
}

interface PendingExtraction {
  resolve: (result: Extracted) => void;
  reject: (error: Error) => void;
  signal: AbortSignal;
  onAbort: () => void;
}

interface ExtractionWorkerEntry {
  worker: Worker;
  pending: Map<number, PendingExtraction>;
  dead: boolean;
}

const MAX_EXTRACTION_WORKERS = 2;
const extractionWorkers = new Set<ExtractionWorkerEntry>();
let extractionRequestId = 0;

/** Drop one worker from the pool and settle only the requests it was running. */
function dropExtractionWorker(entry: ExtractionWorkerEntry, error?: Error, terminate = true): void {
  if (entry.dead) return;
  entry.dead = true;
  extractionWorkers.delete(entry);
  const pending = [...entry.pending.values()];
  entry.pending.clear();
  for (const request of pending) {
    request.signal.removeEventListener("abort", request.onAbort);
    request.reject(error ?? new FetchFailure("aborted", "Fetch cancelled."));
  }
  if (terminate) void entry.worker.terminate().catch(() => {});
}

function spawnExtractionWorker(): ExtractionWorkerEntry {
  const worker = new Worker(new URL("./extract-worker.ts", import.meta.url), { execArgv: [] });
  const entry: ExtractionWorkerEntry = { worker, pending: new Map(), dead: false };
  extractionWorkers.add(entry);
  worker.on("message", (message: ExtractWorkerMessage) => {
    const request = entry.pending.get(message.id);
    if (!request) return;
    entry.pending.delete(message.id);
    request.signal.removeEventListener("abort", request.onAbort);
    if (entry.pending.size === 0) worker.unref();
    if (message.ok && message.result) request.resolve(message.result);
    else {
      request.reject(
        new FetchFailure(
          message.kind ?? "network",
          message.message ?? "Extraction failed.",
          message.details,
        ),
      );
    }
  });
  worker.on("error", (error) => {
    if (entry.dead) return;
    const detail = error instanceof Error ? error.message : String(error);
    dropExtractionWorker(entry, new FetchFailure("network", `Extraction worker failed: ${detail}`));
  });
  worker.on("exit", (code) => {
    if (entry.dead) return;
    dropExtractionWorker(
      entry,
      new FetchFailure("network", `Extraction worker exited before returning a result (code ${code}).`),
      false,
    );
  });
  // An idle worker must not keep pi alive; a pending extraction refs it again.
  // Keep this after the listeners: adding them refs the worker again.
  worker.unref();
  return entry;
}

/** Warm only the first worker while the first network request runs. */
function warmExtractionWorker(): void {
  if (extractionWorkers.size === 0) spawnExtractionWorker();
}

/** Test hook: terminate a worker with pending work to simulate an unexpected crash. */
export function crashExtractionWorkerForTest(): boolean {
  const entry = [...extractionWorkers].find((candidate) => candidate.pending.size > 0);
  if (!entry) return false;
  void entry.worker.terminate();
  return true;
}

function acquireExtractionWorker(): ExtractionWorkerEntry {
  for (const entry of extractionWorkers) {
    if (entry.pending.size === 0) return entry;
  }
  if (extractionWorkers.size < MAX_EXTRACTION_WORKERS) return spawnExtractionWorker();
  let leastLoaded: ExtractionWorkerEntry | undefined;
  for (const entry of extractionWorkers) {
    if (!leastLoaded || entry.pending.size < leastLoaded.pending.size) leastLoaded = entry;
  }
  return leastLoaded ?? spawnExtractionWorker();
}

/** Run extraction off the main thread; the cache signal kills it when every waiter is gone. */
function extractInWorker(
  html: string,
  pageUrl: string,
  format: FetchFormat,
  selector: string | undefined,
  signal: AbortSignal,
): Promise<Extracted> {
  if (signal.aborted) return Promise.reject(new FetchFailure("aborted", "Fetch cancelled."));
  const entry = acquireExtractionWorker();
  const id = ++extractionRequestId;

  return new Promise<Extracted>((resolve, reject) => {
    const onAbort = (): void => {
      const current = entry.pending.get(id);
      if (!current) return;
      entry.pending.delete(id);
      signal.removeEventListener("abort", current.onAbort);
      current.reject(new FetchFailure("aborted", "Fetch cancelled."));
      // No other request needs the worker; do not leave a long extraction running.
      if (entry.pending.size === 0) dropExtractionWorker(entry);
    };

    const request: PendingExtraction = { resolve, reject, signal, onAbort };
    entry.pending.set(id, request);
    signal.addEventListener("abort", onAbort, { once: true });
    entry.worker.ref();
    try {
      entry.worker.postMessage({ id, html, pageUrl, format, selector });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      dropExtractionWorker(entry, failure);
    }
  });
}

function userAgentOverride(): string | undefined {
  const value = process.env.PI_WEBFETCH_USER_AGENT?.trim();
  if (!value || /[\r\n]/.test(value)) return undefined;
  return value.slice(0, 256);
}

function describeStatus(
  status: number,
  finalUrl: string,
  requestedUrl: string,
  retryAfter?: string,
): string {
  const final = redactUrl(finalUrl);
  const target =
    requestedUrl && redactUrl(requestedUrl) !== final
      ? `${final} (redirected from ${redactUrl(requestedUrl)})`
      : final;
  const hint = siteHint(finalUrl);
  if (status === 401 || status === 403) {
    return `HTTP ${status} for ${target}: the site refused the request. webfetch sends no cookies, runs no JavaScript, and cannot log in; try another source rather than a mirror.${hint ? ` ${hint}` : ""}`;
  }
  if (status === 404 || status === 410) {
    return `HTTP ${status} for ${target}: page not found. The path does not exist on this site; do not guess locale or mirror variants of the same path.`;
  }
  if (status === 429) {
    return `HTTP 429 for ${target}: rate limited.${retryAfter ? ` Retry-After: ${retryAfter}.` : ""} Do not retry immediately; use another source or wait.${hint ? ` ${hint}` : ""}`;
  }
  if (status === 451) return `HTTP 451 for ${target}: unavailable for legal reasons.`;
  if (status >= 500) {
    return `HTTP ${status} for ${target}: the server failed. 502/503/504 are retried once; try later or use another source.`;
  }
  return `HTTP ${status} for ${target}.`;
}

function failureTag(error: FetchFailure): string {
  return error.status ? `[webfetch:${error.kind} ${error.status}]` : `[webfetch:${error.kind}]`;
}

function formatFailure(error: FetchFailure): string {
  return `${failureTag(error)} ${error.message}`;
}

function cachedFailure(failure: FetchFailure): FetchFailure {
  return new FetchFailure(
    failure.kind,
    `${failure.message} (the same URL failed moments ago; it was not retried)`,
    {
      status: failure.status,
      requestedUrl: failure.requestedUrl,
      finalUrl: failure.finalUrl,
      retryAfter: failure.retryAfter,
      code: failure.code,
      blockReason: failure.blockReason,
      incomplete: failure.incomplete,
    },
  );
}

/** Does a decoded body look like binary rather than mislabelled text? */
function looksBinary(text: string): boolean {
  if (text.includes("\u0000")) return true;
  const sample = text.slice(0, 4_096);
  let suspicious = 0;
  for (const char of sample) {
    const code = char.codePointAt(0)!;
    if (
      code === 0xfffd ||
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      (code >= 0x7f && code < 0xa0)
    ) {
      suspicious++;
    }
  }
  return sample.length > 0 && suspicious / sample.length > 0.05;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

async function loadRaw(
  url: string,
  options: FetchRequest,
  signal: AbortSignal,
): Promise<RawResult> {
  const accept = ACCEPT_BY_FORMAT[options.format];
  const key = rawCacheKey(url, options.allowPrivate, accept);
  const { page } = await rawCache.run(
    key,
    async (sharedSignal) => {
      const response = await fetchPinned(url, sharedSignal, {
        allowPrivate: options.allowPrivate,
        maxBytes: MAX_BYTES,
        maxRedirects: MAX_REDIRECTS,
        userAgent: userAgentOverride(),
        accept,
      });
      const finalUrl = response.url || url;

      if (response.status < 200 || response.status >= 300) {
        throw new FetchFailure(
          "status",
          describeStatus(response.status, finalUrl, url, response.retryAfter),
          {
            status: response.status,
            requestedUrl: url,
            finalUrl,
            retryAfter: response.retryAfter,
          },
        );
      }

      if (response.incomplete && response.bytes.length === 0) {
        throw new FetchFailure(
          "network",
          `The connection to ${redactUrl(finalUrl)} ended before any content arrived${
            response.code ? ` (${response.code})` : ""
          }.`,
          {
            requestedUrl: url,
            finalUrl,
            code: response.code,
            incomplete: true,
          },
        );
      }

      return {
        bytes: response.bytes,
        contentType: response.headers.get("content-type") ?? "",
        status: response.status,
        finalUrl,
        cut: response.cut,
        incomplete: response.incomplete,
        code: response.code,
      };
    },
    { signal },
  );
  return page;
}

export async function fetchPage(options: FetchRequest): Promise<PageResult> {
  let url: string;
  try {
    url = normalizeUrl(options.url);
  } catch {
    throw new FetchFailure("url", `Not a valid absolute URL: ${redactUrl(options.url.trim())}.`);
  }

  // Transport/status failures belong to the URL; extraction failures can be
  // format- or selector-specific, so a markdown empty result must not hide a
  // working raw-HTML read.
  const globalFailureKey = `${options.allowPrivate ? "1" : "0"}\u0000${url}`;
  const extractionFailureKey = `${globalFailureKey}\u0000${options.format}\u0000${options.selector ?? ""}`;
  const key = cacheKey(url, options.format, options.selector, options.allowPrivate);
  // A real page cache hit wins over a negative entry from another format.
  if (!pageCache.get(key)) {
    const recent = failureCache.get(extractionFailureKey) ?? failureCache.get(globalFailureKey);
    if (recent) throw cachedFailure(recent);
  }

  const started = Date.now();
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const callerSignal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;

  try {
    const { page, cached } = await pageCache.run(
      key,
      async (sharedSignal) => {
        try {
          // Warm the first extraction worker while the network request runs so
          // its module load is not charged to the first page's extraction budget.
          if (options.format !== "html" || options.selector) {
            try {
              warmExtractionWorker();
            } catch {
              // A broken worker shows up as an extraction failure below.
            }
          }
          const raw = await loadRaw(url, options, sharedSignal);
          const mime = (raw.contentType.split(";")[0] ?? "").trim().toLowerCase();

          // Reject a decisively binary type before decoding a multi-megabyte body.
          if (
            mime &&
            mime !== "application/xhtml+xml" &&
            mime !== "application/octet-stream" &&
            !isTexty(raw.contentType)
          ) {
            throw new FetchFailure(
              "content-type",
              `Unsupported content type: ${mime}. webfetch reads HTML, text, and JSON only.`,
              {
                status: raw.status,
                requestedUrl: url,
                finalUrl: raw.finalUrl,
                incomplete: raw.incomplete,
                code: raw.code,
              },
            );
          }

          const { text: body, charset } = decode(raw.bytes, raw.contentType, {
            trimIncompleteUtf8: raw.cut,
          });

          // Octet-stream is often a mislabelled text page, but a real binary
          // body must not be returned as text full of NULs/replacement chars.
          if ((!mime || mime === "application/octet-stream") && looksBinary(body)) {
            throw new FetchFailure(
              "content-type",
              `Binary content is unsupported${mime ? ` (${mime})` : ""}. webfetch reads HTML, text, and JSON only.`,
              {
                status: raw.status,
                requestedUrl: url,
                finalUrl: raw.finalUrl,
                incomplete: raw.incomplete,
                code: raw.code,
              },
            );
          }

          const html = isHtml(raw.contentType, body);
          try {
            options.onPhase?.("extracting");
          } catch {
            // Progress hooks must never break a fetch.
          }

          let extracted: Extracted;
          try {
            if (html) {
              if (options.format === "html" && !options.selector) {
                extracted = await extract(body, raw.finalUrl, options.format, options.selector);
              } else {
                extracted = await extractInWorker(
                  body,
                  raw.finalUrl,
                  options.format,
                  options.selector,
                  sharedSignal,
                );
              }
            } else {
              const text = normalizeCharacters(tidy(body));
              if (text.trim().length === 0) {
                throw new FetchFailure(
                  "empty",
                  `The response from ${redactUrl(raw.finalUrl)} had no text content.`,
                  { requestedUrl: url, finalUrl: raw.finalUrl },
                );
              }
              const isJson = mime === "application/json" || mime.endsWith("+json");
              extracted = {
                text,
                words: isJson ? 0 : countWords(text),
                extracted: true,
              };
            }
          } catch (error) {
            if (error instanceof FetchFailure) {
              error.requestedUrl ??= redactUrl(url);
              error.finalUrl ??= redactUrl(raw.finalUrl);
              if (raw.incomplete) error.incomplete = true;
              error.code ??= raw.code;
            }
            throw error;
          }

          return {
            ...extracted,
            url,
            finalUrl: raw.finalUrl,
            status: raw.status,
            contentType: mime || raw.contentType,
            charset,
            bytes: raw.bytes.length,
            cut: raw.cut,
            incomplete: raw.incomplete,
            code: raw.code,
            ms: Date.now() - started,
            cached: false,
          };
        } catch (error) {
          if (error instanceof FetchFailure) throw error;
          // The shared controller only aborts when every waiter has gone away;
          // per-caller timeouts are enforced by the cache's abortable wait.
          if (sharedSignal.aborted) throw new FetchFailure("aborted", "Fetch cancelled.");
          const cause = (error as any)?.cause;
          const detail = cause?.code ? `${cause.code}` : ((error as Error)?.message ?? String(error));
          throw new FetchFailure("network", `Network error fetching ${redactUrl(url)}: ${detail}`, {
            requestedUrl: url,
          });
        }
      },
      { signal: callerSignal },
    );

    return { ...page, cached };
  } catch (error) {
    let failure: FetchFailure;
    if (timeout.aborted) {
      failure = new FetchFailure("timeout", `Timed out after ${options.timeoutMs} ms fetching ${redactUrl(url)}.`, {
        requestedUrl: url,
      });
    } else if (error instanceof FetchFailure) {
      failure = error;
    } else if (options.signal?.aborted) {
      failure = new FetchFailure("aborted", "Fetch cancelled.", { requestedUrl: url });
    } else {
      const detail = (error as Error)?.message ?? String(error);
      failure = new FetchFailure("network", `Network error fetching ${redactUrl(url)}: ${detail}`, {
        requestedUrl: url,
      });
    }
    if (NEGATIVE_CACHE_KINDS.has(failure.kind)) {
      const key = failure.kind === "blocked" || failure.kind === "empty" ? extractionFailureKey : globalFailureKey;
      failureCache.set(key, failure);
    }
    throw failure;
  }
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

const WebfetchParameters = Type.Object({
  url: Type.String({ description: "Absolute http(s) URL. A bare host is treated as https://." }),
  format: Type.Optional(
    StringEnum(["markdown", "text", "html"] as const, {
      description:
        "markdown (default) extracts the article body; text returns it as plain text; html returns raw HTML (or only the selected element when selector is set).",
    }),
  ),
  maxChars: Type.Optional(
    Type.Integer({
      minimum: 500,
      maximum: MAX_CHARS_LIMIT,
      description: `Total characters returned per call, including the continuation marker (default ${DEFAULT_MAX_CHARS}).`,
    }),
  ),
  offset: Type.Optional(
    Type.Integer({ minimum: 0, description: "Exact character offset to start from, for reading a page in chunks." }),
  ),
  selector: Type.Optional(
    Type.String({
      description:
        "CSS selector for the content element, when automatic extraction picks the wrong part. Also scopes format html to that element.",
    }),
  ),
  textId: Type.Optional(
    Type.String({
      description:
        "Text identity from a previous result. When set with offset, a changed page or a different format is rejected instead of returning the wrong slice.",
    }),
  ),
  timeoutMs: Type.Optional(
    Type.Integer({
      minimum: 1000,
      maximum: MAX_TIMEOUT_MS,
      description: `Request timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}).`,
    }),
  ),
});

const WebfetchOutput = Type.Object({
  url: Type.String(),
  finalUrl: Type.String(),
  title: Type.Union([Type.String(), Type.Null()]),
  status: Type.Integer(),
  chars: Type.Integer(),
  words: Type.Integer(),
  extracted: Type.Boolean(),
  truncated: Type.Boolean(),
  nextOffset: Type.Union([Type.Integer(), Type.Null()]),
  format: StringEnum(["markdown", "text", "html"] as const),
  text: Type.String({
    description:
      "Page content for this chunk, including title/notes/marker exactly as a direct call shows it.",
  }),
  chunkStart: Type.Integer({ description: "First character offset of this chunk in the page text." }),
  chunkEnd: Type.Integer({ description: "End character offset of this chunk (exclusive)." }),
  textId: Type.String({ description: "Identity of the full page text; pass it with a continuation offset." }),
  notes: Type.Array(Type.String(), {
    description: "Warnings included in the first chunk's text (or only in details on later chunks).",
  }),
  incomplete: Type.Boolean({ description: "The response ended early and the page text may be incomplete." }),
});

interface PageDetails {
  kind: "page";
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  charset: string;
  bytes: number;
  title?: string;
  site?: string;
  author?: string;
  published?: string;
  words: number;
  chars: number;
  extracted: boolean;
  cached: boolean;
  truncated: boolean;
  nextOffset?: number;
  format: FetchFormat;
  ms: number;
  chunkStart: number;
  chunkEnd: number;
  textId: string;
  notes: string[];
  incomplete: boolean;
}

interface OffsetDetails {
  kind: "offset";
  error: string;
  url: string;
  finalUrl: string;
  title?: string;
  chars: number;
  offset: number;
  maxChars: number;
  format: FetchFormat;
  textId: string;
}

interface ErrorDetails {
  kind: "error";
  error: string;
  fetchKind: string;
  requestedUrl?: string;
  finalUrl?: string;
  status?: number;
  retryAfter?: string;
  code?: string;
  blockReason?: string;
  incomplete?: boolean;
}

interface ProgressDetails {
  kind: "progress";
  phase: "fetching" | "extracting";
  url: string;
  format: FetchFormat;
  message: string;
}

type WebfetchDetails = PageDetails | OffsetDetails | ErrorDetails | ProgressDetails;

function shorten(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function hostnameOf(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

function hostOf(url: string): string {
  return hostnameOf(url) ?? redactUrl(url);
}

function continuationMarker(
  chunk: TextChunk,
  total: number,
  format: FetchFormat,
  id: string,
): string {
  return `\n\n[webfetch: chars ${chunk.start}-${chunk.end} of ${total} · format=${format} · textId=${id} · continue with offset=${chunk.end}]`;
}

export const webfetchTool = defineTool<typeof WebfetchParameters, WebfetchDetails>({
  name: "webfetch",
  label: "Web Fetch",
  description:
    "Fetch a URL and return its main content as clean markdown by default, or plain text / raw HTML. Navigation, ads, and scripts are stripped for markdown and text; html is the raw page unless a selector is supplied. " +
    "Long pages are cut at maxChars; pass the returned offset to keep reading without dropping text. Bot walls and empty pages are reported as errors instead of false successes. Local http(s) and private network addresses are blocked by default, and DNS answers are pinned to the validated address.",
  promptSnippet: "Read a web page as clean markdown; chunk long pages with offset",
  promptGuidelines: [
    "Use webfetch instead of curl when you need to read a web page: for markdown/text it returns the article text without navigation, ads, or scripts. html is raw markup unless selector is set.",
    "If webfetch returns a truncation marker with an offset, call webfetch again with that offset (and the same format) to read the rest before summarizing. Pass the result's textId to detect a changed page or a different format.",
    "Inside codemode, tools.webfetch() resolves to an object; the page body is in .text. chunkStart/chunkEnd/textId describe the slice, and errors reject the script call with the failure text.",
    "If webfetch reports a bot wall, an empty page, or a blocked site, do not retry mirrors: use another source, an archive, or a search result.",
  ],
  parameters: WebfetchParameters,
  outputSchema: WebfetchOutput,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
  },

  renderCall(args, theme, context) {
    const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
    const url = typeof args?.url === "string" ? sanitizeDisplay(redactUrl(args.url)) : "";
    let line = `${theme.fg("toolTitle", theme.bold("webfetch "))}${theme.fg("muted", shorten(url, 72))}`;
    const extras: string[] = [];
    if (args?.format && args.format !== "markdown") extras.push(String(args.format));
    if (args?.selector) extras.push(`selector ${shorten(sanitizeDisplay(String(args.selector)), 24)}`);
    if (typeof args?.offset === "number" && args.offset > 0) extras.push(`offset ${args.offset}`);
    if (extras.length > 0) line += theme.fg("dim", ` · ${extras.join(" · ")}`);
    text.setText(line);
    return text;
  },

  renderResult(result, { expanded }, theme, context) {
    const details = result.details as WebfetchDetails | undefined;

    if (result.isError) {
      const message =
        details && (details.kind === "error" || details.kind === "offset") ? details.error : "fetch failed";
      return new Text(theme.fg("error", `✗ ${shorten(sanitizeDisplay(String(message)), 120)}`), 0, 0);
    }
    if (details?.kind === "progress") {
      return new Text(theme.fg("dim", shorten(sanitizeDisplay(details.message), 120)), 0, 0);
    }
    if (!details || details.kind !== "page") return new Text(theme.fg("dim", "no content"), 0, 0);

    const meta: string[] = [sanitizeDisplay(hostOf(details.finalUrl || details.url))];
    if (details.words) meta.push(`${details.words.toLocaleString("en-US")} words`);
    else if (details.chars) meta.push(`${details.chars.toLocaleString("en-US")} chars`);
    if (details.cached) meta.push("cached");
    if (details.truncated) meta.push(`offset ${details.nextOffset}`);
    if (details.incomplete) meta.push("partial");
    if (details.extracted === false) meta.push("raw text");

    const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
    let line = `${theme.fg("success", "✓ ")}${theme.fg(
      "text",
      shorten(sanitizeDisplay(String(details.title ?? "page")), 72),
    )}`;
    line += theme.fg("dim", ` — ${meta.join(" · ")}`);
    if (expanded) {
      line += `\n${theme.fg("dim", `  ${sanitizeDisplay(redactUrl(details.finalUrl))}`)}`;
      if (details.published) line += `\n${theme.fg("dim", `  published ${sanitizeDisplay(details.published)}`)}`;
      if (details.bytes) {
        line += `\n${theme.fg("dim", `  ${Math.round(details.bytes / 1024)} KB in ${details.ms} ms`)}`;
      }
    }
    text.setText(line);
    return text;
  },

  async execute(_toolCallId, params, signal, onUpdate) {
    const started = Date.now();
    const format = (params.format ?? "markdown") as FetchFormat;
    const maxChars = Math.max(500, Math.min(params.maxChars ?? DEFAULT_MAX_CHARS, MAX_CHARS_LIMIT));
    const offset = Math.max(0, params.offset ?? 0);
    const timeoutMs = Math.max(1000, Math.min(params.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS));
    const allowPrivate = process.env.PI_WEBFETCH_ALLOW_PRIVATE === "1";
    const progressUrl = sanitizeDisplay(redactUrl(params.url));
    const reportProgress = (phase: "fetching" | "extracting"): void => {
      if (!onUpdate) return;
      const message = `[webfetch: ${phase} ${format} ${progressUrl}]`;
      try {
        onUpdate({
          content: [{ type: "text" as const, text: message }],
          details: { kind: "progress", phase, url: progressUrl, format, message },
        });
      } catch {
        // UI progress callbacks must never break the fetch.
      }
    };

    try {
      reportProgress("fetching");
      const page = await fetchPage({
        url: params.url,
        format,
        selector: params.selector,
        timeoutMs,
        allowPrivate,
        signal,
        onPhase: reportProgress,
      });

      const pageId = textId(page.text);

      if (offset > 0 && typeof params.textId === "string" && params.textId !== pageId) {
        const supplied = sanitizeDisplay(params.textId).slice(0, 40);
        const message = `[webfetch:textId] offset ${offset} was produced for text ${supplied}, but this page/format has textId ${pageId} (${page.text.length} chars). Reuse the format from the previous result, or start again at offset 0.`;
        return {
          content: [{ type: "text" as const, text: message }],
          details: {
            kind: "offset",
            error: message,
            url: redactUrl(page.url),
            finalUrl: redactUrl(page.finalUrl),
            title: page.title,
            chars: page.text.length,
            offset,
            maxChars,
            format,
            textId: pageId,
          },
          isError: true,
        };
      }

      if (offset >= page.text.length && page.text.length > 0) {
        const message = `[webfetch:offset] offset ${offset} is past the end of the ${format} text (${page.text.length} chars, textId ${pageId}). Reuse the format from the previous result, or start again at offset 0.`;
        return {
          content: [{ type: "text" as const, text: message }],
          details: {
            kind: "offset",
            error: message,
            url: redactUrl(page.url),
            finalUrl: redactUrl(page.finalUrl),
            title: page.title,
            chars: page.text.length,
            offset,
            maxChars,
            format,
            textId: pageId,
          },
          isError: true,
        };
      }

      const notes: string[] = [];
      if (page.extracted === false && page.note) notes.push(`[webfetch: ${page.note}]`);
      const requestedHost = hostnameOf(page.url);
      const finalHost = hostnameOf(page.finalUrl);
      if (requestedHost && finalHost && requestedHost.toLowerCase() !== finalHost.toLowerCase()) {
        notes.push(
          `[webfetch: redirected from ${sanitizeDisplay(requestedHost)} to ${sanitizeDisplay(finalHost)}]`,
        );
      }
      if (page.cut) notes.push(`[webfetch: response larger than ${MAX_BYTES / 1024 / 1024} MB and was cut]`);
      if (page.incomplete) {
        notes.push(
          `[webfetch: the connection ended before the full response arrived${
            page.code ? ` (${page.code})` : ""
          }; the text may be incomplete]`,
        );
      }
      // Metadata may use at most 40% of a call, so a long title or note cannot
      // push the body and continuation marker over maxChars.
      const prefixBudget = offset === 0 ? Math.floor(maxChars * 0.4) : 0;
      const titleBudget = notes.length > 0 ? Math.floor(prefixBudget / 2) : prefixBudget;
      const notesBudget = prefixBudget - titleBudget;
      const cappedTitle =
        page.title && titleBudget > 0 ? shorten(page.title, Math.max(1, titleBudget - 4)) : page.title;
      const cappedNotes = notes.length > 0 && notesBudget > 0 ? shorten(notes.join("\n"), notesBudget) : "";
      const notesPrefix = offset === 0 && cappedNotes ? `${cappedNotes}\n\n` : "";

      const total = page.text.length;
      // Reserve room for the continuation marker so maxChars is a real bound.
      let budget = maxChars;
      let chunk: TextChunk = chunkText(page.text, offset, budget);
      let body = "";
      for (let pass = 0; pass < 6; pass++) {
        chunk = chunkText(page.text, offset, Math.max(100, budget));
        let payload = chunk.text;
        if (offset === 0) payload = withTitle(payload, cappedTitle, format);
        const marker =
          chunk.nextOffset !== undefined ? continuationMarker(chunk, total, format, pageId) : "";
        body = `${notesPrefix}${payload}${marker}`;
        if (body.length <= maxChars || chunk.text.length <= 100) break;
        budget -= body.length - maxChars;
      }
      if (total === 0) body = "[webfetch: the page returned no text content]";

      const nextOffset = chunk.nextOffset;

      return {
        content: [{ type: "text" as const, text: body }],
        details: {
          kind: "page",
          url: redactUrl(page.url),
          finalUrl: redactUrl(page.finalUrl),
          status: page.status,
          contentType: page.contentType,
          charset: page.charset,
          bytes: page.bytes,
          title: page.title,
          site: page.site,
          author: page.author,
          published: page.published,
          words: page.words,
          chars: page.text.length,
          extracted: page.extracted,
          cached: page.cached,
          truncated: nextOffset !== undefined,
          nextOffset,
          format,
          ms: page.cached ? 0 : Date.now() - started,
          chunkStart: chunk.start,
          chunkEnd: chunk.end,
          textId: pageId,
          notes,
          incomplete: page.incomplete,
        },
        structuredContent: {
          url: redactUrl(page.url),
          finalUrl: redactUrl(page.finalUrl),
          title: page.title ?? null,
          status: page.status,
          chars: page.text.length,
          words: page.words,
          extracted: page.extracted,
          truncated: nextOffset !== undefined,
          nextOffset: nextOffset ?? null,
          format,
          text: body,
          chunkStart: chunk.start,
          chunkEnd: chunk.end,
          textId: pageId,
          notes,
          incomplete: page.incomplete,
        },
      };
    } catch (error) {
      const failure = error instanceof FetchFailure ? error : undefined;
      const rawMessage = error instanceof Error ? error.message : String(error);
      const message = failure ? formatFailure(failure) : `[webfetch:unknown] ${rawMessage}`;
      return {
        content: [{ type: "text" as const, text: message }],
        details: {
          kind: "error",
          error: message,
          fetchKind: failure?.kind ?? "unknown",
          requestedUrl: redactUrl(failure?.requestedUrl ?? params.url),
          finalUrl: failure?.finalUrl ? redactUrl(failure.finalUrl) : undefined,
          status: failure?.status,
          retryAfter: failure?.retryAfter,
          code: failure?.code,
          blockReason: failure?.blockReason,
          incomplete: failure?.incomplete,
        },
        isError: true,
      };
    }
  },
});

export default function webfetch(pi: ExtensionAPI) {
  pi.registerTool(webfetchTool);
}
