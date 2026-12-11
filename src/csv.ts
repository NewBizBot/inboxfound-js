import { shouldSkipUpstreamStatus } from "./catchall.js";
import type { InboxFound } from "./client.js";
import { ValidationError } from "./errors.js";
import type { BatchProgress, VerifyBatchJobInput } from "./types.js";

export interface ParsedCsv {
  headers: string[];
  rows: Record<string, string>[];
}

export const RESCUE_OUTPUT_COLUMNS = [
  "inboxfound_status",
  "inboxfound_provider",
  "inboxfound_catch_all",
  "inboxfound_billing",
  "inboxfound_job_id",
] as const;

const EMAIL_COLUMN_CANDIDATES = [
  "email",
  "work_email",
  "email_address",
  "business_email",
  "corporate_email",
  "contact_email",
  "lead_email",
  "person_email",
  "e_mail",
  "mail",
];

const STATUS_COLUMN_CANDIDATES = [
  "status",
  "verification_status",
  "verify_status",
  "email_status",
  "result",
  "verification_result",
  "zb_status",
  "zerobounce_status",
  "mv_result",
  "millionverifier_result",
  "nb_result",
  "neverbounce_result",
  "bouncer_status",
  "emailable_state",
  "upstream_status",
  "smtp_status",
  "deliverability",
  "state",
];

function normalizeHeaderName(header: string): string {
  return header
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

/**
 * RFC-4180 CSV parser supporting UTF-8 BOM, CRLF/LF/CR endings, quoted fields,
 * escaped double quotes (`""`), and embedded newlines.
 */
export function parseCsvRows(input: string): string[][] {
  const text = input.startsWith("\uFEFF") ? input.slice(1) : input;
  if (text.length === 0) {
    return [];
  }

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      continue;
    }

    if (ch === ",") {
      row.push(field);
      field = "";
      fieldStarted = false;
      continue;
    }

    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") {
        i++;
      }
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      fieldStarted = false;
      continue;
    }

    field += ch;
    fieldStarted = true;
  }

  if (fieldStarted || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  // Drop trailing completely-empty line if present
  while (
    rows.length > 0 &&
    rows[rows.length - 1]!.length === 1 &&
    rows[rows.length - 1]![0] === ""
  ) {
    rows.pop();
  }

  return rows;
}

export function parseCsv(text: string): ParsedCsv {
  const rawRows = parseCsvRows(text);
  if (rawRows.length === 0) {
    return { headers: [], rows: [] };
  }

  const headers = rawRows[0]!.map((h) => h.trim());
  const rows: Record<string, string>[] = [];

  for (let r = 1; r < rawRows.length; r++) {
    const raw = rawRows[r]!;
    // Skip completely blank lines
    if (raw.every((cell) => cell.trim() === "")) {
      continue;
    }
    const record: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const header = headers[c]!;
      record[header] = raw[c] ?? "";
    }
    rows.push(record);
  }

  return { headers, rows };
}

export function escapeCsvCell(value: string): string {
  if (
    value.includes(",") ||
    value.includes('"') ||
    value.includes("\n") ||
    value.includes("\r")
  ) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function serializeCsv(
  headers: readonly string[],
  rows: readonly Record<string, string>[],
): string {
  const lines: string[] = [];
  lines.push(headers.map((h) => escapeCsvCell(h)).join(","));
  for (const row of rows) {
    lines.push(headers.map((h) => escapeCsvCell(row[h] ?? "")).join(","));
  }
  return lines.join("\n") + "\n";
}

export function detectEmailColumn(
  headers: readonly string[],
  explicit?: string,
): string {
  if (headers.length === 0) {
    throw new ValidationError("CSV file has no header row.", {
      code: "empty_csv",
    });
  }

  if (explicit) {
    const exact = headers.find((h) => h === explicit);
    if (exact) return exact;
    const ci = headers.find(
      (h) => normalizeHeaderName(h) === normalizeHeaderName(explicit),
    );
    if (ci) return ci;
    throw new ValidationError(
      `Email column "${explicit}" not found. Available columns: ${headers.join(", ")}`,
      { code: "missing_email_column" },
    );
  }

  const normalizedMap = new Map<string, string>();
  for (const h of headers) {
    const norm = normalizeHeaderName(h);
    if (!normalizedMap.has(norm)) {
      normalizedMap.set(norm, h);
    }
  }

  for (const candidate of EMAIL_COLUMN_CANDIDATES) {
    const found = normalizedMap.get(candidate);
    if (found) return found;
  }

  const fuzzy = headers.find((h) => normalizeHeaderName(h).includes("email"));
  if (fuzzy) return fuzzy;

  throw new ValidationError(
    `Could not auto-detect an email column. Pass --email-col. Available columns: ${headers.join(", ")}`,
    { code: "missing_email_column" },
  );
}

export function detectStatusColumn(
  headers: readonly string[],
  explicit?: string,
): string | null {
  if (explicit) {
    const exact = headers.find((h) => h === explicit);
    if (exact) return exact;
    const ci = headers.find(
      (h) => normalizeHeaderName(h) === normalizeHeaderName(explicit),
    );
    if (ci) return ci;
    throw new ValidationError(
      `Status column "${explicit}" not found. Available columns: ${headers.join(", ")}`,
      { code: "missing_status_column" },
    );
  }

  const normalizedMap = new Map<string, string>();
  for (const h of headers) {
    const norm = normalizeHeaderName(h);
    if (!normalizedMap.has(norm)) {
      normalizedMap.set(norm, h);
    }
  }

  for (const candidate of STATUS_COLUMN_CANDIDATES) {
    const found = normalizedMap.get(candidate);
    if (found) return found;
  }

  return null;
}

export interface RescueCsvOptions {
  emailCol?: string;
  statusCol?: string;
  /** Preview row counts without making any API calls. */
  dryRun?: boolean;
  /**
   * Default `true`: skip already-decided upstream rows (`valid`, `invalid`, etc.)
   * locally at `$0.00` and verify only `catch_all`/`accept_all`/`risky`/`unknown`
   * (or blank-status) rows. Set to `false` to verify all non-empty email rows.
   */
  onlyCatchAllOrRisky?: boolean;
  /** Poll batch jobs until settled. Defaults to `true`. */
  poll?: boolean;
  maxPollMs?: number;
  pollIntervalMs?: number;
  keyPrefix?: string;
  onProgress?: (progress: BatchProgress) => void;
  signal?: AbortSignal;
}

export interface RescueCsvStats {
  totalRows: number;
  eligibleRows: number;
  skippedUpstreamRows: number;
  emptyEmailRows: number;
  estimatedMaxCostUsd: number;
  rescuedValid: number;
  resolvedInvalid: number;
  unresolved: number;
  pending: number;
  errors: number;
  chargedMicros: number;
  chargedUsd: number;
}

export interface RescueCsvResult {
  dryRun: boolean;
  emailCol: string;
  statusCol: string | null;
  headers: string[];
  rows: Record<string, string>[];
  csv: string | null;
  stats: RescueCsvStats;
}

const VERIFY_RATE_MICROS = 2_000;

/**
 * Catch-All Second-Pass CSV rescue helper.
 * Parses `csvText`, auto-detects email and upstream status columns, skips
 * already-decided rows at `$0.00`, batch-verifies only catch-all/risky/unknown
 * rows via InboxFound, and returns the enriched CSV and summary metrics.
 */
export async function rescueCsv(
  csvText: string,
  client: Pick<InboxFound, "verifyBatch"> | null,
  options: RescueCsvOptions = {},
): Promise<RescueCsvResult> {
  const parsed = parseCsv(csvText);
  const emailCol = detectEmailColumn(parsed.headers, options.emailCol);
  const statusCol = detectStatusColumn(parsed.headers, options.statusCol);
  const onlyCatchAllOrRisky = options.onlyCatchAllOrRisky ?? true;
  const dryRun = options.dryRun ?? false;

  const outHeaders = [...parsed.headers];
  for (const col of RESCUE_OUTPUT_COLUMNS) {
    if (!outHeaders.includes(col)) {
      outHeaders.push(col);
    }
  }

  const enrichedRows: Record<string, string>[] = parsed.rows.map((row) => ({
    ...row,
  }));

  const eligibleIndices: number[] = [];
  const eligibleInputs: VerifyBatchJobInput[] = [];
  let skippedUpstreamRows = 0;
  let emptyEmailRows = 0;

  for (let i = 0; i < enrichedRows.length; i++) {
    const row = enrichedRows[i]!;
    const email = (row[emailCol] ?? "").trim();
    const upstreamStatus = statusCol ? (row[statusCol] ?? "").trim() : "";

    if (!email) {
      emptyEmailRows++;
      row.inboxfound_status = "";
      row.inboxfound_provider = "";
      row.inboxfound_catch_all = "";
      row.inboxfound_billing = "skipped_empty";
      row.inboxfound_job_id = "";
      continue;
    }

    if (shouldSkipUpstreamStatus(upstreamStatus, onlyCatchAllOrRisky)) {
      skippedUpstreamRows++;
      row.inboxfound_status = "skipped_upstream";
      row.inboxfound_provider = "";
      row.inboxfound_catch_all = "";
      row.inboxfound_billing = "skipped_local";
      row.inboxfound_job_id = "";
      continue;
    }

    eligibleIndices.push(i);
    eligibleInputs.push({ email });
  }

  const stats: RescueCsvStats = {
    totalRows: enrichedRows.length,
    eligibleRows: eligibleIndices.length,
    skippedUpstreamRows,
    emptyEmailRows,
    estimatedMaxCostUsd: Number(
      ((eligibleIndices.length * VERIFY_RATE_MICROS) / 1_000_000).toFixed(6),
    ),
    rescuedValid: 0,
    resolvedInvalid: 0,
    unresolved: 0,
    pending: 0,
    errors: 0,
    chargedMicros: 0,
    chargedUsd: 0,
  };

  if (dryRun) {
    return {
      dryRun: true,
      emailCol,
      statusCol,
      headers: outHeaders,
      rows: enrichedRows,
      csv: null,
      stats,
    };
  }

  if (eligibleInputs.length > 0) {
    if (!client) {
      throw new ValidationError(
        "An InboxFound client is required to verify rows (pass dryRun: true to preview without API calls).",
        { code: "client_required" },
      );
    }

    const batchRes = await client.verifyBatch(eligibleInputs, {
      poll: options.poll ?? true,
      maxPollMs: options.maxPollMs,
      pollIntervalMs: options.pollIntervalMs,
      keyPrefix: options.keyPrefix,
      onProgress: options.onProgress,
      signal: options.signal,
    });

    for (let j = 0; j < eligibleIndices.length; j++) {
      const rowIdx = eligibleIndices[j]!;
      const row = enrichedRows[rowIdx]!;
      const item = batchRes.results[j];

      if (!item || item.error || !item.job) {
        stats.errors++;
        row.inboxfound_status = item?.error ? `error:${item.error}` : "error";
        row.inboxfound_provider = "";
        row.inboxfound_catch_all = "";
        row.inboxfound_billing = "none";
        row.inboxfound_job_id = item?.job?.id ?? "";
        continue;
      }

      const job = item.job;
      stats.chargedMicros += job.charged_micros;

      row.inboxfound_job_id = job.id;
      row.inboxfound_billing = job.billing;

      if (!job.result) {
        stats.pending++;
        row.inboxfound_status = job.execution_state;
        row.inboxfound_provider = "";
        row.inboxfound_catch_all = "";
        continue;
      }

      row.inboxfound_status = job.result.status;
      row.inboxfound_provider = job.result.provider ?? "";
      row.inboxfound_catch_all =
        job.result.catch_all === null ? "" : String(job.result.catch_all);

      if (job.result.status === "valid") {
        stats.rescuedValid++;
      } else if (job.result.status === "invalid") {
        stats.resolvedInvalid++;
      } else {
        stats.unresolved++;
      }
    }

    stats.chargedUsd = Number((stats.chargedMicros / 1_000_000).toFixed(6));
  }

  return {
    dryRun: false,
    emailCol,
    statusCol,
    headers: outHeaders,
    rows: enrichedRows,
    csv: serializeCsv(outHeaders, enrichedRows),
    stats,
  };
}
