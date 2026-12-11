import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { runCli, type CliIo } from "../src/cli.js";
import { SDK_VERSION, parseCsv } from "../src/index.js";

const TEST_TOKEN = "ak_test_synthetic_token_000000";

function makeIo(overrides: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    env: {
      INBOXFOUND_API_KEY: TEST_TOKEN,
      INBOXFOUND_BASE_URL: "https://api.example.test",
    },
    ...overrides,
  };
  return { io, out, err };
}

describe("InboxFound CLI", () => {
  it("prints help and version cleanly with exit code 0", async () => {
    const h = makeIo();
    expect(await runCli(["--help"], h.io)).toBe(0);
    expect(h.out.join("\n")).toContain("rescue <input.csv>");
    expect(h.out.join("\n")).toContain("inboxfound rescue leads.csv --dry-run");
    expect(h.out.join("\n")).toContain("https://inboxfound.com/integrations/sdk");

    const v = makeIo();
    expect(await runCli(["--version"], v.io)).toBe(0);
    expect(v.out.join("\n")).toBe(SDK_VERSION);
  });

  it("executes account, find, verify (with local $0 skip), and job commands", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/api/v1/account")) {
        return new Response(
          JSON.stringify({
            id: "acct_example_01",
            currency: "USD",
            availableMicros: 2_500_000,
            purchasedMicros: 2_500_000,
            reservedMicros: 0,
            estimates: { finds: 312, verifies: 1250 },
            rates: {
              findMicros: 8000,
              verifyMicros: 2000,
              findChargingEnabled: true,
            },
            scopes: ["find", "verify"],
            autoTopUpEnabled: false,
            checkedAt: "2026-12-11T10:00:00.000Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.includes("/api/v1/find")) {
        expect(JSON.parse(String(init?.body))).toEqual({
          first_name: "Rachel",
          last_name: "Okafor",
          domain: "example.com",
        });
        return new Response(
          JSON.stringify({
            id: "job-find-1",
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
              provider: "google",
              domain: "example.com",
              role: false,
              free: false,
              disposable: false,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.includes("/api/v1/jobs/job-find-1")) {
        expect(u).toContain("wait=true");
        return new Response(
          JSON.stringify({
            id: "job-find-1",
            operation: "find",
            execution_state: "complete",
            billing: "charged",
            charged_micros: 8000,
            rate_micros: 8000,
            result: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    // account --json
    const acc = makeIo({ fetch: fetchMock });
    expect(await runCli(["account", "--json"], acc.io)).toBe(0);
    expect(JSON.parse(acc.out.join("\n")).id).toBe("acct_example_01");

    // find --first --last --domain --json
    const fnd = makeIo({ fetch: fetchMock });
    expect(
      await runCli(
        [
          "find",
          "--first",
          "Rachel",
          "--last",
          "Okafor",
          "--domain",
          "example.com",
          "--json",
        ],
        fnd.io,
      ),
    ).toBe(0);
    expect(JSON.parse(fnd.out.join("\n")).result.email).toBe(
      "rachel@example.com",
    );

    // verify with --only-catch-all & valid upstream status -> $0 local skip (no fetch!)
    const callsBeforeSkip = fetchMock.mock.calls.length;
    const ver = makeIo({ fetch: fetchMock });
    expect(
      await runCli(
        [
          "verify",
          "rachel@example.com",
          "--upstream-status",
          "valid",
          "--only-catch-all",
          "--json",
        ],
        ver.io,
      ),
    ).toBe(0);
    expect(fetchMock.mock.calls.length).toBe(callsBeforeSkip);
    expect(JSON.parse(ver.out.join("\n")).skipped_upstream).toBe(true);

    // job <id> --wait
    const jb = makeIo({ fetch: fetchMock });
    expect(await runCli(["job", "job-find-1", "--wait"], jb.io)).toBe(0);
    expect(jb.out.join("\n")).toContain("job-find-1");
  });

  it("executes rescue --dry-run and live rescue writing enriched CSV end-to-end", async () => {
    const dir = await mkdtemp(join(tmpdir(), "inboxfound-cli-test-"));
    try {
      const inputPath = join(dir, "leads.csv");
      const outputPath = join(dir, "rescued.csv");
      await writeFile(
        inputPath,
        [
          "name,email,status",
          "Rachel Okafor,rachel@example.com,catch_all",
          "Alex Chen,alex@example.com,valid",
        ].join("\n") + "\n",
        "utf8",
      );

      // Dry-run works even with empty env (no API key required!)
      const dry = makeIo({ env: {}, cwd: dir });
      expect(
        await runCli(["rescue", "leads.csv", "--dry-run", "--json"], dry.io),
      ).toBe(0);
      const dryJson = JSON.parse(dry.out.join("\n"));
      expect(dryJson.dryRun).toBe(true);
      expect(dryJson.stats.eligibleRows).toBe(1);
      expect(dryJson.stats.skippedUpstreamRows).toBe(1);

      // Live rescue with mocked verifyBatch response
      const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        expect(String(url)).toContain("/api/v1/verify/batch");
        const body = JSON.parse(String(init?.body)) as {
          jobs: Array<{ key: string; email: string }>;
        };
        expect(body.jobs).toHaveLength(1);
        expect(body.jobs[0]!.email).toBe("rachel@example.com");
        return new Response(
          JSON.stringify({
            results: [
              {
                key: body.jobs[0]!.key,
                email: "rachel@example.com",
                job: {
                  id: "job-rescue-1",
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
                    provider: "microsoft",
                    domain: "example.com",
                    catch_all: true,
                    role: false,
                    free: false,
                    disposable: false,
                    retryable: false,
                    checked_at: "2026-12-11T10:00:00.000Z",
                  },
                },
                error: null,
              },
            ],
          }),
          { status: 202, headers: { "Content-Type": "application/json" } },
        );
      });

      const live = makeIo({ fetch: fetchMock, cwd: dir });
      expect(
        await runCli(
          ["rescue", "leads.csv", "--output", "rescued.csv"],
          live.io,
        ),
      ).toBe(0);
      expect(live.out.join("\n")).toContain("Rescued valid:    1");

      const written = await readFile(outputPath, "utf8");
      const parsed = parseCsv(written);
      expect(parsed.rows).toHaveLength(2);
      expect(parsed.rows[0]!.inboxfound_status).toBe("valid");
      expect(parsed.rows[0]!.inboxfound_provider).toBe("microsoft");
      expect(parsed.rows[0]!.inboxfound_billing).toBe("charged");
      expect(parsed.rows[0]!.inboxfound_job_id).toBe("job-rescue-1");
      expect(parsed.rows[1]!.inboxfound_status).toBe("skipped_upstream");
      expect(parsed.rows[1]!.inboxfound_billing).toBe("skipped_local");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns exit code 2 on CLI usage errors and 1 on API errors", async () => {
    const badCmd = makeIo();
    expect(await runCli(["unknown-cmd"], badCmd.io)).toBe(2);
    expect(badCmd.err.join("\n")).toContain("Usage error");

    const apiFail = makeIo({
      fetch: vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              error: "valid_api_key_required",
              requestId: "req-401",
            }),
            { status: 401, headers: { "Content-Type": "application/json" } },
          ),
      ),
    });
    expect(await runCli(["account"], apiFail.io)).toBe(1);
    expect(apiFail.err.join("\n")).toContain("valid_api_key_required");
  });
});
