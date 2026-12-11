import type { ApiErrorPayload, Job } from "./types.js";

export interface InboxFoundErrorOptions {
  status?: number;
  code?: string;
  requestId?: string;
  retryAfterMs?: number;
  cause?: unknown;
  body?: unknown;
  job?: Job;
}

export class InboxFoundError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly body?: unknown;
  readonly job?: Job;

  constructor(message: string, options: InboxFoundErrorOptions = {}) {
    super(
      message,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = new.target.name;
    this.status = options.status;
    this.code = options.code;
    this.requestId = options.requestId;
    this.retryAfterMs = options.retryAfterMs;
    this.body = options.body;
    this.job = options.job;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class AuthenticationError extends InboxFoundError {}

export class InsufficientBalanceError extends InboxFoundError {}

export class ValidationError extends InboxFoundError {}

export class NotFoundError extends InboxFoundError {}

export class ConflictError extends InboxFoundError {}

export class RateLimitError extends InboxFoundError {
  override readonly retryAfterMs?: number;

  constructor(message: string, options: InboxFoundErrorOptions = {}) {
    super(message, options);
    this.retryAfterMs = options.retryAfterMs;
  }
}

export class TimeoutError extends InboxFoundError {}

export class ServerError extends InboxFoundError {}

/**
 * Parse an HTTP `Retry-After` header (integer/decimal seconds or HTTP-date)
 * into milliseconds. Returns `undefined` when absent or unparseable.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.round(seconds * 1_000);
    }
    return undefined;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return undefined;
}

function isErrorPayload(value: unknown): value is ApiErrorPayload {
  return (
    typeof value === "object" &&
    value !== null &&
    "error" in value &&
    typeof (value as { error: unknown }).error === "string"
  );
}

function isJobLike(value: unknown): value is Job {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    "operation" in value &&
    "execution_state" in value
  );
}

export function createHttpError(
  status: number,
  body: unknown,
  headers?: Headers,
): InboxFoundError {
  const payload = isErrorPayload(body) ? body : undefined;
  const code = payload?.error;
  const requestId = payload?.requestId;
  const retryAfterMs = parseRetryAfterMs(headers?.get("retry-after"));
  const job = isJobLike(body) ? body : undefined;

  const baseMsg = code
    ? `InboxFound API error (${status}): ${code}`
    : `InboxFound API request failed with HTTP ${status}`;
  const message = requestId ? `${baseMsg} [requestId=${requestId}]` : baseMsg;

  const opts: InboxFoundErrorOptions = {
    status,
    code,
    requestId,
    retryAfterMs,
    body,
    job,
  };

  if (status === 401 || status === 403) {
    return new AuthenticationError(message, opts);
  }
  if (status === 402) {
    return new InsufficientBalanceError(message, opts);
  }
  if (status === 400 || status === 413 || status === 422) {
    return new ValidationError(message, opts);
  }
  if (status === 404) {
    return new NotFoundError(message, opts);
  }
  if (status === 408) {
    return new TimeoutError(message, opts);
  }
  if (status === 409) {
    return new ConflictError(message, opts);
  }
  if (status === 429) {
    return new RateLimitError(message, opts);
  }
  if (status >= 500 && status <= 599) {
    return new ServerError(message, opts);
  }
  return new InboxFoundError(message, opts);
}
