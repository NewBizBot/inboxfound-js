export type ApiKeyScope = "find" | "verify";

export type JobOperation = "find" | "verify";

export type ExecutionState =
  | "queued"
  | "running"
  | "complete"
  | "incomplete"
  | "review";

export type TerminalExecutionState = "complete" | "incomplete" | "review";

export type BillingState = "reserved" | "charged" | "released";

export type VerifyStatus = "valid" | "invalid" | "catch_all" | "unknown";

export type VerifyReason =
  | "recipient_accepted"
  | "profile_linked"
  | "recipient_rejected"
  | "domain_cannot_receive"
  | "catch_all_domain"
  | "policy_block"
  | "temporary_failure"
  | "insufficient_evidence";

export type FindStatus = "found" | "not_found" | "unknown";

export type FindReason =
  | "qualified"
  | "all_rejected"
  | "ambiguous"
  | "unconfirmed"
  | "unavailable";

export type FindConfidence = "high" | "medium" | "low";

export type FindMailbox =
  | "valid"
  | "invalid"
  | "catch_all"
  | "unknown"
  | "unverified";

export interface VerifyResult {
  operation: "verify";
  email: string | null;
  status: VerifyStatus;
  reason: VerifyReason;
  provider: string | null;
  domain: string | null;
  catch_all: boolean | null;
  role: boolean;
  free: boolean;
  disposable: boolean;
  retryable: boolean;
  checked_at: string | null;
}

export interface FindResult {
  operation: "find";
  email: string | null;
  status: FindStatus;
  reason: FindReason;
  confidence: FindConfidence | null;
  mailbox: FindMailbox;
  provider: string | null;
  domain: string | null;
  role: boolean;
  free: boolean;
  disposable: boolean;
}

export interface VerifyJob {
  id: string;
  operation: "verify";
  execution_state: ExecutionState;
  billing: BillingState;
  charged_micros: number;
  rate_micros: number;
  result: VerifyResult | null;
}

export interface FindJob {
  id: string;
  operation: "find";
  execution_state: ExecutionState;
  billing: BillingState;
  charged_micros: number;
  rate_micros: number;
  result: FindResult | null;
}

export type Job = VerifyJob | FindJob;

export interface SkippedVerifyBilling {
  status: "skipped_local";
  charged_micros: 0;
}

export interface SkippedVerifyResponse {
  id: null;
  operation: "verify";
  execution_state: "complete";
  skipped_upstream: true;
  upstream_status: string;
  email: string;
  billing: SkippedVerifyBilling;
  charged_micros: 0;
  rate_micros: 0;
  result: null;
}

export type VerifyResponse = VerifyJob | SkippedVerifyResponse;

export interface AccountEstimates {
  finds: number;
  verifies: number;
}

export interface AccountRates {
  findMicros: number;
  verifyMicros: number;
  findChargingEnabled: boolean;
}

export interface AccountResponse {
  id: string;
  currency: string;
  availableMicros: number;
  purchasedMicros: number;
  reservedMicros: number;
  estimates: AccountEstimates;
  rates: AccountRates;
  scopes: ApiKeyScope[];
  autoTopUpEnabled: boolean;
  checkedAt: string;
}

export interface ApiErrorPayload {
  error: string;
  requestId?: string;
}

export interface InboxFoundClientOptions {
  /** Server-side API key (`ak_...`). Defaults to `process.env.INBOXFOUND_API_KEY`. */
  apiKey?: string;
  /** API base URL. Defaults to `"https://inboxfound.com"`. */
  baseUrl?: string;
  /** Per-request HTTP timeout in milliseconds. Defaults to `45000`. */
  timeoutMs?: number;
  /** Max retry attempts on HTTP 429, 5xx, or transient network errors. Defaults to `3`. */
  maxRetries?: number;
  /** Base delay in milliseconds for exponential backoff when `Retry-After` is absent. Defaults to `500`. */
  retryBaseDelayMs?: number;
  /** Custom Fetch API implementation (defaults to global `fetch`). */
  fetch?: typeof fetch;
  /** Custom User-Agent header value. */
  userAgent?: string;
}

export type WaitOption = boolean | number;

export interface SingleJobOptions {
  /**
   * Optional server-side wait window before returning.
   * Defaults to `true` (waits up to 25 seconds server-side).
   * Pass a number `0`–`25` for custom seconds, or `false` to return `202` immediately.
   */
  wait?: WaitOption;
  /**
   * Optional `?retry_pending=true` flag (requires `wait` to be truthy).
   * Causes server to return HTTP `408` with `Retry-After` if still pending after wait window.
   */
  retryPending?: boolean;
  /**
   * Optional `Idempotency-Key` header (16–100 chars, `[a-zA-Z0-9_-]`).
   */
  idempotencyKey?: string;
  /**
   * When `true` (default), automatically polls `GET /api/v1/jobs/:id?wait=true`
   * if the initial response is still `queued` or `running`, until terminal
   * (`complete`, `incomplete`, or `review`) or `maxPollMs` elapses.
   */
  poll?: boolean;
  /** Maximum total milliseconds to poll before throwing `TimeoutError`. Defaults to `180000`. */
  maxPollMs?: number;
  /** Delay between poll requests in milliseconds. Defaults to `1000`. */
  pollIntervalMs?: number;
  /** Optional `AbortSignal` to cancel the request or polling loop. */
  signal?: AbortSignal;
}

export interface GetJobOptions {
  wait?: WaitOption;
  retryPending?: boolean;
  signal?: AbortSignal;
}

export interface GetJobsBatchOptions {
  signal?: AbortSignal;
}

export type FindInput =
  | {
      name: string;
      domain: string;
    }
  | {
      first_name: string;
      last_name: string;
      domain: string;
    };

export type FindOptions = SingleJobOptions;

export type VerifyInput =
  | string
  | {
      email: string;
      upstreamStatus?: string | null;
      onlyCatchAllOrRisky?: boolean;
    };

export interface VerifyOptions extends SingleJobOptions {
  /**
   * Catch-All Second-Pass mode: when `true` and `upstreamStatus` is provided
   * (and NOT in the catch-all / risky / unknown set), skips the API call locally at `$0.00`.
   */
  onlyCatchAllOrRisky?: boolean;
  /** Optional upstream status (e.g. `"valid"`, `"catch_all"`, `"risky"`, `"unknown"`). */
  upstreamStatus?: string | null;
}

export type FindBatchJobInput =
  | {
      key?: string;
      name: string;
      domain: string;
    }
  | {
      key?: string;
      first_name: string;
      last_name: string;
      domain: string;
    };

export type VerifyBatchJobInput =
  | string
  | {
      key?: string;
      email: string;
      upstreamStatus?: string | null;
      onlyCatchAllOrRisky?: boolean;
    };

export interface BatchProgress {
  total: number;
  completed: number;
  pending: number;
  failed: number;
  skipped: number;
  elapsedMs: number;
}

export interface FindBatchOptions {
  /** Poll admitted jobs via `POST /api/v1/jobs/batch` until all reach a terminal state. Defaults to `false`. */
  poll?: boolean;
  /** Maximum milliseconds to poll when `poll: true`. Defaults to `300000`. */
  maxPollMs?: number;
  /** Delay between `getJobsBatch` poll ticks in milliseconds. Defaults to `2000`. */
  pollIntervalMs?: number;
  /** Optional prefix used when auto-generating deterministic idempotency keys. */
  keyPrefix?: string;
  /** Progress callback invoked during polling (and once on admission). */
  onProgress?: (progress: BatchProgress) => void;
  /** Optional `AbortSignal`. */
  signal?: AbortSignal;
}

export interface VerifyBatchOptions extends FindBatchOptions {
  /**
   * Catch-All Second-Pass batch filter: rows with an `upstreamStatus` outside
   * `catch_all|catchall|accept_all|acceptall|risky|unknown|unverifiable|inconclusive|tempfail`
   * are skipped locally at `$0.00` without being submitted to the API.
   */
  onlyCatchAllOrRisky?: boolean;
}

export interface FindBatchItemResult {
  key: string;
  name: string | null;
  domain: string | null;
  job: FindJob | null;
  error: string | null;
}

export interface FindBatchResponse {
  results: FindBatchItemResult[];
}

export interface VerifyBatchItemResult {
  key: string;
  email: string | null;
  job: VerifyJob | null;
  error: string | null;
  skipped_upstream?: true;
  upstream_status?: string;
  billing?: SkippedVerifyBilling;
}

export interface VerifyBatchResponse {
  results: VerifyBatchItemResult[];
  submitted: number;
  skipped: number;
}

export interface GetJobsBatchResponse {
  jobs: Job[];
}

export function isTerminalExecutionState(
  state: ExecutionState,
): state is TerminalExecutionState {
  return state === "complete" || state === "incomplete" || state === "review";
}

export function isSkippedVerifyResponse(
  response: VerifyResponse,
): response is SkippedVerifyResponse {
  return (
    "skipped_upstream" in response && response.skipped_upstream === true
  );
}
