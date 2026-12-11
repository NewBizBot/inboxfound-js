import type { SkippedVerifyResponse } from "./types.js";

/**
 * Normalized upstream verifier statuses that warrant a Catch-All Second-Pass
 * lookup on InboxFound. Any other non-empty upstream status (such as `valid`,
 * `deliverable`, `invalid`, `undeliverable`, `bounce`, `disposable`) is already
 * decided and can be skipped locally at `$0.00`.
 */
export const CATCH_ALL_OR_RISKY_STATUSES = new Set<string>([
  "catch_all",
  "catchall",
  "accept_all",
  "acceptall",
  "risky",
  "unknown",
  "unverifiable",
  "inconclusive",
  "tempfail",
  "temp_fail",
]);

export function normalizeUpstreamStatus(status: string): string {
  return status
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

/**
 * Returns `true` when `status` represents an unresolved / catch-all / risky
 * upstream verification outcome that should be sent to InboxFound.
 */
export function isCatchAllOrRiskyStatus(status: string): boolean {
  const normalized = normalizeUpstreamStatus(status);
  if (normalized.length === 0) {
    return false;
  }
  return CATCH_ALL_OR_RISKY_STATUSES.has(normalized);
}

/**
 * Determines whether a verification call should short-circuit locally at `$0.00`.
 * Returns `true` only when `onlyCatchAllOrRisky` is enabled AND a non-empty
 * `upstreamStatus` was supplied AND that status is NOT catch-all/risky/unknown.
 */
export function shouldSkipUpstreamStatus(
  upstreamStatus: string | null | undefined,
  onlyCatchAllOrRisky?: boolean,
): boolean {
  if (!onlyCatchAllOrRisky) {
    return false;
  }
  if (typeof upstreamStatus !== "string") {
    return false;
  }
  const trimmed = upstreamStatus.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return !isCatchAllOrRiskyStatus(trimmed);
}

export function createSkippedVerifyResponse(
  email: string,
  upstreamStatus: string,
): SkippedVerifyResponse {
  return {
    id: null,
    operation: "verify",
    execution_state: "complete",
    skipped_upstream: true,
    upstream_status: upstreamStatus.trim(),
    email: email.trim(),
    billing: {
      status: "skipped_local",
      charged_micros: 0,
    },
    charged_micros: 0,
    rate_micros: 0,
    result: null,
  };
}
