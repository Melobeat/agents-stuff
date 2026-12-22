import { redactUrl } from "./lib.ts";

/** Structured context carried by a fetch failure. */
export interface FetchFailureDetails {
  /** HTTP status, when the failure was an HTTP response. */
  status?: number;
  /** The URL the caller asked for, before redirects. */
  requestedUrl?: string;
  /** The URL that produced the response, after redirects. */
  finalUrl?: string;
  /** Human-readable Retry-After value for 429/503 responses. */
  retryAfter?: string;
  /** Transport error code, such as ERR_HTTP2_STREAM_ERROR. */
  code?: string;
  /** The marker that identified a bot wall or login shell. */
  blockReason?: string;
  /** True when only part of the response body arrived. */
  incomplete?: boolean;
}

/** A fetch failure with a stable machine-readable kind. */
export class FetchFailure extends Error {
  kind: string;
  status?: number;
  requestedUrl?: string;
  finalUrl?: string;
  retryAfter?: string;
  code?: string;
  blockReason?: string;
  incomplete?: boolean;

  constructor(kind: string, message: string, details: FetchFailureDetails = {}) {
    super(message);
    this.name = "FetchFailure";
    this.kind = kind;
    this.status = details.status;
    this.requestedUrl = details.requestedUrl !== undefined ? redactUrl(details.requestedUrl) : undefined;
    this.finalUrl = details.finalUrl !== undefined ? redactUrl(details.finalUrl) : undefined;
    this.retryAfter = details.retryAfter;
    this.code = details.code;
    this.blockReason = details.blockReason;
    this.incomplete = details.incomplete;
  }
}
