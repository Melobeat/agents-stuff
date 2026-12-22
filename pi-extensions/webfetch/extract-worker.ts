/**
 * Worker entry for page extraction (markdown/text and html with a selector).
 * Defuddle and DOM parsing are synchronous and can take seconds on a large
 * page; running here lets the request timeout terminate it without blocking
 * the main thread.
 *
 * The worker is reused: module loading (Defuddle) is the slow part, so loading
 * it once keeps ordinary pages fast. The main thread terminates it on timeout.
 */
import { parentPort } from "node:worker_threads";
import { FetchFailure } from "./errors.ts";
import { extract } from "./extract.ts";
import type { FetchFormat } from "./lib.ts";

interface ExtractRequest {
  id: number;
  html: string;
  pageUrl: string;
  format: FetchFormat;
  selector?: string;
}

async function handle({ id, html, pageUrl, format, selector }: ExtractRequest): Promise<void> {
  try {
    const result = await extract(html, pageUrl, format, selector);
    parentPort?.postMessage({ id, ok: true, result });
  } catch (error) {
    if (error instanceof FetchFailure) {
      parentPort?.postMessage({
        id,
        ok: false,
        kind: error.kind,
        message: error.message,
        details: {
          status: error.status,
          requestedUrl: error.requestedUrl,
          finalUrl: error.finalUrl,
          retryAfter: error.retryAfter,
          code: error.code,
          blockReason: error.blockReason,
          incomplete: error.incomplete,
        },
      });
      return;
    }
    parentPort?.postMessage({
      id,
      ok: false,
      kind: "network",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

parentPort?.on("message", (request: ExtractRequest) => {
  void handle(request);
});
