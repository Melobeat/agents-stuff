/**
 * Host-independent helpers for webfetch.
 *
 * Nothing in this module imports pi. Keep it that way so `node --test` can
 * import it with type stripping enabled.
 */
import { createHash } from "node:crypto";
import { BlockList, isIP } from "node:net";
import { parseHTML } from "linkedom";

export type FetchFormat = "markdown" | "text" | "html";

// ---------------------------------------------------------------------------
// Network policy
// ---------------------------------------------------------------------------

const blockedRanges = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24], // deprecated 6to4 relay anycast
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blockedRanges.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  // IPv4-compatible IPv6 (deprecated, still routable on some stacks).
  ["::", 96],
  ["64:ff9b::", 96], // NAT64 well-known prefix
  ["64:ff9b:1::", 48], // NAT64 local-use prefix (RFC 8215)
  ["100::", 64],
  ["2001::", 32], // Teredo
  ["2001:2::", 48], // benchmarking
  ["2001:10::", 28], // ORCHID
  ["2001:20::", 28], // ORCHIDv2
  ["2001:30::", 28],
  ["2001:db8::", 32],
  ["2002::", 16], // 6to4
  ["3fff::", 20], // documentation (RFC 9637)
  ["::ffff:0:0:0", 96], // IPv4-translated
  ["fc00::", 7],
  ["fec0::", 10], // deprecated IPv6 site-local
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  blockedRanges.addSubnet(network, prefix, "ipv6");
}

/** Parse the IPv4 tail of an IPv4-mapped IPv6 address, else null. */
function mappedIpv4(address: string): string | null {
  const dotted = /^(?:(?:0{1,4}:){5}|::)ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (dotted) {
    const octets = dotted[1]!.split(".").map(Number);
    if (octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      return octets.join(".");
    }
    return null;
  }

  const hex = /^(?:(?:0{1,4}:){5}|::)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (!hex) return null;
  const high = Number.parseInt(hex[1]!, 16);
  const low = Number.parseInt(hex[2]!, 16);
  return `${(high >> 8) & 255}.${high & 255}.${(low >> 8) & 255}.${low & 255}`;
}

export function isBlockedIp(address: string): boolean {
  // Zone IDs are scoped to a local interface; never treat them as public.
  if (address.includes("%")) return true;
  const version = isIP(address);
  if (version === 4) return blockedRanges.check(address, "ipv4");
  if (version === 6) {
    const mapped = mappedIpv4(address);
    if (mapped) return blockedRanges.check(mapped, "ipv4");
    return blockedRanges.check(address, "ipv6");
  }
  return true;
}

export function bareHost(hostname: string): string {
  return hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
}

// ---------------------------------------------------------------------------
// URLs
// ---------------------------------------------------------------------------

/** Add https:// to a bare host (including host:port) and drop the fragment. */
export function normalizeUrl(input: string): string {
  const trimmed = input.trim();
  const hasAuthority = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  const knownScheme = /^(?:https?|ftp|file|data|mailto|javascript):/i.test(trimmed);
  const withScheme = hasAuthority || knownScheme ? trimmed : `https://${trimmed}`;
  const url = new URL(withScheme);
  url.hash = "";
  return url.href;
}

const SENSITIVE_KEY = /(?:token|secret|signature|credential|passw(?:or)?d|session|authorization|api[-_]?key|client[-_]?secret)/i;
const SENSITIVE_SHORT_KEY = /(?:^|[-_])(?:key|sig|auth|code|pwd|pass)(?:$|[-_])/i;

function isSensitiveQueryKey(key: string): boolean {
  return SENSITIVE_KEY.test(key) || SENSITIVE_SHORT_KEY.test(key);
}

/** Redact userinfo and sensitive query values before a URL reaches an error message. */
export function redactUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return input
      // Also cover userinfo on a malformed URL with no authority marker at all.
      .replace(/(^|\/\/)[^/@\s]+@/g, "$1[redacted]@")
      .replace(/([?&][^=&#\s]+)=([^&#\s]*)/g, "$1=[redacted]")
      .replace(/#.*$/, "");
  }
  if (url.username || url.password) {
    url.username = "redacted";
    url.password = "";
  }
  for (const key of [...url.searchParams.keys()]) {
    if (isSensitiveQueryKey(key)) url.searchParams.set(key, "[redacted]");
  }
  url.hash = "";
  // Some malformed inputs parse as an opaque scheme whose path contains
  // userinfo (`user:pass@host`). The URL parser does not expose that as a
  // username, so redact the authority-looking prefix as a string.
  const href = url.href;
  if (!url.username && !url.password && href.includes("@")) {
    return href.replace(/(^|\/\/)[^/@\s]+@/g, "$1[redacted]@");
  }
  return href;
}

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

function headerCharset(contentType: string): string | undefined {
  return /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType)?.[1]?.toLowerCase();
}

function bomCharset(bytes: Uint8Array): { charset: string; skip: number } | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { charset: "utf-8", skip: 3 };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { charset: "utf-16le", skip: 2 };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { charset: "utf-16be", skip: 2 };
  }
  return undefined;
}

function metaCharset(bytes: Uint8Array): string | undefined {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2048));
  return (
    /<meta\b[^>]*\bcharset\s*=\s*["']?\s*([^"'\s/>;]+)/i.exec(head)?.[1]?.toLowerCase() ??
    /<meta\b[^>]*\bcontent\s*=\s*["'][^"']*charset\s*=\s*([^"'\s;]+)/i.exec(head)?.[1]?.toLowerCase()
  );
}

/**
 * Trim an incomplete trailing multibyte UTF-8 sequence (a lead byte plus up to
 * three continuation bytes cut before the sequence finishes). Complete
 * sequences and invalid byte runs are left untouched.
 */
export function trimIncompleteUtf8(bytes: Uint8Array): Uint8Array {
  let index = bytes.length;
  let continuation = 0;
  while (index > 0 && continuation < 3 && (bytes[index - 1]! & 0xc0) === 0x80) {
    index--;
    continuation++;
  }
  if (index === 0) return bytes;
  const leadIndex = index - 1;
  const lead = bytes[leadIndex]!;
  let expected: number;
  if (lead >= 0xc0 && lead <= 0xdf) expected = 2;
  else if (lead >= 0xe0 && lead <= 0xef) expected = 3;
  else if (lead >= 0xf0 && lead <= 0xf7) expected = 4;
  else return bytes;
  if (expected <= continuation + 1) return bytes;

  // Invalid lead/continuation combinations are not a valid cut sequence.
  if (lead < 0xc2 || lead > 0xf4) return bytes;
  const second = bytes[leadIndex + 1];
  if (second !== undefined) {
    if (lead === 0xe0 && second < 0xa0) return bytes;
    if (lead === 0xed && second > 0x9f) return bytes;
    if (lead === 0xf0 && second < 0x90) return bytes;
    if (lead === 0xf4 && second > 0x8f) return bytes;
  }
  return bytes.subarray(0, leadIndex);
}

/** BOM, then HTTP charset, then <meta charset>, then UTF-8. */
export function decode(
  bytes: Uint8Array,
  contentType: string,
  options: { trimIncompleteUtf8?: boolean } = {},
): { text: string; charset: string } {
  const bom = bomCharset(bytes);
  const body = bytes.subarray(bom?.skip ?? 0);
  const candidates = [bom?.charset, headerCharset(contentType), metaCharset(bytes), "utf-8"];
  for (const charset of candidates) {
    if (!charset) continue;
    try {
      const normalized = charset.trim().toLowerCase();
      const input =
        options.trimIncompleteUtf8 && (normalized === "utf-8" || normalized === "utf8")
          ? trimIncompleteUtf8(body)
          : body;
      return { text: new TextDecoder(charset).decode(input), charset };
    } catch {
      // Try the next candidate instead of giving up on an unsupported header label.
    }
  }
  const input = options.trimIncompleteUtf8 ? trimIncompleteUtf8(body) : body;
  return { text: new TextDecoder("utf-8").decode(input), charset: "utf-8" };
}

export function isHtml(contentType: string, text: string): boolean {
  const mime = contentType.split(";")[0]!.trim().toLowerCase();
  if (mime === "text/html" || mime === "application/xhtml+xml") return true;
  if (mime && mime !== "application/octet-stream" && mime !== "text/plain") return false;
  return /^\s*(<!doctype\s+html|<html[\s>])/i.test(text);
}

export function isTexty(contentType: string): boolean {
  const mime = contentType.split(";")[0]!.trim().toLowerCase();
  if (mime.startsWith("image/")) return false;
  return (
    mime === "" ||
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/graphql" ||
    mime === "application/x-www-form-urlencoded" ||
    mime === "application/x-ndjson" ||
    mime === "application/yaml" ||
    mime === "application/toml" ||
    mime === "application/csv" ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml") ||
    mime === "application/javascript"
  );
}

// ---------------------------------------------------------------------------
// Text cleanup
// ---------------------------------------------------------------------------

interface Fence {
  char: string;
  length: number;
}

type FenceLineState = "outside" | "opening" | "inside";

function fenceMarker(line: string): Fence | null {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!match) return null;
  const marker = match[1]!;
  return { char: marker[0]!, length: marker.length };
}

function closesFence(line: string, fence: Fence): boolean {
  const closing = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
  return Boolean(closing && closing[1]![0] === fence.char && closing[1]!.length >= fence.length);
}

/** One fence scanner for every caller that must leave code blocks alone. */
function* scanFenceLines(lines: string[]): Generator<{ line: string; index: number; state: FenceLineState }> {
  let fence: Fence | null = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (fence) {
      yield { line, index, state: "inside" };
      if (closesFence(line, fence)) fence = null;
      continue;
    }
    const opening = fenceMarker(line);
    if (opening) {
      fence = opening;
      yield { line, index, state: "opening" };
      continue;
    }
    yield { line, index, state: "outside" };
  }
}

/**
 * Normalize line endings, strip insignificant trailing whitespace, and collapse
 * blank runs. Markdown hard breaks (two trailing spaces) and blank lines inside
 * fenced code blocks are preserved.
 */
export function tidy(text: string): string {
  const out: string[] = [];

  for (const { line: raw, state } of scanFenceLines(text.replace(/\r\n?/g, "\n").split("\n"))) {
    if (state !== "outside") {
      out.push(state === "opening" ? raw.replace(/[ \t]+$/, "") : raw);
      continue;
    }

    const line = raw.trim() === "" ? "" : raw.replace(/[ \t]+$/, (whitespace) => (whitespace.length >= 2 ? "  " : ""));
    if (line === "" && out.length > 0 && out[out.length - 1] === "") continue;
    out.push(line);
  }

  while (out.length > 0 && out[0]!.trim() === "") out.shift();
  while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
  return out.join("\n");
}

/**
 * Remove invisible characters that break words and searches: soft hyphens,
 * zero-width spaces, and word joiners. Map non-breaking hyphens to ASCII `-`
 * and keep ZWNJ/ZWJ so joining text and emoji sequences survive.
 */
export function normalizeCharacters(text: string): string {
  return text.replace(/[\u00ad\u200b\u2060]/g, "").replace(/\u2011/g, "-");
}

/** Run a line transform outside fenced code blocks; null drops the line. */
function mapOutsideFences(text: string, transform: (line: string) => string | null): string {
  const out: string[] = [];

  for (const { line, state } of scanFenceLines(text.split("\n"))) {
    if (state !== "outside") {
      out.push(line);
      continue;
    }
    const transformed = transform(line);
    if (transformed !== null) out.push(transformed);
  }

  return out.join("\n");
}

const EMBEDDED_MARKUP = /<(script|style|svg|iframe|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
// A multi-line embedded block is only recognized at the start of a line, so
// inline code such as `<script>` in prose does not swallow the rest of the page.
const EMBEDDED_TAG = /^\s*<(script|style|svg|iframe|template|noscript)\b[^>]*>/i;
const EMBEDDED_TAG_ANY = /<\/?(?:script|style|svg|iframe|template|noscript)\b[^>]*>/gi;
const LEAKED_TAG =
  /<\/?(?:address|article|aside|b|blockquote|br|dd|details|dialog|div|dl|dt|em|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|i|img|li|main|nav|ol|p|picture|section|small|source|span|strong|sub|summary|sup|table|tbody|td|tfoot|th|thead|tr|ul)\b[^>]*>/gi;

function cleanMarkupLine(line: string): string {
  if (!/<[a-z!/]/i.test(line)) return line;
  const cleaned = line.replace(EMBEDDED_MARKUP, " ").replace(LEAKED_TAG, " ");
  if (cleaned === line) return line;
  return cleaned.replace(/[ \t]{2,}/g, " ").trimEnd();
}

/**
 * Defuddle occasionally leaves raw markup in its Markdown output. Remove
 * embedded scripts/SVG (including multi-line blocks) and known block tags, but
 * never touch fenced code.
 */
export function stripMarkupLeaks(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let embedded: string | null = null;

  for (const { line, index, state } of scanFenceLines(lines)) {
    if (state !== "outside") {
      out.push(line);
      continue;
    }

    if (embedded) {
      const closing = new RegExp(`</${embedded}\\s*>`, "i").exec(line);
      if (closing) {
        embedded = null;
        // Keep any real text that follows the closing tag on the same line.
        const rest = line.slice(closing.index + closing[0].length);
        if (rest.trim()) out.push(cleanMarkupLine(rest));
      }
      continue;
    }

    const open = EMBEDDED_TAG.exec(line);
    if (open) {
      const tag = open[1]!.toLowerCase();
      const closingTag = new RegExp(`</${tag}\\s*>`, "i");
      const selfClosing = /\/\s*>$/.test(open[0]);
      const closesOnLine = closingTag.test(line);
      const closesLater = !closesOnLine && closingTag.test(lines.slice(index + 1).join("\n"));

      if (!selfClosing && closesLater) {
        // Drop the whole multi-line block, including its text content, but
        // keep any real text that preceded the opening tag.
        const before = line.slice(0, open.index);
        if (before.trim()) out.push(cleanMarkupLine(before));
        embedded = tag;
        continue;
      }

      if (selfClosing || !closesOnLine) {
        // A self-closing or unmatched embedded tag must not swallow the rest
        // of the page; strip just the tag and keep the line's real text.
        out.push(cleanMarkupLine(line.replace(EMBEDDED_TAG_ANY, " ")).trim());
        continue;
      }
    }

    out.push(cleanMarkupLine(line));
  }

  return out.join("\n");
}

const BOILERPLATE_LINES = [
  /^(?:we|this (?:web)?site|our (?:web)?site) (?:use|uses) cookies/i,
  /^(?:we|our) (?:and our )?partners (?:use|store) cookies/i,
  /^cookies? (?:are|is) (?:used|necessary|required)/i,
  /^(?:accept|reject)(?: all)?(?: cookies)?$/i,
  /^(?:manage|change|customize)(?: your)?(?: cookie)? (?:settings|preferences|options)/i,
  /^(?:cookie|privacy) (?:policy|notice|settings|preferences)\b/i,
  /^(?:terms (?:of use|and conditions|of service)|legal notice|imprint)$/i,
  /^by (?:clicking|continuing|using|submitting)\b/i,
  /^(?:sign up|subscribe)(?: for| to)?(?: our| the)? newsletter/i,
  /^newsletter$/i,
  /^(?:affiliate|advertising) (?:disclosure|links?|notice)\b/i,
  /^(?:brief|full) content (?:is )?visible\b/i,
  /double tap to (?:read|expand)\b/i,
  /^(?:advertisement|sponsored)\b/i,
  /^(?:all rights reserved|copyright|©)/i,
  /^powered by\b/i,
  /^(?:onetrust|cookiebot|didomi|usercentrics|trustarc|optanon|cookieconsent)\b/i,
  /^(?:skip to (?:main )?content|back to top|menu|search|share|follow us)$/i,
];

/** Drop common consent-banner, newsletter, and chrome lines from extracted text. */
export function stripBoilerplate(text: string): string {
  const reduced = mapOutsideFences(text, (line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.length > 1_200) return line;
    return BOILERPLATE_LINES.some((pattern) => pattern.test(trimmed)) ? null : line;
  });
  return reduced.replace(/\n{3,}/g, "\n\n");
}

const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "caption",
  "dd",
  "details",
  "dialog",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hgroup",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);

const SKIP_TAGS = new Set(["script", "style", "noscript", "template", "svg", "iframe", "canvas", "audio", "video"]);

/** Block-aware HTML-to-text conversion used by the fallback extractor. */
export function htmlToText(html: string): string {
  const { document } = parseHTML(`<html><body>${html}</body></html>`);
  const body = document.body as any;
  if (!body) return "";

  const chunks: string[] = [];
  const preBlocks: string[] = [];
  const newline = (): void => {
    const last = chunks[chunks.length - 1];
    if (last === undefined || !last.endsWith("\n")) chunks.push("\n");
  };
  const serializePre = (node: any): string => {
    if (node.nodeType === 3) return String(node.textContent ?? "");
    if (node.nodeType !== 1) return "";

    const tag = String(node.tagName ?? "").toLowerCase();
    if (SKIP_TAGS.has(tag)) return "";
    if (tag === "br" || tag === "hr") return "\n";
    if (tag === "img") {
      const alt = node.getAttribute?.("alt");
      return alt ? ` ${alt} ` : "";
    }

    const block = BLOCK_TAGS.has(tag);
    let output = block ? "\n" : "";
    for (const child of node.childNodes ?? []) output += serializePre(child);
    return block ? `${output}\n` : output;
  };
  const walk = (node: any): void => {
    if (node.nodeType === 3) {
      chunks.push(String(node.textContent ?? "").replace(/\s+/g, " "));
      return;
    }
    if (node.nodeType !== 1) return;

    const tag = String(node.tagName ?? "").toLowerCase();
    if (SKIP_TAGS.has(tag)) return;
    if (tag === "br" || tag === "hr") {
      chunks.push("\n");
      return;
    }
    if (tag === "img") {
      const alt = node.getAttribute?.("alt");
      if (alt) chunks.push(` ${alt} `);
      return;
    }
    if (tag === "pre") {
      // Hide preformatted content from tidy so blank lines survive, then put
      // it back verbatim after the surrounding text is normalized.
      const token = `\u0000PRE${preBlocks.length}\u0000`;
      let content = "";
      for (const child of node.childNodes ?? []) content += serializePre(child);
      preBlocks.push(content);
      newline();
      chunks.push(token);
      newline();
      return;
    }

    const block = BLOCK_TAGS.has(tag);
    if (block) newline();
    for (const child of node.childNodes ?? []) walk(child);
    if (block) newline();
  };

  for (const child of body.childNodes ?? []) walk(child);
  let text = tidy(chunks.join(""));
  for (let index = 0; index < preBlocks.length; index++) {
    text = text.replaceAll(`\u0000PRE${index}\u0000`, () => preBlocks[index]!);
  }
  return text.replace(/^\n+|\n+$/g, "");
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
}

export function clean(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const ISO_DATE = /^\d{4}(?:[-/.]\d{1,2}(?:[-/.]\d{1,2})?)?(?:[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*(?:Z|UTC|GMT|[+-]\d{2}:?\d{2}))?)?$/i;
const NUMERIC_DATE = /^\d{1,2}[-/]\d{1,2}[-/]\d{2,4}(?:[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*(?:Z|UTC|GMT|[+-]\d{2}:?\d{2}))?)?$/i;
const MONTH_NAME = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i;

/** Defuddle happily reports "© 2026 GitHub, Inc." as a publish date. Keep only real dates. */
export function asDate(value: unknown): string | undefined {
  const text = clean(value);
  if (!text) return undefined;
  if (Number.isNaN(Date.parse(text))) return undefined;
  const dateLike =
    ISO_DATE.test(text) ||
    NUMERIC_DATE.test(text) ||
    (MONTH_NAME.test(text) && /\b\d{4}\b/.test(text));
  return dateLike ? text : undefined;
}

// ---------------------------------------------------------------------------
// Display safety
// ---------------------------------------------------------------------------

/** Remove ANSI/OSC escapes and other terminal control characters from metadata. */
export function stripControlSequences(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, "");
}

/** Control-free, single-line text for TUI metadata. */
export function sanitizeDisplay(text: string): string {
  return stripControlSequences(text).replace(/[\s\u000b\u000c]+/g, " ").trim();
}

/** A safe single-line title for content and metadata. */
export function sanitizeTitle(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const text = sanitizeDisplay(normalizeCharacters(value));
  if (!text) return undefined;
  return text.length > 200 ? `${text.slice(0, 199).trimEnd()}…` : text;
}

/** Stable identity for one extracted text, used to validate continuations. */
export function textId(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

// ---------------------------------------------------------------------------
// Chunking
// ---------------------------------------------------------------------------

/** Character offsets split words and links; nudge the end to a whitespace boundary. */
export function snapEnd(text: string, start: number, end: number): number {
  if (end >= text.length) return text.length;
  const window = text.slice(start, end);
  const newline = window.lastIndexOf("\n");
  if (newline >= window.length * 0.85) return start + newline + 1;
  const space = window.lastIndexOf(" ");
  if (space >= window.length * 0.85) return start + space + 1;
  return end;
}

export interface TextChunk {
  start: number;
  end: number;
  text: string;
  nextOffset?: number;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Slice a page for one call. Offsets are exact: concatenating successive
 * chunks reproduces the source text exactly (no words dropped at boundaries).
 * A boundary that would split an emoji/surrogate pair is moved back one code
 * unit so JSON/UTF-8 transport cannot replace half of it with U+FFFD.
 */
export function chunkText(text: string, offset: number, maxChars: number): TextChunk {
  const total = text.length;
  const start = Math.max(0, Math.min(offset, total));
  let end = Math.min(start + maxChars, total);
  if (end < total) end = snapEnd(text, start, end);
  if (end > start && end < total) {
    if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) end--;
  }
  if (end <= start) end = Math.min(start + Math.max(2, maxChars), total);
  return { start, end, text: text.slice(start, end), nextOffset: end < total ? end : undefined };
}

// ---------------------------------------------------------------------------
// Titles
// ---------------------------------------------------------------------------

function titleKey(value: string): string {
  return value
    .replace(/^#{1,6}\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Compare the base title, ignoring ``Title | Site`` / ``Title — Site`` suffixes. */
function titleBase(value: string): string {
  return titleKey(value)
    .replace(/\s+(?:\||—|–|·|-)\s+.*$/, "")
    .trim();
}

function startsWithTitle(haystack: string, needle: string): boolean {
  if (!needle || !haystack.startsWith(needle)) return false;
  if (haystack === needle) return true;
  const next = haystack.slice(needle.length, needle.length + 1);
  return next === " " || next === ":" || next === "|" || next === "-" || next === "–" || next === "—" || next === "·";
}

/** Add a title to a page body unless the body already starts with it. */
export function withTitle(text: string, title: string | undefined, format: FetchFormat): string {
  const safeTitle = sanitizeTitle(title);
  if (!safeTitle || format === "html") return text;

  const trimmed = text.trimStart();
  const wanted = titleBase(safeTitle);
  if (text.length === 0) return format === "markdown" ? `# ${safeTitle}` : safeTitle;
  // A whitespace-only chunk is still page text; keep it so chunks round-trip.
  if (trimmed.length === 0) return format === "markdown" ? `# ${safeTitle}\n\n${text}` : `${safeTitle}\n\n${text}`;

  const firstLine = titleBase(trimmed.split("\n", 1)[0]!);
  if (firstLine && wanted && (startsWithTitle(firstLine, wanted) || startsWithTitle(wanted, firstLine))) {
    return text;
  }

  return format === "markdown" ? `# ${safeTitle}\n\n${text}` : `${safeTitle}\n\n${text}`;
}
