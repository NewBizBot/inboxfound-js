import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import {
  AuthenticationError,
  ConflictError,
  IDEMPOTENCY_KEY_PATTERN,
  InboxFound,
  InsufficientBalanceError,
  NotFoundError,
  RateLimitError,
  ServerError,
  TimeoutError,
  ValidationError,
  buildDeterministicKey,
  createClient,
  isCatchAllOrRiskyStatus,
  isSkippedVerifyResponse,
  parseRetryAfterMs,
  sha256Hex,
  type AccountResponse,
  type BatchProgress,
  type FindJob,
  type VerifyJob,
} from "../src/index.js";

const TEST_TOKEN = "ak_test_synthetic_token_000000";
const TEST_BASE_URL = "https://api.example.test";

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
  });
}

function makeVerifyJob(overrides: Partial<VerifyJob> = {}): VerifyJob {
  return {
    id: "3f6b1c2e-8d47-4a0b-9e21-6c5d4b3a2f10",
    operation: "verify",
    execution_state: "complete",
    billing: "charged",
    charged_micros: 2000,
    rate_micros: 2000,
    result: {
      operation: "verify",
      email: "rachel@example.com",
      status: "valid",
      reason: "profile_linked",
      provider: "google",
      domain: "example.com",
      catch_all: true,
      role: false,
      free: false,
      disposable: false,
      retryable: false,
      checked_at: "2026-12-11T10:00:00.000Z",
    },
    ...overrides,
  };
}

function makeFindJob(overrides: Partial<FindJob> = {}): FindJob {
  return {
    id: "b7d2e9a4-1c3f-4e8a-a5b6-2d9f0c1e7a34",
    operation: "find",
    execution_state: "complete",
    billing: "charged",
    charged_micros: 8000,
    rate_micros: 8000,
    result: {
      operation: "find",
      email: "rachel@example.com",
      status: "found",
      reason: "qualified",
      confidence: "high",
      mailbox: "valid",
      provider: "microsoft",
      domain: "example.com",
      role: false,
      free: false,
      disposable: false,
    },
    ...overrides,
  };
}

describe("SHA-256 & deterministic keys", () => {
  it("matches Node crypto SHA-256 across test vectors", () => {
    const vectors = [
      "",
      "abc",
      "rachel@example.com",
      "The quick brown fox jumps over the lazy dog".repeat(5),
      "Rachel Okafor|example.com|utf8-\u00e9-\u2603",
    ];
    for (const input of vectors) {
      const expected = createHash("sha256").update(input, "utf8").digest("hex");
      expect(sha256Hex(input)).toBe(expected);
    }
  });

  it("produces OpenAPI-compliant deterministic idempotency keys", () => {
    const k1 = buildDeterministicKey("verify", "rachel@example.com");
    const k2 = buildDeterministicKey("verify", "rachel@example.com");
    const k3 = buildDeterministicKey("verify", "alex@example.com");
    const kPrefixed = buildDeterministicKey(
      "find",
      "rachel okafor|example.com",
      "run-2026",
    );

    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(IDEMPOTENCY_KEY_PATTERN.test(k1)).toBe(true);
    expect(IDEMPOTENCY_KEY_PATTERN.test(kPrefixed)).toBe(true);
    expect(kPrefixed.startsWith("run-2026_find_")).toBe(true);
  });
});

describe("InboxFound client — core endpoints", () => {
  it("account() calls GET /api/v1/account with Bearer auth", async () => {
    const mockAccount: AccountResponse = {
      id: "acct_example_01",
      currency: "USD",
      availableMicros: 5_000_000,
      purchasedMicros: 5_000_000,
      reservedMicros: 0,
      estimates: { finds: 625, verifies: 2500 },
      rates: {
        findMicros: 8000,
        verifyMicros: 2000,
        findChargingEnabled: true,
      },
      scopes: ["find", "verify"],
      autoTopUpEnabled: false,
      checkedAt: "2026-12-11T10:00:00.000Z",
    };

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(`${TEST_BASE_URL}/api/v1/account`);
      expect(init?.method).toBe("GET");
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe(`Bearer ${TEST_TOKEN}`);
      expect(headers["User-Agent"]).toMatch(/^inboxfound-js\//);
      return jsonResponse(mockAccount);
    });

    const client = createClient({
      apiKey: TEST_TOKEN,
      baseUrl: `${TEST_BASE_URL}/`,
      fetch: fetchMock,
    });

    const res = await client.account();
    expect(res).toEqual(mockAccount);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("find() supports { name, domain } and defaults to ?wait=true", async () => {
    const settled = makeFindJob();
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(`${TEST_BASE_URL}/api/v1/find?wait=true`);
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({
        name: "Rachel Okafor",
        domain: "example.com",
      });
      const headers = init?.headers as Record<string, string>;
      expect(headers["Idempotency-Key"]).toBe(
        "4f1d9c2a-7b30-4a11-9f5e-2c8d6a0b3e77",
      );
      return jsonResponse(settled, 200);
    });

    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      fetch: fetchMock,
    });

    const res = await client.find(
      { name: "Rachel Okafor", domain: "example.com" },
      { idempotencyKey: "4f1d9c2a-7b30-4a11-9f5e-2c8d6a0b3e77" },
    );

    expect(res).toEqual(settled);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("find() supports { first_name, last_name, domain } without sending extra fields", async () => {
    const settled = makeFindJob();
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(
        `${TEST_BASE_URL}/api/v1/find?wait=15&retry_pending=true`,
      );
      expect(JSON.parse(String(init?.body))).toEqual({
        first_name: "Rachel",
        last_name: "Okafor",
        domain: "example.com",
      });
      return jsonResponse(settled, 200);
    });

    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      fetch: fetchMock,
    });

    const res = await client.find(
      { first_name: "Rachel", last_name: "Okafor", domain: "example.com" },
      { wait: 15, retryPending: true },
    );
    expect(res.result?.status).toBe("found");
  });

  it("automatically polls GET /api/v1/jobs/:id?wait=true on 202 queued/running until complete", async () => {
    const calls: string[] = [];
    const jobId = "b7d2e9a4-1c3f-4e8a-a5b6-2d9f0c1e7a34";
    const queued = makeFindJob({
      id: jobId,
      execution_state: "queued",
      billing: "reserved",
      charged_micros: 0,
      result: null,
    });
    const running = makeFindJob({
      id: jobId,
      execution_state: "running",
      billing: "reserved",
      charged_micros: 0,
      result: null,
    });
    const complete = makeFindJob({ id: jobId });

    let step = 0;
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      calls.push(String(url));
      step++;
      if (step === 1) return jsonResponse(queued, 202);
      if (step === 2) return jsonResponse(running, 200);
      return jsonResponse(complete, 200);
    });

    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      fetch: fetchMock,
    });

    const res = await client.find(
      { name: "Rachel Okafor", domain: "example.com" },
      { pollIntervalMs: 1 },
    );

    expect(res.execution_state).toBe("complete");
    expect(res.result?.email).toBe("rachel@example.com");
    expect(calls).toEqual([
      `${TEST_BASE_URL}/api/v1/find?wait=true`,
      `${TEST_BASE_URL}/api/v1/jobs/${jobId}?wait=true`,
      `${TEST_BASE_URL}/api/v1/jobs/${jobId}?wait=true`,
    ]);
  });

  it("stops polling immediately on terminal incomplete and review states", async () => {
    const jobId = "3f6b1c2e-8d47-4a0b-9e21-6c5d4b3a2f10";
    let step = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      step++;
      if (step === 1) {
        return jsonResponse(
          makeVerifyJob({
            id: jobId,
            execution_state: "queued",
            billing: "reserved",
            charged_micros: 0,
            result: null,
          }),
          202,
        );
      }
      return jsonResponse(
        makeVerifyJob({
          id: jobId,
          execution_state: "review",
          billing: "reserved",
          charged_micros: 0,
          result: null,
        }),
        200,
      );
    });

    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      fetch: fetchMock,
    });

    const res = await client.verify("rachel@example.com", { pollIntervalMs: 1 });
    expect(isSkippedVerifyResponse(res)).toBe(false);
    if (!isSkippedVerifyResponse(res)) {
      expect(res.execution_state).toBe("review");
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("returns initial 202 queued job without polling when poll: false", async () => {
    const queued = makeVerifyJob({
      execution_state: "queued",
      billing: "reserved",
      charged_micros: 0,
      result: null,
    });
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      expect(String(url)).toBe(`${TEST_BASE_URL}/api/v1/verify`);
      return jsonResponse(queued, 202);
    });

    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      fetch: fetchMock,
    });

    const res = await client.verify("rachel@example.com", {
      wait: false,
      poll: false,
    });
    expect(res).toEqual(queued);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("getJob() sends GET /api/v1/jobs/:id with optional wait & retry_pending", async () => {
    const job = makeVerifyJob();
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(init?.method).toBe("GET");
      expect(String(url)).toBe(
        `${TEST_BASE_URL}/api/v1/jobs/${job.id}?wait=true&retry_pending=true`,
      );
      return jsonResponse(job);
    });

    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      fetch: fetchMock,
    });

    const res = await client.getJob(job.id, { wait: true, retryPending: true });
    expect(res).toEqual(job);
  });

  it("getJobsBatch() auto-chunks >20 IDs into slices of 20 and merges in exact order", async () => {
    const ids = Array.from(
      { length: 45 },
      (_, idx) =>
        `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
    );
    const chunkSizes: number[] = [];

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(`${TEST_BASE_URL}/api/v1/jobs/batch`);
      const body = JSON.parse(String(init?.body)) as { ids: string[] };
      chunkSizes.push(body.ids.length);
      return jsonResponse({
        jobs: body.ids.map((id) => makeVerifyJob({ id })),
      });
    });

    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      fetch: fetchMock,
    });

    const res = await client.getJobsBatch(ids);
    expect(chunkSizes).toEqual([20, 20, 5]);
    expect(res.jobs.map((j) => j.id)).toEqual(ids);
  });

  it("findBatch() auto-chunks >1,000 items, normalizes first/last names, and polls with onProgress", async () => {
    const inputs = Array.from({ length: 1_005 }, (_, i) =>
      i % 2 === 0
        ? { name: `Rachel Okafor ${i}`, domain: "example.com" }
        : { first_name: "Rachel", last_name: `Okafor${i}`, domain: "example.com" },
    );

    const submitChunkSizes: number[] = [];
    let batchPollCount = 0;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/api/v1/find/batch")) {
        const body = JSON.parse(String(init?.body)) as {
          jobs: Array<{ key: string; name: string; domain: string }>;
        };
        submitChunkSizes.push(body.jobs.length);
        // Verify strict OpenAPI fields and valid deterministic keys
        for (const item of body.jobs) {
          expect(Object.keys(item).sort()).toEqual(["domain", "key", "name"]);
          expect(IDEMPOTENCY_KEY_PATTERN.test(item.key)).toBe(true);
        }
        return jsonResponse(
          {
            results: body.jobs.map((item, idx) => ({
              key: item.key,
              name: item.name,
              domain: item.domain,
              job: makeFindJob({
                id: `job-${submitChunkSizes.length}-${idx}`,
                execution_state: idx === 0 && submitChunkSizes.length === 1 ? "queued" : "complete",
                billing: idx === 0 && submitChunkSizes.length === 1 ? "reserved" : "charged",
                charged_micros: idx === 0 && submitChunkSizes.length === 1 ? 0 : 8000,
                result: idx === 0 && submitChunkSizes.length === 1 ? null : makeFindJob().result,
              }),
              error: null,
            })),
          },
          202,
        );
      }

      if (urlStr.endsWith("/api/v1/jobs/batch")) {
        batchPollCount++;
        const body = JSON.parse(String(init?.body)) as { ids: string[] };
        return jsonResponse({
          jobs: body.ids.map((id) => makeFindJob({ id })),
        });
      }

      throw new Error(`Unexpected URL: ${urlStr}`);
    });

    const progressUpdates: BatchProgress[] = [];
    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      fetch: fetchMock,
    });

    const res = await client.findBatch(inputs, {
      poll: true,
      pollIntervalMs: 1,
      onProgress: (p) => progressUpdates.push(p),
    });

    expect(submitChunkSizes).toEqual([1000, 5]);
    expect(batchPollCount).toBe(1);
    expect(res.results).toHaveLength(1_005);
    expect(res.results[0]!.job?.execution_state).toBe("complete");
    expect(progressUpdates.length).toBeGreaterThanOrEqual(2);
    expect(progressUpdates[progressUpdates.length - 1]!.pending).toBe(0);
    expect(progressUpdates[progressUpdates.length - 1]!.completed).toBe(1_005);
  });

  it("verifyBatch() auto-chunks >1,000 items", async () => {
    const inputs = Array.from(
      { length: 1_003 },
      (_, i) => `user${i}@example.com`,
    );
    const submitChunkSizes: number[] = [];

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(`${TEST_BASE_URL}/api/v1/verify/batch`);
      const body = JSON.parse(String(init?.body)) as {
        jobs: Array<{ key: string; email: string }>;
      };
      submitChunkSizes.push(body.jobs.length);
      return jsonResponse(
        {
          results: body.jobs.map((item, idx) => ({
            key: item.key,
            email: item.email,
            job: makeVerifyJob({
              id: `vjob-${submitChunkSizes.length}-${idx}`,
            }),
            error: null,
          })),
        },
        202,
      );
    });

    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      fetch: fetchMock,
    });

    const res = await client.verifyBatch(inputs);
    expect(submitChunkSizes).toEqual([1000, 3]);
    expect(res.submitted).toBe(1_003);
    expect(res.skipped).toBe(0);
    expect(res.results).toHaveLength(1_003);
  });
});

describe("Catch-All Second-Pass local $0 short-circuit", () => {
  it("classifies catch-all / risky / unknown vs decided upstream statuses", () => {
    for (const s of [
      "catch_all",
      "catch-all",
      "Catch All",
      "catchall",
      "accept_all",
      "accept-all",
      "acceptall",
      "risky",
      "unknown",
      "unverifiable",
      "inconclusive",
      "tempfail",
    ]) {
      expect(isCatchAllOrRiskyStatus(s)).toBe(true);
    }

    for (const s of [
      "valid",
      "deliverable",
      "invalid",
      "undeliverable",
      "bounce",
      "disposable",
      "",
    ]) {
      expect(isCatchAllOrRiskyStatus(s)).toBe(false);
    }
  });

  it("verify() short-circuits locally at $0 without calling fetch for valid/invalid upstreamStatus", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new Error("Should not call API for locally skipped upstreamStatus");
    });

    // Even without an API key, local skip succeeds at $0.00!
    const client = new InboxFound({
      baseUrl: TEST_BASE_URL,
      fetch: fetchMock,
    });

    for (const status of ["valid", "deliverable", "invalid", "undeliverable"]) {
      const res = await client.verify({
        email: "rachel@example.com",
        upstreamStatus: status,
        onlyCatchAllOrRisky: true,
      });

      expect(isSkippedVerifyResponse(res)).toBe(true);
      if (isSkippedVerifyResponse(res)) {
        expect(res.skipped_upstream).toBe(true);
        expect(res.upstream_status).toBe(status);
        expect(res.billing).toEqual({
          status: "skipped_local",
          charged_micros: 0,
        });
        expect(res.charged_micros).toBe(0);
      }
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("verify() calls API when onlyCatchAllOrRisky is true and upstreamStatus is catch_all (stripping extra fields)", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        email: "rachel@example.com",
      });
      return jsonResponse(makeVerifyJob());
    });

    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      fetch: fetchMock,
    });

    const res = await client.verify({
      email: "rachel@example.com",
      upstreamStatus: "catch_all",
      onlyCatchAllOrRisky: true,
    });

    expect(isSkippedVerifyResponse(res)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("verifyBatch() skips decided rows at $0 and submits only catch-all/risky rows preserving order", async () => {
    const submittedEmails: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(`${TEST_BASE_URL}/api/v1/verify/batch`);
      const body = JSON.parse(String(init?.body)) as {
        jobs: Array<{ key: string; email: string }>;
      };
      submittedEmails.push(...body.jobs.map((j) => j.email));
      return jsonResponse(
        {
          results: body.jobs.map((j, i) => ({
            key: j.key,
            email: j.email,
            job: makeVerifyJob({
              id: `v-${i}`,
              result: { ...makeVerifyJob().result!, email: j.email },
            }),
            error: null,
          })),
        },
        202,
      );
    });

    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      fetch: fetchMock,
    });

    const res = await client.verifyBatch(
      [
        { email: "rachel@example.com", upstreamStatus: "valid" },
        { email: "alex@example.com", upstreamStatus: "catch_all" },
        { email: "sam@example.com", upstreamStatus: "invalid" },
        { email: "jordan@example.com", upstreamStatus: "risky" },
      ],
      { onlyCatchAllOrRisky: true },
    );

    expect(submittedEmails).toEqual(["alex@example.com", "jordan@example.com"]);
    expect(res.submitted).toBe(2);
    expect(res.skipped).toBe(2);
    expect(res.results).toHaveLength(4);
    expect(res.results[0]!.skipped_upstream).toBe(true);
    expect(res.results[0]!.billing).toEqual({
      status: "skipped_local",
      charged_micros: 0,
    });
    expect(res.results[1]!.email).toBe("alex@example.com");
    expect(res.results[1]!.job?.result?.status).toBe("valid");
    expect(res.results[2]!.skipped_upstream).toBe(true);
    expect(res.results[3]!.email).toBe("jordan@example.com");
  });

  it("verifyBatch() makes zero API calls when every row is skipped locally", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new Error("Should not call fetch");
    });

    const client = new InboxFound({
      baseUrl: TEST_BASE_URL,
      fetch: fetchMock,
    });

    const res = await client.verifyBatch(
      [
        { email: "rachel@example.com", upstreamStatus: "deliverable" },
        { email: "sam@example.com", upstreamStatus: "undeliverable" },
      ],
      { onlyCatchAllOrRisky: true },
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.submitted).toBe(0);
    expect(res.skipped).toBe(2);
  });
});

describe("Error hierarchy & automatic retry behavior", () => {
  it("parses Retry-After integer seconds and HTTP-date headers", () => {
    expect(parseRetryAfterMs("15")).toBe(15_000);
    expect(parseRetryAfterMs("0")).toBe(0);
    expect(parseRetryAfterMs(null)).toBeUndefined();
    const future = new Date(1_800_000_010_000).toUTCString();
    expect(parseRetryAfterMs(future, 1_800_000_000_000)).toBe(10_000);
  });

  it("retries HTTP 429 honoring Retry-After header and succeeds", async () => {
    let attempts = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      attempts++;
      if (attempts < 3) {
        return jsonResponse(
          { error: "rate_limit_exceeded", requestId: "req-429" },
          429,
          { "Retry-After": "0.01" },
        );
      }
      return jsonResponse(makeVerifyJob());
    });

    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      maxRetries: 3,
      fetch: fetchMock,
    });

    const res = await client.verify("rachel@example.com");
    expect(attempts).toBe(3);
    expect(isSkippedVerifyResponse(res)).toBe(false);
  });

  it("throws RateLimitError with retryAfterMs when 429 retries are exhausted", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse(
        { error: "rate_limit_exceeded", requestId: "req-429-final" },
        429,
        { "Retry-After": "12" },
      ),
    );

    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      maxRetries: 0,
      fetch: fetchMock,
    });

    try {
      await client.account();
      expect.unreachable("Expected RateLimitError");
    } catch (err) {
      expect(err).toBeInstanceOf(RateLimitError);
      const rl = err as RateLimitError;
      expect(rl.status).toBe(429);
      expect(rl.code).toBe("rate_limit_exceeded");
      expect(rl.requestId).toBe("req-429-final");
      expect(rl.retryAfterMs).toBe(12_000);
    }
  });

  it("retries HTTP 503 ServerError with backoff and succeeds", async () => {
    let attempts = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      attempts++;
      if (attempts === 1) {
        return jsonResponse(
          { error: "engine_temporarily_unavailable", requestId: "req-503" },
          503,
        );
      }
      return jsonResponse(makeVerifyJob());
    });

    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      maxRetries: 2,
      retryBaseDelayMs: 5,
      fetch: fetchMock,
    });

    await client.verify("rachel@example.com");
    expect(attempts).toBe(2);
  });

  it("maps 401/403, 402, 400/422, 404, 409, and 5xx to typed error classes without retrying 4xx", async () => {
    const cases: Array<{
      status: number;
      code: string;
      ctor: new (...args: never[]) => Error;
    }> = [
      { status: 401, code: "valid_api_key_required", ctor: AuthenticationError },
      { status: 403, code: "key_scope_denied", ctor: AuthenticationError },
      { status: 402, code: "insufficient_funds", ctor: InsufficientBalanceError },
      { status: 400, code: "invalid_email", ctor: ValidationError },
      { status: 422, code: "unprocessable_entity", ctor: ValidationError },
      { status: 404, code: "job_not_found", ctor: NotFoundError },
      { status: 409, code: "idempotency_conflict", ctor: ConflictError },
      { status: 500, code: "internal_error", ctor: ServerError },
    ];

    for (const c of cases) {
      const fetchMock = vi.fn<typeof fetch>(async () =>
        jsonResponse({ error: c.code, requestId: `req-${c.status}` }, c.status),
      );
      const client = new InboxFound({
        apiKey: TEST_TOKEN,
        baseUrl: TEST_BASE_URL,
        maxRetries: c.status >= 500 ? 0 : 3,
        fetch: fetchMock,
      });

      await expect(client.account()).rejects.toBeInstanceOf(c.ctor);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("throws AuthenticationError without calling fetch when apiKey is missing", async () => {
    const prev = process.env.INBOXFOUND_API_KEY;
    delete process.env.INBOXFOUND_API_KEY;
    try {
      const fetchMock = vi.fn<typeof fetch>();
      const client = new InboxFound({
        baseUrl: TEST_BASE_URL,
        fetch: fetchMock,
      });
      await expect(client.account()).rejects.toBeInstanceOf(AuthenticationError);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      if (prev !== undefined) {
        process.env.INBOXFOUND_API_KEY = prev;
      }
    }
  });

  it("throws TimeoutError when polling exceeds maxPollMs and attaches last job", async () => {
    const queued = makeVerifyJob({
      execution_state: "queued",
      billing: "reserved",
      charged_micros: 0,
      result: null,
    });
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(queued, 202));

    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      fetch: fetchMock,
    });

    try {
      await client.verify("rachel@example.com", {
        maxPollMs: 15,
        pollIntervalMs: 10,
      });
      expect.unreachable("Expected TimeoutError");
    } catch (err) {
      expect(err).toBeInstanceOf(TimeoutError);
      expect((err as TimeoutError).job?.id).toBe(queued.id);
    }
  });

  it("handles HTTP 408 retry_pending by continuing poll when poll: true and throwing TimeoutError when poll: false", async () => {
    const queued = makeVerifyJob({
      execution_state: "running",
      billing: "reserved",
      charged_micros: 0,
      result: null,
    });
    const complete = makeVerifyJob();

    let calls = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      calls++;
      if (calls === 1) {
        return jsonResponse(queued, 408, { "Retry-After": "15" });
      }
      return jsonResponse(complete, 200);
    });

    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      fetch: fetchMock,
    });

    const settled = await client.verify("rachel@example.com", {
      retryPending: true,
      poll: true,
      pollIntervalMs: 1,
    });
    expect(settled).toEqual(complete);
    expect(calls).toBe(2);

    const fetch408 = vi.fn<typeof fetch>(async () =>
      jsonResponse(queued, 408, { "Retry-After": "15" }),
    );
    const clientNoPoll = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      fetch: fetch408,
    });

    try {
      await clientNoPoll.verify("rachel@example.com", {
        retryPending: true,
        poll: false,
      });
      expect.unreachable("Expected TimeoutError on 408 with poll: false");
    } catch (err) {
      expect(err).toBeInstanceOf(TimeoutError);
      expect((err as TimeoutError).status).toBe(408);
      expect((err as TimeoutError).retryAfterMs).toBe(15_000);
      expect((err as TimeoutError).job?.id).toBe(queued.id);
    }
  });

  it("throws TimeoutError when a single HTTP request exceeds timeoutMs", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });

    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      timeoutMs: 25,
      fetch: fetchMock,
    });

    await expect(client.account()).rejects.toBeInstanceOf(TimeoutError);
  });

  it("verifyBatch() polls queued jobs via chunked getJobsBatch and reports progress including skipped count", async () => {
    const jobIds = Array.from(
      { length: 22 },
      (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    );
    const inputs = [
      { email: "decided@example.com", upstreamStatus: "valid" },
      ...jobIds.map((_, i) => ({
        email: `catchall${i}@example.com`,
        upstreamStatus: "catch_all",
      })),
    ];

    const pollChunkSizes: number[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/api/v1/verify/batch")) {
        const body = JSON.parse(String(init?.body)) as {
          jobs: Array<{ key: string; email: string }>;
        };
        return jsonResponse(
          {
            results: body.jobs.map((item, i) => ({
              key: item.key,
              email: item.email,
              job: makeVerifyJob({
                id: jobIds[i]!,
                execution_state: "queued",
                billing: "reserved",
                charged_micros: 0,
                result: null,
              }),
              error: null,
            })),
          },
          202,
        );
      }
      if (u.endsWith("/api/v1/jobs/batch")) {
        const body = JSON.parse(String(init?.body)) as { ids: string[] };
        pollChunkSizes.push(body.ids.length);
        return jsonResponse({
          jobs: body.ids.map((id) => makeVerifyJob({ id })),
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    const snapshots: BatchProgress[] = [];
    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: TEST_BASE_URL,
      fetch: fetchMock,
    });

    const res = await client.verifyBatch(inputs, {
      onlyCatchAllOrRisky: true,
      poll: true,
      pollIntervalMs: 1,
      onProgress: (p) => snapshots.push(p),
    });

    expect(res.skipped).toBe(1);
    expect(res.submitted).toBe(22);
    expect(pollChunkSizes).toEqual([20, 2]);
    expect(snapshots[0]).toMatchObject({
      total: 23,
      skipped: 1,
      pending: 22,
      completed: 0,
    });
    expect(snapshots[snapshots.length - 1]).toMatchObject({
      total: 23,
      skipped: 1,
      pending: 0,
      completed: 22,
    });
  });
});
