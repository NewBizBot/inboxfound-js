import { describe, expect, it, vi } from "vitest";

import {
  InboxFound,
  RESCUE_OUTPUT_COLUMNS,
  ValidationError,
  detectEmailColumn,
  detectStatusColumn,
  escapeCsvCell,
  parseCsv,
  rescueCsv,
  serializeCsv,
  type VerifyJob,
} from "../src/index.js";

const TEST_TOKEN = "ak_test_synthetic_token_000000";

function makeSettledJob(
  id: string,
  email: string,
  status: "valid" | "invalid" | "catch_all" | "unknown",
  provider: string | null = "google",
): VerifyJob {
  const charged = status === "valid" || status === "invalid";
  return {
    id,
    operation: "verify",
    execution_state: "complete",
    billing: charged ? "charged" : "released",
    charged_micros: charged ? 2000 : 0,
    rate_micros: 2000,
    result: {
      operation: "verify",
      email,
      status,
      reason:
        status === "valid"
          ? "profile_linked"
          : status === "invalid"
            ? "recipient_rejected"
            : "catch_all_domain",
      provider,
      domain: "example.com",
      catch_all: true,
      role: false,
      free: false,
      disposable: false,
      retryable: false,
      checked_at: "2026-12-11T10:00:00.000Z",
    },
  };
}

describe("RFC-4180 CSV parser & serializer", () => {
  it("handles BOM, CRLF, quoted commas, doubled quotes, and embedded newlines", () => {
    const csv =
      '\uFEFFname,email,notes,status\r\n' +
      '"Okafor, Rachel",rachel@example.com,"Says ""hello""\r\nLine 2",catch_all\r\n' +
      'Alex Chen,alex@example.com,Plain note,valid\r\n';

    const parsed = parseCsv(csv);
    expect(parsed.headers).toEqual(["name", "email", "notes", "status"]);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toEqual({
      name: "Okafor, Rachel",
      email: "rachel@example.com",
      notes: 'Says "hello"\r\nLine 2',
      status: "catch_all",
    });
    expect(parsed.rows[1]).toEqual({
      name: "Alex Chen",
      email: "alex@example.com",
      notes: "Plain note",
      status: "valid",
    });

    const roundTrip = parseCsv(serializeCsv(parsed.headers, parsed.rows));
    expect(roundTrip).toEqual(parsed);
  });

  it("escapes CSV cells with commas, quotes, or newlines", () => {
    expect(escapeCsvCell("plain")).toBe("plain");
    expect(escapeCsvCell("a,b")).toBe('"a,b"');
    expect(escapeCsvCell('a"b')).toBe('"a""b"');
    expect(escapeCsvCell("a\nb")).toBe('"a\nb"');
  });

  it("auto-detects common email and upstream status columns", () => {
    expect(detectEmailColumn(["Name", "Work Email", "Company"])).toBe(
      "Work Email",
    );
    expect(detectEmailColumn(["Lead_Email", "zb_status"])).toBe("Lead_Email");
    expect(detectStatusColumn(["Email", "zb_status"])).toBe("zb_status");
    expect(detectStatusColumn(["Email", "mv_result"])).toBe("mv_result");
    expect(detectStatusColumn(["Email", "verification_status"])).toBe(
      "verification_status",
    );
    expect(detectStatusColumn(["Email", "Company"])).toBeNull();
    expect(() => detectEmailColumn(["Name", "Company"])).toThrow(ValidationError);
  });
});

describe("rescueCsv()", () => {
  const sampleCsv = [
    "Name,Work Email,zb_status",
    "Rachel Okafor,rachel@example.com,catch_all",
    "Alex Chen,alex@example.com,valid",
    "Sam Patel,sam@example.com,invalid",
    "Jordan Blake,jordan@example.com,risky",
    "Taylor Kim,taylor@example.com,unknown",
    "Missing Email,,catch_all",
  ].join("\n");

  it("supports dryRun without calling API and reports exact counts", async () => {
    const result = await rescueCsv(sampleCsv, null, { dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.csv).toBeNull();
    expect(result.emailCol).toBe("Work Email");
    expect(result.statusCol).toBe("zb_status");
    expect(result.stats).toEqual({
      totalRows: 6,
      eligibleRows: 3,
      skippedUpstreamRows: 2,
      emptyEmailRows: 1,
      estimatedMaxCostUsd: 0.006,
      rescuedValid: 0,
      resolvedInvalid: 0,
      unresolved: 0,
      pending: 0,
      errors: 0,
      chargedMicros: 0,
      chargedUsd: 0,
    });
  });

  it("batch-verifies only catch-all/risky/unknown rows and enriches all 5 columns", async () => {
    const submitted: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toContain("/api/v1/verify/batch");
      const body = JSON.parse(String(init?.body)) as {
        jobs: Array<{ key: string; email: string }>;
      };
      submitted.push(...body.jobs.map((j) => j.email));
      const outcomes: Record<string, "valid" | "invalid" | "catch_all"> = {
        "rachel@example.com": "valid",
        "jordan@example.com": "invalid",
        "taylor@example.com": "catch_all",
      };
      return new Response(
        JSON.stringify({
          results: body.jobs.map((j, idx) => ({
            key: j.key,
            email: j.email,
            job: makeSettledJob(
              `job-${idx + 1}`,
              j.email,
              outcomes[j.email] ?? "unknown",
              "google",
            ),
            error: null,
          })),
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      );
    });

    const client = new InboxFound({
      apiKey: TEST_TOKEN,
      baseUrl: "https://api.example.test",
      fetch: fetchMock,
    });

    const res = await rescueCsv(sampleCsv, client, { pollIntervalMs: 1 });
    expect(submitted).toEqual([
      "rachel@example.com",
      "jordan@example.com",
      "taylor@example.com",
    ]);
    expect(res.dryRun).toBe(false);
    expect(res.csv).not.toBeNull();
    expect(res.headers).toEqual([
      "Name",
      "Work Email",
      "zb_status",
      ...RESCUE_OUTPUT_COLUMNS,
    ]);
    expect(res.stats.rescuedValid).toBe(1);
    expect(res.stats.resolvedInvalid).toBe(1);
    expect(res.stats.unresolved).toBe(1);
    expect(res.stats.skippedUpstreamRows).toBe(2);
    expect(res.stats.emptyEmailRows).toBe(1);
    expect(res.stats.chargedMicros).toBe(4000);
    expect(res.stats.chargedUsd).toBe(0.004);

    const parsedOut = parseCsv(res.csv!);
    expect(parsedOut.rows[0]!.inboxfound_status).toBe("valid");
    expect(parsedOut.rows[0]!.inboxfound_provider).toBe("google");
    expect(parsedOut.rows[0]!.inboxfound_catch_all).toBe("true");
    expect(parsedOut.rows[0]!.inboxfound_billing).toBe("charged");
    expect(parsedOut.rows[0]!.inboxfound_job_id).toBe("job-1");

    // Skipped at $0.00
    expect(parsedOut.rows[1]!.inboxfound_status).toBe("skipped_upstream");
    expect(parsedOut.rows[1]!.inboxfound_billing).toBe("skipped_local");
    expect(parsedOut.rows[2]!.inboxfound_status).toBe("skipped_upstream");

    // Unresolved catch-all released at $0.00
    expect(parsedOut.rows[4]!.inboxfound_status).toBe("catch_all");
    expect(parsedOut.rows[4]!.inboxfound_billing).toBe("released");
  });
});
