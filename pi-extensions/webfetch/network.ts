/**
 * DNS-pinned HTTP(S) fetching for webfetch.
 *
 * A URL is resolved exactly once, its addresses are validated, and those
 * addresses are then used by a custom undici lookup. The socket is therefore
 * always dialed at an address that passed the private/reserved-range check,
 * even if the hostname's DNS answer changes between validation and connection.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import { FetchFailure } from "./errors.ts";
import { bareHost, isBlockedIp, redactUrl } from "./lib.ts";

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_USER_AGENT = "pi-webfetch/0.1 (+https://pi.dev)";
const DEFAULT_ACCEPT =
  "text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.9,application/xml;q=0.8,*/*;q=0.1";
const ALLOW_PRIVATE_HINT = "Set PI_WEBFETCH_ALLOW_PRIVATE=1 to allow this.";

export interface LookupAddress {
  address: string;
  family: number;
}

export type ResolveFn = (
  hostname: string,
  options: { all: true; verbatim: boolean },
) => Promise<LookupAddress[]>;

const defaultResolver: ResolveFn = (hostname, options) => lookup(hostname, options);

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortReason(signal);
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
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
 * Validate a URL and return the addresses that the connection must use.
 * IP literals bypass DNS; hostnames are resolved exactly once. The optional
 * signal covers the resolver, so a slow/hostile DNS answer cannot outlive the
 * caller's timeout.
 */
export async function assertReachable(
  url: URL,
  allowPrivate: boolean,
  resolver: ResolveFn = defaultResolver,
  signal?: AbortSignal,
): Promise<LookupAddress[]> {
  throwIfAborted(signal);
  const shown = redactUrl(url.href);
  // The caller (fetchPinned) knows the original URL; this layer only knows the
  // hop that failed.
  const detail = { finalUrl: url.href };
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new FetchFailure(
      "scheme",
      `Only http and https URLs are supported (got ${url.protocol}) for ${shown}.`,
      detail,
    );
  }

  const host = bareHost(url.hostname);
  if (!allowPrivate && (host === "localhost" || host.endsWith(".localhost"))) {
    throw new FetchFailure(
      "blocked",
      `Refusing to fetch ${shown}: ${host} is a loopback hostname. ${ALLOW_PRIVATE_HINT}`,
      detail,
    );
  }

  const literalFamily = isIP(host);
  let addresses: LookupAddress[];
  if (literalFamily === 4 || literalFamily === 6) {
    addresses = [{ address: host, family: literalFamily }];
  } else {
    try {
      addresses = await raceAbort(resolver(host, { all: true, verbatim: true }), signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new FetchFailure("dns", `Could not resolve ${host} for ${shown}.`, detail);
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      throw new FetchFailure("dns", `Could not resolve ${host} for ${shown}.`, detail);
    }
  }

  throwIfAborted(signal);
  if (!allowPrivate) {
    for (const { address } of addresses) {
      if (isBlockedIp(address)) {
        throw new FetchFailure(
          "blocked",
          `Refusing to fetch ${shown}: ${host} resolves to ${address}, a private or reserved address. ` +
            ALLOW_PRIVATE_HINT,
          detail,
        );
      }
    }
  }

  return addresses;
}

function familyNumber(value: unknown): number {
  if (value === 4 || value === "4" || value === "IPv4") return 4;
  if (value === 6 || value === "6" || value === "IPv6") return 6;
  return 0;
}

/**
 * Build a net.connect/dns.lookup-compatible lookup that can only ever return
 * the already-validated addresses. Hostname resolution is intentionally
 * ignored, which removes the DNS-rebinding window between check and connect.
 */
export function createPinnedLookup(
  addresses: LookupAddress[],
): (hostname: string, options: any, callback: any) => void {
  const pinned = addresses.map(({ address, family }) => ({ address, family }));

  return (_hostname: string, options: any, callback: any): void => {
    const opts = typeof options === "number" ? { family: options } : (options ?? {});
    const family = familyNumber(opts.family);
    const matching = family === 0 ? pinned : pinned.filter((entry) => entry.family === family);

    if (matching.length === 0) {
      const error = Object.assign(
        new Error(`No pinned address${family ? ` for IPv${family}` : ""} is available.`),
        { code: "ENOTFOUND" },
      );
      callback(error);
      return;
    }

    if (opts.all) {
      callback(null, matching.map((entry) => ({ ...entry })));
      return;
    }

    const first = matching[0]!;
    callback(null, first.address, first.family);
  };
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; code?: unknown };
  return (
    candidate.name === "AbortError" ||
    candidate.name === "TimeoutError" ||
    candidate.code === "ABORT_ERR"
  );
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as { code?: unknown; cause?: { code?: unknown } };
  const code = candidate.cause?.code ?? candidate.code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

interface CappedBody {
  bytes: Uint8Array;
  cut: boolean;
  /** The transport ended before the advertised body was complete. */
  incomplete: boolean;
  code?: string;
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  signal: AbortSignal,
): Promise<CappedBody> {
  if (!body) return { bytes: new Uint8Array(), cut: false, incomplete: false };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let cut = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;

      if (total + value.length > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        total = maxBytes;
        cut = true;
        await reader.cancel().catch(() => {});
        break;
      }

      chunks.push(value);
      total += value.length;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (isAbort(error, signal)) throw error;
    // A dropped or truncated connection still leaves useful bytes behind.
    // Returning them beats discarding a long article because the last packet
    // never arrived.
    return { bytes: concatChunks(chunks, total), cut, incomplete: true, code: errorCode(error) };
  }

  return { bytes: concatChunks(chunks, total), cut, incomplete: false };
}

export interface PinnedResponse {
  status: number;
  headers: Headers;
  url: string;
  bytes: Uint8Array;
  cut: boolean;
  /** The body ended early; `bytes` holds what arrived. */
  incomplete: boolean;
  /** Human-readable Retry-After value from a 429/503 response. */
  retryAfter?: string;
  /** Transport error code when `incomplete` is true. */
  code?: string;
}

export interface FetchPinnedOptions {
  allowPrivate: boolean;
  resolver?: ResolveFn;
  maxBytes?: number;
  maxRedirects?: number;
  userAgent?: string;
  accept?: string;
  /** Extra attempts for retryable transport errors and 502/503/504. Default 1. */
  retries?: number;
  /** Delay before a retry, in ms. Tests inject a tiny delay. */
  retryDelayMs?: (attempt: number) => number;
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const RETRYABLE_STATUS = new Set([502, 503, 504]);
// A retry is only useful within the request budget; a longer server hint is
// reported to the caller instead of sleeping through it.
const RETRY_AFTER_MAX_MS = 5_000;
const RETRYABLE_CODES = new Set([
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "UND_ERR_RES_CONTENT_LENGTH_MISMATCH",
  "UND_ERR_SOCKET",
  "ERR_HTTP2_STREAM_ERROR",
  "ERR_HTTP2_REFUSED_STREAM",
]);

/** Parse a Retry-After header (seconds or HTTP date) into milliseconds. */
function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1_000;
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - Date.now());
}

/** Parse a Retry-After header (seconds or HTTP date) into a short value. */
export function parseRetryAfter(value: string | null): string | undefined {
  const ms = retryAfterMs(value);
  return ms === undefined ? undefined : `${Math.ceil(ms / 1_000)} s`;
}

function defaultRetryDelay(attempt: number): number {
  return 150 + attempt * 150 + Math.floor(Math.random() * 200);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Fetch a URL while pinning every hop to its validated DNS answers. Redirects
 * are followed manually so each new URL goes through the same check/resolve/
 * pin sequence.
 */
export async function fetchPinned(
  url: string,
  signal: AbortSignal,
  options: FetchPinnedOptions,
): Promise<PinnedResponse> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const retries = Math.max(0, options.retries ?? 1);
  const retryDelay = options.retryDelayMs ?? defaultRetryDelay;
  let current = url;
  let redirects = 0;

  hop: while (true) {
    throwIfAborted(signal);
    let parsed: URL;
    try {
      parsed = new URL(current);
    } catch {
      throw new FetchFailure("url", `Not a valid absolute URL: ${redactUrl(current)}.`);
    }
    const shown = redactUrl(parsed.href);

    // This is the only resolution of this hop. The same addresses are handed
    // to the agent below, so the connection cannot pick a different answer.
    let addresses: LookupAddress[];
    try {
      addresses = await assertReachable(parsed, options.allowPrivate, options.resolver, signal);
    } catch (error) {
      if (error instanceof FetchFailure) {
        error.requestedUrl ??= url;
        error.finalUrl ??= parsed.href;
        if (parsed.href !== url) error.message = `${error.message} (requested ${redactUrl(url)})`;
      }
      throw error;
    }
    let attempt = 0;
    let bestPartial: PinnedResponse | undefined;

    while (true) {
      throwIfAborted(signal);
      // undici negotiates HTTP/2 by default; a retry uses HTTP/1.1 because
      // stream errors and truncated H2 responses are what triggered it.
      const agent = new Agent({
        connect: { lookup: createPinnedLookup(addresses) },
        ...(attempt > 0 ? { allowH2: false } : {}),
      });

      try {
        let response: Awaited<ReturnType<typeof undiciFetch>>;
        try {
          response = await undiciFetch(parsed, {
            redirect: "manual",
            dispatcher: agent,
            signal,
            headers: {
              "user-agent": options.userAgent ?? DEFAULT_USER_AGENT,
              accept: options.accept ?? DEFAULT_ACCEPT,
              "accept-language": "en;q=0.9,*;q=0.5",
              "accept-encoding": "gzip, deflate, br",
            },
          });
        } catch (error) {
          if (isAbort(error, signal)) throw error;
          const code = errorCode(error);
          if (attempt < retries && code && RETRYABLE_CODES.has(code)) {
            attempt++;
            await sleep(retryDelay(attempt), signal);
            continue;
          }
          if (bestPartial) return bestPartial;
          const origin = parsed.href !== url ? ` (redirected from ${redactUrl(url)})` : "";
          throw new FetchFailure(
            "network",
            `Network error fetching ${shown}${origin}${code ? ` (${code})` : ""}.`,
            { code, requestedUrl: url, finalUrl: parsed.href },
          );
        }

        const location = response.headers.get("location");
        if (REDIRECT_STATUS.has(response.status) && location) {
          await response.body?.cancel().catch(() => {});

          if (redirects >= maxRedirects) {
            const origin = parsed.href !== url ? ` (redirected from ${redactUrl(url)})` : "";
            throw new FetchFailure(
              "redirect",
              `Too many redirects (limit ${maxRedirects}) fetching ${shown}${origin}.`,
              { status: response.status, requestedUrl: url, finalUrl: parsed.href },
            );
          }
          redirects++;

          try {
            current = new URL(location, parsed).href;
          } catch {
            throw new FetchFailure(
              "url",
              `Redirect to an invalid URL from ${shown}: ${redactUrl(location)}.`,
              { status: response.status, requestedUrl: url, finalUrl: parsed.href },
            );
          }
          continue hop;
        }

        const retryAfterValue = response.headers.get("retry-after");
        const retryAfter = parseRetryAfter(retryAfterValue);

        if (response.status < 200 || response.status >= 300) {
          // Do not download a multi-megabyte error page that will be discarded.
          await response.body?.cancel().catch(() => {});
          const hintedDelay = retryAfterMs(retryAfterValue);
          const hintAllowsRetry = hintedDelay === undefined || hintedDelay <= RETRY_AFTER_MAX_MS;
          if (attempt < retries && RETRYABLE_STATUS.has(response.status) && hintAllowsRetry) {
            attempt++;
            await sleep(hintedDelay ?? retryDelay(attempt), signal);
            continue;
          }
          // A later error must not throw away bytes from an earlier attempt.
          if (bestPartial) return bestPartial;
          return {
            status: response.status,
            headers: response.headers,
            url: response.url || parsed.href,
            bytes: new Uint8Array(),
            cut: false,
            incomplete: false,
            retryAfter,
          };
        }

        const read = await readCapped(response.body, maxBytes, signal);
        const result: PinnedResponse = {
          status: response.status,
          headers: response.headers,
          url: response.url || parsed.href,
          bytes: read.bytes,
          cut: read.cut,
          incomplete: read.incomplete,
          code: read.code,
        };

        if (read.incomplete) {
          if (!bestPartial || read.bytes.length > bestPartial.bytes.length) bestPartial = result;
          // Some truncations arrive without a code; any non-abort read error
          // is worth one retry.
          const retryable = read.code ? RETRYABLE_CODES.has(read.code) : true;
          if (attempt < retries && retryable) {
            attempt++;
            await sleep(retryDelay(attempt), signal);
            continue;
          }
          return bestPartial;
        }

        return result;
      } finally {
        // Always tear down the per-hop pool after its body is consumed/cancelled.
        await agent.destroy().catch(() => {});
      }
    }
  }
}
