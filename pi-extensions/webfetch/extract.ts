/**
 * Local-only page extraction for webfetch.
 *
 * Defuddle runs with `useAsync: false` and a fetch function that refuses every
 * request. Site-specific async extractors (YouTube, Reddit, X, ...) must never
 * reach the network from here.
 */
import { channel } from "node:diagnostics_channel";
import { Defuddle } from "defuddle/node";
import { parseHTML } from "linkedom";
import { FetchFailure } from "./errors.ts";
import {
  asDate,
  clean,
  countWords,
  htmlToText,
  normalizeCharacters,
  redactUrl,
  sanitizeDisplay,
  sanitizeTitle,
  stripBoilerplate,
  stripMarkupLeaks,
  tidy,
} from "./lib.ts";
import type { FetchFormat } from "./lib.ts";

export interface Extracted {
  text: string;
  title?: string;
  site?: string;
  author?: string;
  published?: string;
  words: number;
  extracted: boolean;
  note?: string;
}

const JUNK_SELECTOR =
  "script, style, noscript, template, svg, iframe, nav, footer, aside, header, form, " +
  '[role="banner"], [role="navigation"], [role="contentinfo"], [role="complementary"], [aria-hidden="true"]';

const blockedFetchChannel = channel("pi.webfetch.blocked-fetch");

/** A Defuddle fetch override that fails closed if an extractor tries to leave the machine. */
const noNetworkFetch = (() => {
  blockedFetchChannel.publish({ source: "defuddle" });
  throw new FetchFailure("network", "Defuddle attempted a network request; local extraction is enforced.");
}) as unknown as typeof globalThis.fetch;

// ---------------------------------------------------------------------------
// Bot-wall and empty-page detection
// ---------------------------------------------------------------------------

/** Unambiguous signs that the site served a wall instead of the page. */
const HARD_BLOCK_MARKERS: ReadonlyArray<readonly [string, string]> = [
  ["you signed in with another tab or window", "a GitHub login shell"],
  ["making sure you're not a bot", "a Cloudflare bot check"],
  ["checking your browser before accessing", "a Cloudflare browser check"],
  ["verify you are human", "a human-verification wall"],
  ["you've been blocked by network security", "a network security block"],
  ["target url returned error 4", "an upstream 4xx error from the reader proxy"],
  ["enable javascript and cookies to continue", "a JavaScript/cookie wall"],
];

/** Ambiguous signs; only a wall when the page is also thin. */
const SOFT_BLOCK_MARKERS: ReadonlyArray<readonly [string, string]> = [
  ["just a moment", "a Cloudflare interstitial"],
  ["attention required", "a Cloudflare challenge"],
  ["access denied", "an access-denied page"],
  ["enable javascript", "a JavaScript requirement"],
  ["please turn javascript on", "a JavaScript requirement"],
  ["skip to main content", "a navigation-only page"],
  ["redirecting", "a JavaScript or meta-refresh redirect shell"],
];

function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u00ad\u200b\u200c\u200d\u2060]/g, "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, " ");
}

/** Return a description of the wall, or undefined for real content. */
export function detectBlock(text: string): string | undefined {
  const head = normalizeForMatch(normalizeCharacters(text).slice(0, 8_000));
  for (const [marker, reason] of HARD_BLOCK_MARKERS) {
    if (head.includes(marker)) return reason;
  }
  const thin = countWords(text) < 40 || text.length < 600;
  if (thin) {
    for (const [marker, reason] of SOFT_BLOCK_MARKERS) {
      if (head.includes(marker)) return reason;
    }
  }
  return undefined;
}

/** Evidence-based per-site guidance; used only when a call has already failed. */
export function siteHint(pageUrl: string | undefined): string | undefined {
  if (!pageUrl) return undefined;
  let host: string;
  try {
    host = new URL(pageUrl).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return undefined;
  }
  if (host === "reddit.com" || host.endsWith(".reddit.com")) {
    return "Reddit blocks automated readers; old.reddit, .json, and public mirrors are usually blocked too. Use a search result, an archive, or another source.";
  }
  if (host === "r.jina.ai") {
    return "The upstream site blocked the reader proxy; fetch the original URL or use another source.";
  }
  return undefined;
}

function blockedFailure(reason: string, pageUrl: string | undefined, redirectUrl?: string): FetchFailure {
  let destination: string | undefined;
  if (redirectUrl) {
    try {
      const resolved = new URL(redirectUrl, pageUrl);
      // Never suggest following a javascript:/data: meta refresh.
      if (resolved.protocol === "http:" || resolved.protocol === "https:") destination = resolved.href;
    } catch {
      // A malformed destination gets the generic redirect hint instead.
    }
  }
  const redirectHint = destination
    ? `The page only redirects to ${sanitizeDisplay(redactUrl(destination))}; fetch that URL directly.`
    : reason.includes("redirect")
      ? "The page only contains a redirect; fetch the destination URL directly or use another source."
      : undefined;
  const hint =
    redirectHint ??
    siteHint(pageUrl) ??
    "The site refuses automated readers (webfetch sends no cookies, does not run JavaScript, and cannot log in); do not retry mirrors, use a different source.";
  return new FetchFailure("blocked", `The page served a wall instead of readable content: ${reason}. ${hint}`, {
    finalUrl: pageUrl,
    blockReason: reason,
  });
}

function emptyFailure(pageUrl: string | undefined): FetchFailure {
  const where = pageUrl ? ` on ${redactUrl(pageUrl)}` : "";
  const hint = siteHint(pageUrl);
  const guidance =
    hint ??
    "The page may be JavaScript-rendered, a login or bot wall, or mostly navigation. Try another source.";
  return new FetchFailure("empty", `No readable text found${where}. ${guidance}`, { finalUrl: pageUrl });
}

// ---------------------------------------------------------------------------
// HTML helpers
// ---------------------------------------------------------------------------

function decodeEntities(value: string): string {
  return value.replace(/&(#(?:x[0-9a-f]+|[0-9]+)|amp|lt|gt|quot|apos|nbsp);/gi, (whole, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower === "amp") return "&";
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "quot") return '"';
    if (lower === "apos") return "'";
    if (lower === "nbsp") return " ";
    const numeric = lower.startsWith("#x") ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
    if (!Number.isFinite(numeric) || numeric < 0 || numeric > 0x10ffff) return whole;
    try {
      return String.fromCodePoint(numeric);
    } catch {
      return whole;
    }
  });
}

/** Title from raw HTML without building a DOM (used by format:"html"). */
export function titleFromHtml(html: string): string | undefined {
  const head = html.slice(0, 100_000);
  const match = /<title\b[^>]*>([\s\S]{0,1000}?)<\/title\s*>/i.exec(head);
  return match ? sanitizeTitle(decodeEntities(match[1]!)) : undefined;
}

/** Cheap tag-stripped text for word counts and bot markers. */
function textOfHtml(html: string): string {
  return html
    // Head content is metadata, not body text. Without this, a shell page's
    // <title> would make an otherwise empty page look non-empty.
    .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, " ")
    .replace(/<(script|style|svg|iframe|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&[a-z#0-9]+;/gi, (entity) => decodeEntities(entity));
}

function documentTitle(document: any): string | undefined {
  return sanitizeTitle(clean(document.querySelector("title")?.textContent));
}

function metaRefreshTarget(document: any): string | undefined {
  for (const node of document.querySelectorAll("meta")) {
    const equiv = String(node.getAttribute?.("http-equiv") ?? "").trim().toLowerCase();
    if (equiv !== "refresh") continue;
    const content = String(node.getAttribute?.("content") ?? "");
    const match = /url\s*=\s*["']?([^"';]+)/i.exec(content);
    if (match?.[1]) return match[1].trim();
  }
  return undefined;
}

/** The same check without building a DOM (used by raw HTML mode). */
function metaRefreshFromHtml(html: string): string | undefined {
  const head = html.slice(0, 100_000);
  for (const tag of head.match(/<meta\b[^>]*>/gi) ?? []) {
    if (!/http-equiv\s*=\s*["']?refresh/i.test(tag)) continue;
    const content = /content\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] ?? "";
    const match = /url\s*=\s*["']?([^"';]+)/i.exec(content);
    if (match?.[1]) return match[1].trim();
  }
  return undefined;
}

function metaContent(document: any, keys: readonly string[]): string | undefined {
  const wanted = new Set(keys.map((key) => key.toLowerCase()));
  for (const node of document.querySelectorAll("meta")) {
    const property = String(node.getAttribute?.("property") ?? node.getAttribute?.("name") ?? "")
      .trim()
      .toLowerCase();
    if (!wanted.has(property)) continue;
    const content = clean(node.getAttribute?.("content"));
    if (content) return content;
  }
  return undefined;
}

const GENERIC_TITLE = /^(?:home|untitled|index|page|welcome|loading|error|not found|document|blog)$/i;

function goodTitle(value: string | undefined, site: string | undefined): string | undefined {
  const title = sanitizeTitle(value);
  if (!title) return undefined;
  if (title.length < 2 || title.length > 160) return undefined;
  if (GENERIC_TITLE.test(title)) return undefined;
  if (site && title.toLowerCase() === site.toLowerCase()) return undefined;
  return title;
}

/**
 * Titles are chosen from several signals: Defuddle's title, og:title, the h1,
 * and the document title. Generic shells ("Home"), site wordmarks, and
 * overlong descriptions are rejected in favour of the next signal.
 */
function chooseTitle(
  document: any,
  defuddleTitle: string | undefined,
  site: string | undefined,
  pageTitle: string | undefined,
): string | undefined {
  const siteName = clean(metaContent(document, ["og:site_name"]));
  const avoid = site ?? siteName;
  const candidates = [
    defuddleTitle,
    metaContent(document, ["og:title"]),
    clean(document.querySelector("h1")?.textContent),
    pageTitle,
  ];
  for (const candidate of candidates) {
    const title = goodTitle(candidate, avoid);
    if (title) return title;
  }
  // No signal was good enough (generic shell, site wordmark, or a long
  // description); leave the title off rather than prepend junk.
  return undefined;
}

/** Resolve a selector against a parsed document, translating all failures to FetchFailure. */
function selectElement(document: any, selector: string, pageUrl?: string): any {
  const shownSelector = sanitizeDisplay(selector).slice(0, 120);
  let element: any;
  try {
    element = document.querySelector(selector);
  } catch {
    throw new FetchFailure("selector", `Invalid CSS selector: ${shownSelector}`);
  }
  if (!element) {
    const location = pageUrl ? ` on ${redactUrl(pageUrl)}` : "";
    throw new FetchFailure("selector", `Selector ${shownSelector} matched nothing${location}.`);
  }
  return element;
}

function cleanExtraction(text: string, format: FetchFormat): string {
  const normalized = normalizeCharacters(text);
  const withoutMarkup = stripMarkupLeaks(normalized);
  return stripBoilerplate(format === "markdown" ? tidy(withoutMarkup) : withoutMarkup);
}

function sanitizeMetadata(value: unknown): string | undefined {
  const text = clean(value);
  if (!text) return undefined;
  const sanitized = sanitizeDisplay(normalizeCharacters(text));
  return sanitized.length > 0 ? sanitized : undefined;
}

/** A short body made mostly of image/link lines is navigation, not an article. */
export function looksLikeNavigation(text: string): boolean {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 8) return false;
  const linky = lines.filter(
    (line) => /^(?:[-*+]\s+)?!?\[[^\]]*\]\([^)]*\)$/i.test(line) || /^https?:\/\/\S+$/i.test(line),
  ).length;
  return linky / lines.length >= 0.6 && countWords(text) < 300;
}

/** Did Defuddle find enough to call this an article? */
function meaningfulExtraction(text: string, html: string, selector: string | undefined): boolean {
  if (text.trim().length === 0) return false;
  if (selector) return true;
  if (looksLikeNavigation(text)) return false;
  if (html.length < 2_000) return true;
  if (countWords(text) >= 40) return true;
  return text.length >= 200 && text.length / html.length >= 0.005;
}

/** Is a fallback result still navigation/cookie text rather than an article? */
function fallbackIsThin(text: string, html: string, selector: string | undefined): boolean {
  if (text.trim().length === 0) return true;
  if (selector) return false;
  if (looksLikeNavigation(text)) return true;
  if (html.length < 2_000) return false;
  return countWords(text) < 40 && text.length < 500;
}

function cleanFallback(root: any): string {
  const clone = root.cloneNode?.(true) ?? root;
  clone.querySelectorAll?.(JUNK_SELECTOR).forEach((node: any) => node.remove?.());
  return htmlToText(clone.outerHTML ?? clone.innerHTML ?? "");
}

/**
 * Fallback ladder: main, then article, then [role=main], then the whole body.
 * The first candidate that looks like real content wins; otherwise the longest
 * candidate is returned so a genuinely small page still has text.
 */
function fallbackFromDocument(document: any, selector?: string): string {
  if (selector) return cleanFallback(selectElement(document, selector));

  const body: any = document.body;
  let best = "";
  // `html` is the last resort for malformed pages whose content linkedom left
  // outside <body> (for example a meta-refresh redirect shell).
  for (const candidate of ["main", "article", "[role=main]", "body", "html"]) {
    const root: any =
      candidate === "body"
        ? body
        : candidate === "html"
          ? document.documentElement
          : document.querySelector(candidate);
    if (!root) continue;
    const text = cleanFallback(root);
    if (!text) continue;
    if (countWords(text) >= 60 || text.length >= 500) return text;
    if (text.length > best.length) best = text;
  }
  return best;
}

export function fallbackText(html: string, selector?: string): string {
  const { document } = parseHTML(html);
  return fallbackFromDocument(document, selector);
}

/** Raw HTML and selective HTML extraction; no DOM is built without a selector. */
async function extractHtml(html: string, pageUrl: string, selector?: string): Promise<Extracted> {
  if (selector) {
    // With a selector, html mode is an inspection escape hatch: return the
    // matched markup even if it is a meta-refresh/bot wall or has no text.
    // Markdown/text extraction stays fail-closed for those shells.
    const { document } = parseHTML(html);
    const selected = selectElement(document, selector, pageUrl);
    const text = selected.outerHTML ?? "";
    const plain = textOfHtml(text);
    return {
      text,
      title: chooseTitle(document, undefined, undefined, documentTitle(document)),
      words: countWords(plain),
      extracted: true,
    };
  }

  if (html.trim().length === 0) throw emptyFailure(pageUrl);
  const redirectUrl = metaRefreshFromHtml(html);
  if (redirectUrl) throw blockedFailure("a JavaScript or meta-refresh redirect shell", pageUrl, redirectUrl);
  const plain = textOfHtml(html);
  // Raw HTML without a selector still rejects meta-refresh/bot walls and pages
  // with no readable text; markdown/text keep the same fail-closed checks.
  if (plain.trim().length === 0) throw emptyFailure(pageUrl);
  const blocked = detectBlock(plain);
  if (blocked) throw blockedFailure(blocked, pageUrl);
  return {
    text: html,
    title: titleFromHtml(html),
    words: countWords(plain),
    extracted: true,
  };
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

export async function extract(
  html: string,
  pageUrl: string,
  format: FetchFormat,
  selector?: string,
): Promise<Extracted> {
  if (format === "html") return extractHtml(html, pageUrl, selector);

  const { document } = parseHTML(html);
  const pageTitle = documentTitle(document);
  const redirectUrl = metaRefreshTarget(document);
  if (redirectUrl) throw blockedFailure("a JavaScript or meta-refresh redirect shell", pageUrl, redirectUrl);

  // Validate once up front, then hand the same document to Defuddle.
  if (selector) selectElement(document, selector, pageUrl);

  try {
    const result: any = await Defuddle(document, pageUrl, {
      markdown: format === "markdown",
      contentSelector: selector,
      useAsync: false,
      fetch: noNetworkFetch,
    });
    const raw = typeof result?.content === "string" ? result.content : "";
    const text = cleanExtraction(format === "markdown" ? raw : htmlToText(raw), format);
    const site = sanitizeMetadata(result?.site);
    const title = chooseTitle(document, clean(result?.title), site, pageTitle);

    if (text.trim().length > 0) {
      const blocked = detectBlock(text);
      if (blocked) throw blockedFailure(blocked, pageUrl, redirectUrl);
      if (meaningfulExtraction(text, html, selector)) {
        return {
          text,
          title,
          site,
          author: sanitizeMetadata(result?.author),
          published: asDate(sanitizeMetadata(result?.published)),
          words: countWords(text),
          extracted: true,
        };
      }
    }
  } catch (error) {
    if (error instanceof FetchFailure) throw error;
    // Any other Defuddle failure falls through to the stripped-down page text.
  }

  const text = cleanExtraction(fallbackFromDocument(document, selector), format);
  const title = chooseTitle(document, undefined, undefined, pageTitle);
  const blocked = detectBlock(text);
  if (blocked) throw blockedFailure(blocked, pageUrl, redirectUrl);
  if (fallbackIsThin(text, html, selector)) throw emptyFailure(pageUrl);

  return {
    text,
    title,
    words: countWords(text),
    extracted: false,
    note: "reader extraction found no article body; this is the page's stripped-down text",
  };
}
