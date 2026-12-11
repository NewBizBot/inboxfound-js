import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import process from "node:process";

import { InboxFound } from "./client.js";
import { rescueCsv } from "./csv.js";
import { InboxFoundError } from "./errors.js";
import {
  type InboxFoundClientOptions,
  type WaitOption,
  isSkippedVerifyResponse,
} from "./types.js";
import { DEFAULT_BASE_URL, SDK_VERSION } from "./version.js";

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  cwd?: string;
}

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

interface ParsedArgs {
  command: string | null;
  positionals: string[];
  flags: Map<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  "api-key",
  "base-url",
  "timeout-ms",
  "name",
  "first",
  "first-name",
  "last",
  "last-name",
  "domain",
  "email",
  "idempotency-key",
  "upstream-status",
  "output",
  "o",
  "email-col",
  "status-col",
  "max-poll-ms",
  "poll-interval-ms",
  "key-prefix",
]);

const OPTIONAL_VALUE_FLAGS = new Set(["wait"]);

function parseArgv(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }

    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        const name = token.slice(2, eqIdx);
        const value = token.slice(eqIdx + 1);
        flags.set(name, value);
        continue;
      }

      const name = token.slice(2);
      if (VALUE_FLAGS.has(name)) {
        const next = argv[i + 1];
        if (next === undefined) {
          throw new CliUsageError(`Missing value for --${name}`);
        }
        flags.set(name, next);
        i++;
        continue;
      }

      if (OPTIONAL_VALUE_FLAGS.has(name)) {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-") && /^\d+$/.test(next)) {
          flags.set(name, next);
          i++;
        } else {
          flags.set(name, true);
        }
        continue;
      }

      flags.set(name, true);
      continue;
    }

    if (token.startsWith("-") && token.length > 1) {
      const name = token.slice(1);
      if (VALUE_FLAGS.has(name)) {
        const next = argv[i + 1];
        if (next === undefined) {
          throw new CliUsageError(`Missing value for -${name}`);
        }
        flags.set(name, next);
        i++;
        continue;
      }
      flags.set(name, true);
      continue;
    }

    positionals.push(token);
  }

  const command = positionals.length > 0 ? positionals[0]! : null;
  return {
    command,
    positionals: positionals.slice(1),
    flags,
  };
}

function getStringFlag(
  flags: Map<string, string | boolean>,
  ...names: string[]
): string | undefined {
  for (const name of names) {
    const val = flags.get(name);
    if (typeof val === "string") {
      return val;
    }
  }
  return undefined;
}

function getBoolFlag(
  flags: Map<string, string | boolean>,
  ...names: string[]
): boolean {
  for (const name of names) {
    const val = flags.get(name);
    if (val === true || val === "true" || val === "1") {
      return true;
    }
  }
  return false;
}

function getNumberFlag(
  flags: Map<string, string | boolean>,
  name: string,
): number | undefined {
  const raw = getStringFlag(flags, name);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new CliUsageError(`Invalid numeric value for --${name}: ${raw}`);
  }
  return num;
}

function parseWaitFlag(
  flags: Map<string, string | boolean>,
  defaultWait: WaitOption | undefined,
): WaitOption | undefined {
  if (getBoolFlag(flags, "no-wait")) {
    return false;
  }
  const raw = flags.get("wait");
  if (raw === undefined) return defaultWait;
  if (raw === true || raw === "true") return true;
  if (raw === false || raw === "false") return false;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new CliUsageError(`Invalid value for --wait: ${String(raw)}`);
  }
  return num;
}

function formatMicrosUsd(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(4)}`;
}

function buildClient(
  flags: Map<string, string | boolean>,
  io: CliIo,
): InboxFound {
  const env = io.env ?? process.env;
  const apiKey = getStringFlag(flags, "api-key") ?? env.INBOXFOUND_API_KEY;
  const baseUrl =
    getStringFlag(flags, "base-url") ??
    env.INBOXFOUND_BASE_URL ??
    DEFAULT_BASE_URL;
  const timeoutMs = getNumberFlag(flags, "timeout-ms");

  const opts: InboxFoundClientOptions = {
    apiKey,
    baseUrl,
    timeoutMs,
    fetch: io.fetch,
  };
  return new InboxFound(opts);
}

function defaultRescueOutputPath(inputPath: string): string {
  const dir = dirname(inputPath);
  const ext = extname(inputPath) || ".csv";
  const base = basename(inputPath, ext);
  return join(dir, `${base}.rescued${ext}`);
}

export function getHelpText(): string {
  return `inboxfound v${SDK_VERSION} — Official InboxFound SDK & CLI

Usage:
  inboxfound <command> [options]

Commands:
  account                                Show wallet balance, live rates, estimates, and key scopes
  find --name <full> --domain <domain>   Find a person's work email (or use --first and --last)
  verify <email>                         Verify an email address (supports Catch-All Second-Pass)
  job <job_id>                           Inspect a lookup job by UUID
  rescue <input.csv>                     Catch-All Second-Pass CSV rescuer (skips valid/invalid at $0)

Common Options:
  --api-key <key>          API key (defaults to INBOXFOUND_API_KEY)
  --base-url <url>         API base URL (defaults to https://inboxfound.com)
  --json                   Output machine-readable JSON
  -h, --help               Show this help text
  -v, --version            Show CLI version

Find Options:
  --name <full_name>       Full name (e.g. "Rachel Okafor")
  --first <first_name>     First name (alternative to --name, paired with --last)
  --last <last_name>       Last name (alternative to --name, paired with --first)
  --domain <domain>        Company domain or website URL (e.g. example.com)
  --idempotency-key <key>  Optional Idempotency-Key header (16-100 chars)
  --no-wait                Disable server-side ?wait=true
  --no-poll                Return initial 202 response without polling

Verify Options:
  --upstream-status <s>    Upstream verifier status (e.g. catch_all, risky, valid, invalid)
  --only-catch-all         Skip locally at $0.00 unless upstream status is catch-all/risky/unknown
  --idempotency-key <key>  Optional Idempotency-Key header (16-100 chars)
  --no-wait                Disable server-side ?wait=true
  --no-poll                Return initial 202 response without polling

Job Options:
  --wait [seconds]         Wait up to 25 seconds server-side for settlement
  --retry-pending          Pass ?retry_pending=true (returns 408 if still pending)

Rescue Options:
  -o, --output <path>      Output CSV path (default: <input>.rescued.csv, or "-" for stdout)
  --email-col <col>        Override auto-detected email column name
  --status-col <col>       Override auto-detected upstream status column name
  --dry-run                Inspect CSV and print counts/estimate without calling the API
  --all                    Verify every non-empty email row (ignore upstream status filter)
  --no-poll                Submit batch without polling for settled results

Examples:
  inboxfound account
  inboxfound find --name "Rachel Okafor" --domain example.com
  inboxfound verify rachel@example.com --upstream-status catch_all --only-catch-all
  inboxfound rescue leads.csv --dry-run
  inboxfound rescue leads.csv --output rescued.csv

Docs:    https://inboxfound.com/integrations/sdk
Support: https://inboxfound.com/integrations/sdk`;
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
  },
): Promise<number> {
  let jsonOutput = false;
  try {
    const parsed = parseArgv(argv);
    jsonOutput = getBoolFlag(parsed.flags, "json");

    if (
      getBoolFlag(parsed.flags, "version", "v") &&
      (!parsed.command || parsed.command === "version")
    ) {
      io.stdout(SDK_VERSION);
      return 0;
    }

    if (
      !parsed.command ||
      parsed.command === "help" ||
      getBoolFlag(parsed.flags, "help", "h")
    ) {
      io.stdout(getHelpText());
      return 0;
    }

    if (parsed.command === "version") {
      io.stdout(SDK_VERSION);
      return 0;
    }

    if (parsed.command === "account") {
      const client = buildClient(parsed.flags, io);
      const account = await client.account();
      if (jsonOutput) {
        io.stdout(JSON.stringify(account, null, 2));
      } else {
        io.stdout(`Account:   ${account.id}`);
        io.stdout(
          `Available: ${formatMicrosUsd(account.availableMicros)} ${account.currency} (reserved: ${formatMicrosUsd(account.reservedMicros)})`,
        );
        io.stdout(
          `Rates:     find ${formatMicrosUsd(account.rates.findMicros)} | verify ${formatMicrosUsd(account.rates.verifyMicros)}`,
        );
        io.stdout(
          `Estimates: ~${account.estimates.finds} finds | ~${account.estimates.verifies} verifies`,
        );
        io.stdout(`Scopes:    ${account.scopes.join(", ") || "none"}`);
        io.stdout(
          `AutoTopUp: ${account.autoTopUpEnabled ? "enabled" : "disabled"}`,
        );
      }
      return 0;
    }

    if (parsed.command === "find") {
      const name = getStringFlag(parsed.flags, "name");
      const first = getStringFlag(parsed.flags, "first", "first-name");
      const last = getStringFlag(parsed.flags, "last", "last-name");
      const domain = getStringFlag(parsed.flags, "domain");

      if (!domain) {
        throw new CliUsageError(
          'Missing required --domain (e.g. inboxfound find --name "Rachel Okafor" --domain example.com)',
        );
      }
      if (!name && !(first && last)) {
        throw new CliUsageError(
          'Provide --name "<Full Name>" or both --first "<First>" and --last "<Last>"',
        );
      }

      const client = buildClient(parsed.flags, io);
      const input = name
        ? { name, domain }
        : { first_name: first!, last_name: last!, domain };

      const job = await client.find(input, {
        wait: parseWaitFlag(parsed.flags, true),
        retryPending: getBoolFlag(parsed.flags, "retry-pending"),
        idempotencyKey: getStringFlag(parsed.flags, "idempotency-key"),
        poll: !getBoolFlag(parsed.flags, "no-poll"),
        maxPollMs: getNumberFlag(parsed.flags, "max-poll-ms"),
        pollIntervalMs: getNumberFlag(parsed.flags, "poll-interval-ms"),
      });

      if (jsonOutput) {
        io.stdout(JSON.stringify(job, null, 2));
      } else {
        io.stdout(`Job:       ${job.id}`);
        io.stdout(`State:     ${job.execution_state}`);
        if (job.result) {
          io.stdout(`Status:    ${job.result.status} (${job.result.reason})`);
          io.stdout(`Email:     ${job.result.email ?? "(none)"}`);
          if (job.result.confidence) {
            io.stdout(`Confidence:${" "}${job.result.confidence}`);
          }
          io.stdout(
            `Provider:  ${job.result.provider ?? "unknown"} | mailbox: ${job.result.mailbox}`,
          );
        }
        io.stdout(
          `Billing:   ${job.billing} (${formatMicrosUsd(job.charged_micros)})`,
        );
      }
      return 0;
    }

    if (parsed.command === "verify") {
      const email =
        parsed.positionals[0] ?? getStringFlag(parsed.flags, "email");
      if (!email) {
        throw new CliUsageError(
          "Missing email address (e.g. inboxfound verify rachel@example.com)",
        );
      }

      const upstreamStatus = getStringFlag(parsed.flags, "upstream-status");
      const onlyCatchAll = getBoolFlag(
        parsed.flags,
        "only-catch-all",
        "only-catch-all-or-risky",
      );

      const client = buildClient(parsed.flags, io);
      const res = await client.verify(
        {
          email,
          upstreamStatus,
          onlyCatchAllOrRisky: onlyCatchAll,
        },
        {
          wait: parseWaitFlag(parsed.flags, true),
          retryPending: getBoolFlag(parsed.flags, "retry-pending"),
          idempotencyKey: getStringFlag(parsed.flags, "idempotency-key"),
          poll: !getBoolFlag(parsed.flags, "no-poll"),
          maxPollMs: getNumberFlag(parsed.flags, "max-poll-ms"),
          pollIntervalMs: getNumberFlag(parsed.flags, "poll-interval-ms"),
        },
      );

      if (jsonOutput) {
        io.stdout(JSON.stringify(res, null, 2));
      } else if (isSkippedVerifyResponse(res)) {
        io.stdout(`Email:     ${res.email}`);
        io.stdout(`Status:    skipped_upstream (${res.upstream_status})`);
        io.stdout(`Billing:   ${res.billing.status} ($0.0000)`);
      } else {
        io.stdout(`Job:       ${res.id}`);
        io.stdout(`State:     ${res.execution_state}`);
        if (res.result) {
          io.stdout(`Email:     ${res.result.email ?? email}`);
          io.stdout(`Status:    ${res.result.status} (${res.result.reason})`);
          io.stdout(
            `Provider:  ${res.result.provider ?? "unknown"} | catch_all: ${String(res.result.catch_all)}`,
          );
        }
        io.stdout(
          `Billing:   ${res.billing} (${formatMicrosUsd(res.charged_micros)})`,
        );
      }
      return 0;
    }

    if (parsed.command === "job") {
      const jobId = parsed.positionals[0];
      if (!jobId) {
        throw new CliUsageError(
          "Missing job ID (e.g. inboxfound job <job_id> [--wait])",
        );
      }
      const client = buildClient(parsed.flags, io);
      const job = await client.getJob(jobId, {
        wait: parseWaitFlag(parsed.flags, undefined),
        retryPending: getBoolFlag(parsed.flags, "retry-pending"),
      });

      if (jsonOutput) {
        io.stdout(JSON.stringify(job, null, 2));
      } else {
        io.stdout(`Job:       ${job.id}`);
        io.stdout(`Operation: ${job.operation}`);
        io.stdout(`State:     ${job.execution_state}`);
        if (job.result) {
          io.stdout(`Status:    ${job.result.status} (${job.result.reason})`);
          io.stdout(`Email:     ${job.result.email ?? "(none)"}`);
        }
        io.stdout(
          `Billing:   ${job.billing} (${formatMicrosUsd(job.charged_micros)})`,
        );
      }
      return 0;
    }

    if (parsed.command === "rescue") {
      const inputArg = parsed.positionals[0];
      if (!inputArg) {
        throw new CliUsageError(
          "Missing input CSV file (e.g. inboxfound rescue leads.csv --output rescued.csv)",
        );
      }

      const cwd = io.cwd ?? process.cwd();
      const inputPath = resolve(cwd, inputArg);
      const dryRun = getBoolFlag(parsed.flags, "dry-run");
      const outputFlag = getStringFlag(parsed.flags, "output", "o");
      const writeToStdout = outputFlag === "-";
      const outputPath = dryRun
        ? null
        : writeToStdout
          ? "-"
          : resolve(cwd, outputFlag ?? defaultRescueOutputPath(inputPath));

      const csvText = await readFile(inputPath, "utf8");
      const client = dryRun ? null : buildClient(parsed.flags, io);

      const result = await rescueCsv(csvText, client, {
        emailCol: getStringFlag(parsed.flags, "email-col"),
        statusCol: getStringFlag(parsed.flags, "status-col"),
        dryRun,
        onlyCatchAllOrRisky: !getBoolFlag(parsed.flags, "all"),
        poll: !getBoolFlag(parsed.flags, "no-poll"),
        maxPollMs: getNumberFlag(parsed.flags, "max-poll-ms"),
        pollIntervalMs: getNumberFlag(parsed.flags, "poll-interval-ms"),
        keyPrefix: getStringFlag(parsed.flags, "key-prefix"),
      });

      if (!dryRun && result.csv !== null) {
        if (writeToStdout) {
          io.stdout(result.csv.trimEnd());
          return 0;
        }
        await writeFile(outputPath!, result.csv, "utf8");
      }

      if (jsonOutput) {
        io.stdout(
          JSON.stringify(
            {
              dryRun: result.dryRun,
              input: inputPath,
              output: outputPath,
              emailCol: result.emailCol,
              statusCol: result.statusCol,
              stats: result.stats,
            },
            null,
            2,
          ),
        );
      } else if (dryRun) {
        io.stdout(`InboxFound Catch-All Second-Pass Rescue (DRY RUN)`);
        io.stdout(`Input:            ${inputPath}`);
        io.stdout(`Email column:     ${result.emailCol}`);
        io.stdout(`Status column:    ${result.statusCol ?? "(none — verifying all rows)"}`);
        io.stdout(`Total rows:       ${result.stats.totalRows}`);
        io.stdout(`To verify:        ${result.stats.eligibleRows}`);
        io.stdout(`Skipped ($0.00):  ${result.stats.skippedUpstreamRows}`);
        if (result.stats.emptyEmailRows > 0) {
          io.stdout(`Empty emails:     ${result.stats.emptyEmailRows}`);
        }
        io.stdout(
          `Est. max spend:   $${result.stats.estimatedMaxCostUsd.toFixed(4)} (at $0.002/definite verify; unresolved = $0.00)`,
        );
      } else {
        io.stdout(`InboxFound Catch-All Second-Pass Rescue Complete`);
        io.stdout(`Input:            ${inputPath}`);
        io.stdout(`Output:           ${outputPath}`);
        io.stdout(`Email column:     ${result.emailCol}`);
        io.stdout(`Status column:    ${result.statusCol ?? "(none)"}`);
        io.stdout(`Total rows:       ${result.stats.totalRows}`);
        io.stdout(`Verified:         ${result.stats.eligibleRows}`);
        io.stdout(`Skipped ($0.00):  ${result.stats.skippedUpstreamRows}`);
        io.stdout(`Rescued valid:    ${result.stats.rescuedValid}`);
        io.stdout(`Resolved invalid: ${result.stats.resolvedInvalid}`);
        io.stdout(`Unresolved ($0):  ${result.stats.unresolved}`);
        if (result.stats.errors > 0) {
          io.stdout(`Errors:           ${result.stats.errors}`);
        }
        io.stdout(
          `Charged:          ${formatMicrosUsd(result.stats.chargedMicros)}`,
        );
      }
      return 0;
    }

    throw new CliUsageError(
      `Unknown command "${parsed.command}". Run "inboxfound --help" for usage.`,
    );
  } catch (err) {
    if (err instanceof CliUsageError) {
      if (jsonOutput) {
        io.stderr(JSON.stringify({ error: "cli_usage_error", message: err.message }));
      } else {
        io.stderr(`Usage error: ${err.message}`);
      }
      return 2;
    }

    if (err instanceof InboxFoundError) {
      if (jsonOutput) {
        io.stderr(
          JSON.stringify(
            {
              error: err.code ?? err.name,
              message: err.message,
              status: err.status,
              requestId: err.requestId,
            },
            null,
            2,
          ),
        );
      } else {
        io.stderr(`Error: ${err.message}`);
      }
      return 1;
    }

    const message = err instanceof Error ? err.message : String(err);
    if (jsonOutput) {
      io.stderr(JSON.stringify({ error: "unexpected_error", message }));
    } else {
      io.stderr(`Error: ${message}`);
    }
    return 1;
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  return runCli(argv);
}
