import {
  createSkippedVerifyResponse,
  shouldSkipUpstreamStatus,
} from "./catchall.js";
import {
  AuthenticationError,
  InboxFoundError,
  RateLimitError,
  ServerError,
  TimeoutError,
  ValidationError,
  createHttpError,
} from "./errors.js";
import { buildDeterministicKey } from "./hash.js";
import {
  type AccountResponse,
  type BatchProgress,
  type FindBatchItemResult,
  type FindBatchJobInput,
  type FindBatchOptions,
  type FindBatchResponse,
  type FindInput,
  type FindJob,
  type FindOptions,
  type GetJobOptions,
  type GetJobsBatchOptions,
  type GetJobsBatchResponse,
  type InboxFoundClientOptions,
  type Job,
  type VerifyBatchItemResult,
  type VerifyBatchJobInput,
  type VerifyBatchOptions,
  type VerifyBatchResponse,
  type VerifyInput,
  type VerifyJob,
  type VerifyOptions,
  type VerifyResponse,
  type WaitOption,
  isTerminalExecutionState,
} from "./types.js";
import {
  DEFAULT_BASE_URL,
  DEFAULT_BATCH_MAX_POLL_MS,
  DEFAULT_BATCH_POLL_INTERVAL_MS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_SINGLE_MAX_POLL_MS,
  DEFAULT_SINGLE_POLL_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_USER_AGENT,
  MAX_BATCH_SUBMIT_BYTES,
  MAX_BATCH_SUBMIT_ITEMS,
  MAX_JOBS_BATCH_IDS,
} from "./version.js";

function readEnvApiKey(): string | undefined {
  const maybeProcess = (
    globalThis as { process?: { env?: Record<string, string | undefined> } }
  ).process;
  const value = maybeProcess?.env?.INBOXFOUND_API_KEY;
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error
          ? signal.reason
          : new InboxFoundError("Request aborted"),
      );
    }
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new InboxFoundError("Request aborted"),
      );
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new InboxFoundError("Request aborted"),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function appendWaitQuery(
  params: URLSearchParams,
  wait?: WaitOption,
  retryPending?: boolean,
): void {
  if (wait === true) {
    params.set("wait", "true");
  } else if (typeof wait === "number" && Number.isFinite(wait)) {
    const clamped = Math.max(0, Math.min(25, Math.floor(wait)));
    params.set("wait", String(clamped));
  }
  if (retryPending === true) {
    params.set("retry_pending", "true");
  }
}

function chunkByCountAndBytes<T>(
  items: T[],
  maxCount: number,
  maxBytes: number,
  toPayloadItem: (item: T) => unknown,
): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentBytes = 12; // {"jobs":[]}

  for (const item of items) {
    const serializedLen = JSON.stringify(toPayloadItem(item)).length + 1;
    if (
      current.length > 0 &&
      (current.length >= maxCount || currentBytes + serializedLen > maxBytes)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 12;
    }
    current.push(item);
    currentBytes += serializedLen;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

interface RequestOptions {
  method: "GET" | "POST";
  path: string;
  query?: URLSearchParams;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export class InboxFound {
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly userAgent: string;

  constructor(options: InboxFoundClientOptions = {}) {
    const rawKey = options.apiKey ?? readEnvApiKey();
    this.apiKey =
      typeof rawKey === "string" && rawKey.trim().length > 0
        ? rawKey.trim()
        : undefined;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.retryBaseDelayMs =
      options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;

    const resolvedFetch = options.fetch ?? globalThis.fetch;
    if (typeof resolvedFetch !== "function") {
      throw new InboxFoundError(
        "No Fetch API implementation found. Use Node 18+ or provide a custom `fetch` option.",
      );
    }
    this.fetchFn = resolvedFetch;
  }

  /**
   * Read live wallet balance, lookup estimates, rates, API key scopes, and Auto top-up status.
   * Free (`$0.00`) and safe as a pre-flight check.
   */
  async account(options: { signal?: AbortSignal } = {}): Promise<AccountResponse> {
    return this.request<AccountResponse>({
      method: "GET",
      path: "/api/v1/account",
      signal: options.signal,
    });
  }

  /**
   * Find a person's work email from `{ name, domain }` or `{ first_name, last_name, domain }`.
   *
   * Defaults to `wait: true` and `poll: true` — automatically polls `GET /api/v1/jobs/:id?wait=true`
   * if the initial response is still `queued` or `running` until a terminal state
   * (`complete`, `incomplete`, or `review`) or `maxPollMs` (default 180s).
   */
  async find(input: FindInput, options: FindOptions = {}): Promise<FindJob> {
    const payload = this.buildFindPayload(input);
    const wait = options.wait ?? true;
    const poll = options.poll ?? true;
    const query = new URLSearchParams();
    appendWaitQuery(query, wait, options.retryPending);

    const headers: Record<string, string> = {};
    if (options.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }

    let job: FindJob;
    try {
      job = await this.request<FindJob>({
        method: "POST",
        path: "/api/v1/find",
        query,
        body: payload,
        headers,
        signal: options.signal,
      });
    } catch (err) {
      if (
        poll &&
        err instanceof TimeoutError &&
        err.status === 408 &&
        err.job &&
        err.job.operation === "find"
      ) {
        job = err.job;
      } else {
        throw err;
      }
    }

    if (!poll || isTerminalExecutionState(job.execution_state)) {
      return job;
    }

    return this.pollSingleJob(job, {
      maxPollMs: options.maxPollMs ?? DEFAULT_SINGLE_MAX_POLL_MS,
      pollIntervalMs: options.pollIntervalMs ?? DEFAULT_SINGLE_POLL_INTERVAL_MS,
      signal: options.signal,
    });
  }

  /**
   * Verify a single email address (`string` or `{ email, upstreamStatus?, onlyCatchAllOrRisky? }`).
   *
   * **Catch-All Second-Pass mode:** When `onlyCatchAllOrRisky: true` and `upstreamStatus`
   * is provided and NOT in the catch-all/risky/unknown set, short-circuits locally without
   * calling the API and returns `{ skipped_upstream: true, billing: { status: "skipped_local", charged_micros: 0 } }`.
   */
  async verify(
    input: VerifyInput,
    options: VerifyOptions = {},
  ): Promise<VerifyResponse> {
    const email = typeof input === "string" ? input : input.email;
    const upstreamStatus =
      typeof input === "string"
        ? options.upstreamStatus
        : (input.upstreamStatus ?? options.upstreamStatus);
    const onlyCatchAllOrRisky =
      typeof input === "string"
        ? options.onlyCatchAllOrRisky
        : (input.onlyCatchAllOrRisky ?? options.onlyCatchAllOrRisky);

    if (typeof email !== "string" || email.trim().length === 0) {
      throw new ValidationError("Email address is required.", {
        code: "invalid_email",
      });
    }

    if (shouldSkipUpstreamStatus(upstreamStatus, onlyCatchAllOrRisky)) {
      return createSkippedVerifyResponse(email, upstreamStatus!);
    }

    const wait = options.wait ?? true;
    const poll = options.poll ?? true;
    const query = new URLSearchParams();
    appendWaitQuery(query, wait, options.retryPending);

    const headers: Record<string, string> = {};
    if (options.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }

    let job: VerifyJob;
    try {
      job = await this.request<VerifyJob>({
        method: "POST",
        path: "/api/v1/verify",
        query,
        body: { email: email.trim() },
        headers,
        signal: options.signal,
      });
    } catch (err) {
      if (
        poll &&
        err instanceof TimeoutError &&
        err.status === 408 &&
        err.job &&
        err.job.operation === "verify"
      ) {
        job = err.job;
      } else {
        throw err;
      }
    }

    if (!poll || isTerminalExecutionState(job.execution_state)) {
      return job;
    }

    return this.pollSingleJob(job, {
      maxPollMs: options.maxPollMs ?? DEFAULT_SINGLE_MAX_POLL_MS,
      pollIntervalMs: options.pollIntervalMs ?? DEFAULT_SINGLE_POLL_INTERVAL_MS,
      signal: options.signal,
    });
  }

  /**
   * Read (and optionally long-poll with `wait`) a single job by UUID.
   */
  async getJob(id: string, options: GetJobOptions = {}): Promise<Job> {
    if (typeof id !== "string" || id.trim().length === 0) {
      throw new ValidationError("Job ID is required.", {
        code: "invalid_job_id",
      });
    }
    const query = new URLSearchParams();
    appendWaitQuery(query, options.wait, options.retryPending);

    return this.request<Job>({
      method: "GET",
      path: `/api/v1/jobs/${encodeURIComponent(id.trim())}`,
      query,
      signal: options.signal,
    });
  }

  /**
   * Read up to any number of owned jobs in request order.
   * Automatically chunks into slices of 20 IDs per OpenAPI limit and merges results.
   */
  async getJobsBatch(
    ids: readonly string[],
    options: GetJobsBatchOptions = {},
  ): Promise<GetJobsBatchResponse> {
    if (ids.length === 0) {
      return { jobs: [] };
    }
    const merged: Job[] = [];
    for (let i = 0; i < ids.length; i += MAX_JOBS_BATCH_IDS) {
      const slice = ids.slice(i, i + MAX_JOBS_BATCH_IDS);
      const response = await this.request<GetJobsBatchResponse>({
        method: "POST",
        path: "/api/v1/jobs/batch",
        body: { ids: slice },
        signal: options.signal,
      });
      merged.push(...response.jobs);
    }
    return { jobs: merged };
  }

  /**
   * Submit any number of find jobs. Auto-generates deterministic idempotency keys
   * when omitted, auto-chunks >1,000 items (or >900 KB payloads) per OpenAPI limit,
   * and optionally polls to completion via `getJobsBatch` with `onProgress`.
   */
  async findBatch(
    jobs: readonly FindBatchJobInput[],
    options: FindBatchOptions = {},
  ): Promise<FindBatchResponse> {
    if (jobs.length === 0) {
      return { results: [] };
    }

    const normalized = jobs.map((item) => {
      const name =
        "name" in item
          ? item.name.trim()
          : `${item.first_name.trim()} ${item.last_name.trim()}`.trim();
      const domain = item.domain.trim();
      const canonical = `${name.toLowerCase().replace(/\s+/g, " ")}|${domain.toLowerCase()}`;
      const key =
        item.key ?? buildDeterministicKey("find", canonical, options.keyPrefix);
      return { key, name, domain };
    });

    const chunks = chunkByCountAndBytes(
      normalized,
      MAX_BATCH_SUBMIT_ITEMS,
      MAX_BATCH_SUBMIT_BYTES,
      (item) => ({ key: item.key, name: item.name, domain: item.domain }),
    );

    const results: FindBatchItemResult[] = [];
    for (const chunk of chunks) {
      const res = await this.request<FindBatchResponse>({
        method: "POST",
        path: "/api/v1/find/batch",
        body: {
          jobs: chunk.map(({ key, name, domain }) => ({ key, name, domain })),
        },
        signal: options.signal,
      });
      results.push(...res.results);
    }

    if (options.poll) {
      await this.pollBatchItems(results, 0, {
        maxPollMs: options.maxPollMs ?? DEFAULT_BATCH_MAX_POLL_MS,
        pollIntervalMs:
          options.pollIntervalMs ?? DEFAULT_BATCH_POLL_INTERVAL_MS,
        onProgress: options.onProgress,
        signal: options.signal,
      });
    } else if (options.onProgress) {
      options.onProgress(computeBatchProgress(results, 0, 0));
    }

    return { results };
  }

  /**
   * Submit any number of email verification jobs. Auto-generates deterministic
   * idempotency keys when omitted, auto-chunks >1,000 items per OpenAPI limit,
   * supports Catch-All Second-Pass local `$0` skipping (`onlyCatchAllOrRisky: true`),
   * and optionally polls to completion via `getJobsBatch` with `onProgress`.
   */
  async verifyBatch(
    jobs: readonly VerifyBatchJobInput[],
    options: VerifyBatchOptions = {},
  ): Promise<VerifyBatchResponse> {
    if (jobs.length === 0) {
      return { results: [], submitted: 0, skipped: 0 };
    }

    const results = new Array<VerifyBatchItemResult>(jobs.length);
    const toSubmit: Array<{
      originalIndex: number;
      key: string;
      email: string;
    }> = [];
    let skipped = 0;

    for (let i = 0; i < jobs.length; i++) {
      const item = jobs[i]!;
      const email = (typeof item === "string" ? item : item.email).trim();
      const key =
        typeof item === "string" || !item.key
          ? buildDeterministicKey(
              "verify",
              email.toLowerCase(),
              options.keyPrefix,
            )
          : item.key;
      const upstreamStatus =
        typeof item === "string" ? undefined : item.upstreamStatus;
      const onlyCatchAllOrRisky =
        typeof item === "string"
          ? options.onlyCatchAllOrRisky
          : (item.onlyCatchAllOrRisky ?? options.onlyCatchAllOrRisky);

      if (shouldSkipUpstreamStatus(upstreamStatus, onlyCatchAllOrRisky)) {
        skipped++;
        results[i] = {
          key,
          email,
          job: null,
          error: null,
          skipped_upstream: true,
          upstream_status: upstreamStatus!.trim(),
          billing: {
            status: "skipped_local",
            charged_micros: 0,
          },
        };
      } else {
        toSubmit.push({ originalIndex: i, key, email });
      }
    }

    if (toSubmit.length > 0) {
      const chunks = chunkByCountAndBytes(
        toSubmit,
        MAX_BATCH_SUBMIT_ITEMS,
        MAX_BATCH_SUBMIT_BYTES,
        (item) => ({ key: item.key, email: item.email }),
      );

      for (const chunk of chunks) {
        const res = await this.request<{ results: VerifyBatchItemResult[] }>({
          method: "POST",
          path: "/api/v1/verify/batch",
          body: {
            jobs: chunk.map(({ key, email }) => ({ key, email })),
          },
          signal: options.signal,
        });
        for (let j = 0; j < chunk.length; j++) {
          const entry = chunk[j]!;
          const apiResult = res.results[j];
          if (apiResult) {
            results[entry.originalIndex] = apiResult;
          } else {
            results[entry.originalIndex] = {
              key: entry.key,
              email: entry.email,
              job: null,
              error: "missing_batch_result",
            };
          }
        }
      }
    }

    if (options.poll && toSubmit.length > 0) {
      await this.pollBatchItems(results, skipped, {
        maxPollMs: options.maxPollMs ?? DEFAULT_BATCH_MAX_POLL_MS,
        pollIntervalMs:
          options.pollIntervalMs ?? DEFAULT_BATCH_POLL_INTERVAL_MS,
        onProgress: options.onProgress,
        signal: options.signal,
      });
    } else if (options.onProgress) {
      options.onProgress(computeBatchProgress(results, skipped, 0));
    }

    return {
      results,
      submitted: toSubmit.length,
      skipped,
    };
  }

  private buildFindPayload(
    input: FindInput,
  ): { name: string; domain: string } | { first_name: string; last_name: string; domain: string } {
    if (!input || typeof input.domain !== "string" || input.domain.trim().length === 0) {
      throw new ValidationError("Company domain is required.", {
        code: "invalid_domain",
      });
    }
    const domain = input.domain.trim();
    if ("name" in input) {
      if (typeof input.name !== "string" || input.name.trim().length === 0) {
        throw new ValidationError("Full name is required.", {
          code: "invalid_name",
        });
      }
      return { name: input.name.trim(), domain };
    }
    if (
      typeof input.first_name !== "string" ||
      input.first_name.trim().length === 0 ||
      typeof input.last_name !== "string" ||
      input.last_name.trim().length === 0
    ) {
      throw new ValidationError(
        "Either `name` or both `first_name` and `last_name` are required.",
        { code: "invalid_name" },
      );
    }
    return {
      first_name: input.first_name.trim(),
      last_name: input.last_name.trim(),
      domain,
    };
  }

  private async pollSingleJob<T extends Job>(
    initialJob: T,
    opts: { maxPollMs: number; pollIntervalMs: number; signal?: AbortSignal },
  ): Promise<T> {
    const startMs = Date.now();
    const deadline = startMs + opts.maxPollMs;
    let current: T = initialJob;

    while (!isTerminalExecutionState(current.execution_state)) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new TimeoutError(
          `Timed out after ${opts.maxPollMs}ms polling job ${current.id} (last state: ${current.execution_state})`,
          { code: "poll_timeout", job: current },
        );
      }

      if (opts.pollIntervalMs > 0) {
        await abortableSleep(
          Math.min(opts.pollIntervalMs, remainingMs),
          opts.signal,
        );
      }

      if (Date.now() >= deadline) {
        throw new TimeoutError(
          `Timed out after ${opts.maxPollMs}ms polling job ${current.id} (last state: ${current.execution_state})`,
          { code: "poll_timeout", job: current },
        );
      }

      current = (await this.getJob(current.id, {
        wait: true,
        signal: opts.signal,
      })) as T;
    }

    return current;
  }

  private async pollBatchItems<
    T extends { job: Job | null; error: string | null; skipped_upstream?: true },
  >(
    items: T[],
    skipped: number,
    opts: {
      maxPollMs: number;
      pollIntervalMs: number;
      onProgress?: (progress: BatchProgress) => void;
      signal?: AbortSignal;
    },
  ): Promise<void> {
    const startMs = Date.now();
    const deadline = startMs + opts.maxPollMs;

    opts.onProgress?.(computeBatchProgress(items, skipped, 0));

    while (true) {
      const pendingByJobId = new Map<string, number[]>();
      for (let i = 0; i < items.length; i++) {
        const job = items[i]?.job;
        if (job && !isTerminalExecutionState(job.execution_state)) {
          const list = pendingByJobId.get(job.id);
          if (list) {
            list.push(i);
          } else {
            pendingByJobId.set(job.id, [i]);
          }
        }
      }

      if (pendingByJobId.size === 0) {
        return;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new TimeoutError(
          `Timed out after ${opts.maxPollMs}ms polling batch (${pendingByJobId.size} jobs still pending)`,
          { code: "batch_poll_timeout" },
        );
      }

      if (opts.pollIntervalMs > 0) {
        await abortableSleep(
          Math.min(opts.pollIntervalMs, remainingMs),
          opts.signal,
        );
      }

      const pendingIds = Array.from(pendingByJobId.keys());
      const { jobs: updatedJobs } = await this.getJobsBatch(pendingIds, {
        signal: opts.signal,
      });

      for (let k = 0; k < pendingIds.length; k++) {
        const updated = updatedJobs[k];
        if (!updated) continue;
        const indices = pendingByJobId.get(pendingIds[k]!) ?? [];
        for (const idx of indices) {
          const item = items[idx];
          if (item) {
            item.job = updated;
          }
        }
      }

      opts.onProgress?.(
        computeBatchProgress(items, skipped, Date.now() - startMs),
      );
    }
  }

  private async request<T>(opts: RequestOptions): Promise<T> {
    if (!this.apiKey) {
      throw new AuthenticationError(
        "InboxFound API key is required. Pass `{ apiKey }` to `new InboxFound(...)` or set `INBOXFOUND_API_KEY`.",
        { status: 401, code: "valid_api_key_required" },
      );
    }

    const queryString = opts.query?.toString();
    const url = `${this.baseUrl}${opts.path}${queryString ? `?${queryString}` : ""}`;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
      "User-Agent": this.userAgent,
      ...opts.headers,
    };

    let serializedBody: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(opts.body);
    }

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (opts.signal?.aborted) {
        throw opts.signal.reason instanceof Error
          ? opts.signal.reason
          : new InboxFoundError("Request aborted");
      }

      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.timeoutMs);

      const onExternalAbort = () => {
        controller.abort(opts.signal?.reason);
      };
      opts.signal?.addEventListener("abort", onExternalAbort, { once: true });

      let response: Response;
      try {
        response = await this.fetchFn(url, {
          method: opts.method,
          headers,
          body: serializedBody,
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onExternalAbort);

        if (timedOut) {
          throw new TimeoutError(
            `Request to ${opts.method} ${opts.path} timed out after ${this.timeoutMs}ms`,
            { code: "request_timeout", cause: err },
          );
        }
        if (opts.signal?.aborted) {
          throw opts.signal.reason instanceof Error
            ? opts.signal.reason
            : new InboxFoundError("Request aborted", { cause: err });
        }

        if (attempt < this.maxRetries) {
          await abortableSleep(this.computeBackoffMs(attempt), opts.signal);
          continue;
        }
        throw new InboxFoundError(
          `Network error calling ${opts.method} ${opts.path}: ${err instanceof Error ? err.message : String(err)}`,
          { code: "network_error", cause: err },
        );
      }

      let rawText: string;
      try {
        rawText = await response.text();
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onExternalAbort);
      }

      let parsedBody: unknown = undefined;
      if (rawText.length > 0) {
        try {
          parsedBody = JSON.parse(rawText);
        } catch {
          parsedBody = rawText;
        }
      }

      if (response.ok) {
        return parsedBody as T;
      }

      const error = createHttpError(response.status, parsedBody, response.headers);
      const isRetryable =
        error instanceof RateLimitError || error instanceof ServerError;

      if (isRetryable && attempt < this.maxRetries) {
        const delayMs =
          error.retryAfterMs !== undefined
            ? error.retryAfterMs
            : this.computeBackoffMs(attempt);
        await abortableSleep(delayMs, opts.signal);
        continue;
      }

      throw error;
    }

    throw new InboxFoundError("Unexpected retry loop termination");
  }

  private computeBackoffMs(attempt: number): number {
    const exponential = this.retryBaseDelayMs * Math.pow(2, attempt);
    const jitter = 0.5 + Math.random() * 0.5;
    return Math.min(30_000, Math.round(exponential * jitter));
  }
}

function computeBatchProgress<
  T extends { job: Job | null; error: string | null; skipped_upstream?: true },
>(items: T[], skipped: number, elapsedMs: number): BatchProgress {
  let completed = 0;
  let pending = 0;
  let failed = 0;

  for (const item of items) {
    if (item.skipped_upstream) {
      continue;
    }
    if (item.error !== null || !item.job) {
      failed++;
    } else if (isTerminalExecutionState(item.job.execution_state)) {
      completed++;
    } else {
      pending++;
    }
  }

  return {
    total: items.length,
    completed,
    pending,
    failed,
    skipped,
    elapsedMs,
  };
}

/**
 * Convenience factory for creating a configured `InboxFound` client.
 */
export function createClient(options?: InboxFoundClientOptions): InboxFound {
  return new InboxFound(options);
}
