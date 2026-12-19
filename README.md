# inboxfound

Official, zero-runtime-dependency TypeScript / Node.js SDK and CLI for [InboxFound](https://inboxfound.com) — B2B email finding, SMTP verification, and **Catch-All Second-Pass** resolution.

- **Zero runtime dependencies** — uses native `fetch` and works seamlessly in Node 18+, Bun, Deno, Cloudflare Workers, and Edge runtimes.
- **Dual ESM & CJS** with full TypeScript declarations matching the InboxFound REST v1 OpenAPI contract.
- **Automatic polling & chunking** — `?wait=true` + automatic 202 polling on single lookups, automatic chunking for `getJobsBatch` (>20 IDs) and `findBatch` / `verifyBatch` (>1,000 items).
- **Catch-All Second-Pass built in** — skip already-decided `valid`/`invalid` rows locally at `$0.00` and verify only `catch_all` / `accept_all` / `risky` / `unknown` rows via SDK or the `inboxfound rescue` CLI.
- **Resilient HTTP client** — typed error hierarchy + jittered exponential retries on HTTP `429` (honoring `Retry-After`) and `5xx`.

[SDK guide](https://inboxfound.com/integrations/sdk?utm_source=github&utm_medium=package&utm_campaign=sdk) · [Get an API key](https://inboxfound.com/app/keys) · [Report a problem](https://github.com/NewBizBot/inboxfound-js/issues)

[Connect to Claude](https://claude.ai/plugins/id/plugin_01HEw5ib4zvTAFjSdHye28Jp) · [Five Claude workflows](https://inboxfound.com/integrations/claude?utm_source=github&utm_medium=referral&utm_campaign=claude#workflows)

## Try a CSV locally

Run the versioned CLI with Node.js 18 or newer to see how many rows need a second check and the maximum they could cost. The preview reads your file locally, requires no API key and sends no rows to InboxFound.

```bash
npx --allow-remote=root --package=https://github.com/NewBizBot/inboxfound-js/releases/download/v1.0.0/inboxfound-1.0.0.tgz inboxfound rescue leads.csv --dry-run
```

For a file with `email` and `status` columns, a `valid` row and an `invalid` row are skipped. A `catch_all` row and a `risky` row would cost at most $0.004 together. Blank or missing statuses make rows eligible, so check the preview before submitting.

## Installation

```bash
npm install --allow-remote=root --ignore-scripts https://github.com/NewBizBot/inboxfound-js/releases/download/v1.0.0/inboxfound-1.0.0.tgz
```

For npm 12, the flag allows direct tarball dependencies for this command. Use `npm ci --allow-remote=root` for clean installs from the resulting lockfile. For live checks, [create an account](https://inboxfound.com/sign-up?utm_source=github&utm_medium=package&utm_campaign=sdk), create a scoped key and set `INBOXFOUND_API_KEY` in your server environment. Keep keys out of browser code.

> **Catch-all latency note:** Standard SMTP checks finish in seconds; catch-all second-pass checks typically take ~1–2 minutes. The SDK defaults to a **300s** single-job poll window (`maxPollMs: 300_000`) so slow catch-all jobs settle cleanly.

## Quickstart (TypeScript / ESM & CJS)

```ts
import { InboxFound, isSkippedVerifyResponse } from "inboxfound";

const client = new InboxFound({
  apiKey: process.env.INBOXFOUND_API_KEY, // optional: defaults to INBOXFOUND_API_KEY
});

// 1. Pre-flight wallet & rate check ($0.00)
const account = await client.account();
console.log("Available USD:", account.availableMicros / 1_000_000);

// 2. Find a work email (supports { name, domain } or { first_name, last_name, domain })
const found = await client.find({
  name: "Rachel Okafor",
  domain: "example.com",
});
console.log(found.result?.email, found.result?.status, found.charged_micros);

// Also accepts split first_name / last_name:
const foundSplit = await client.find({
  first_name: "Rachel",
  last_name: "Okafor",
  domain: "example.com",
});

// 3. Verify an email address (waits up to 25s server-side and auto-polls if still in flight)
const verified = await client.verify("rachel@example.com");
if (!isSkippedVerifyResponse(verified)) {
  console.log(verified.result?.status, verified.result?.reason, verified.result?.provider);
}
```

CommonJS is supported out of the box:

```js
const { InboxFound, createClient } = require("inboxfound");
const client = createClient();
```

---

## Catch-All Second-Pass Helper (`$0.00` Local Skip)

Already ran ZeroBounce, MillionVerifier, NeverBounce, or an SMTP checker? Pass `onlyCatchAllOrRisky: true` with the upstream status so already-decided `valid` / `invalid` addresses short-circuit locally without calling the API:

```ts
// Already decided upstream -> short-circuits locally at $0.00 (no HTTP call)
const skipped = await client.verify({
  email: "rachel@example.com",
  upstreamStatus: "valid",
  onlyCatchAllOrRisky: true,
});
// -> { skipped_upstream: true, billing: { status: "skipped_local", charged_micros: 0 }, ... }

// Catch-all upstream -> calls InboxFound to resolve identity on the accept-all domain
const resolved = await client.verify({
  email: "rachel@example.com",
  upstreamStatus: "catch_all",
  onlyCatchAllOrRisky: true,
});
```

Works in batch mode too — automatically skips decided rows locally, chunks >1,000 rows, and polls to completion via `POST /api/v1/jobs/batch`:

```ts
const batch = await client.verifyBatch(
  [
    { email: "rachel@example.com", upstreamStatus: "catch_all" },
    { email: "alex@example.com", upstreamStatus: "valid" }, // skipped locally at $0.00
    { email: "jordan@example.com", upstreamStatus: "risky" },
  ],
  {
    onlyCatchAllOrRisky: true,
    poll: true,
    onProgress: (p) => console.log(`${p.completed}/${p.total - p.skipped} settled`),
  },
);

console.log({ submitted: batch.submitted, skipped: batch.skipped });
```

Statuses routed to InboxFound when `onlyCatchAllOrRisky: true`:
`catch_all`, `catchall`, `accept_all`, `acceptall`, `risky`, `unknown`, `unverifiable`, `inconclusive`, `tempfail` (case-insensitive, hyphen/space normalized).

---

## Catch-All Second-Pass Rescue CLI

Rescue stuck catch-all leads directly from any CSV export — zero extra dependencies required:

```bash
# 1. Preview how many rows will be verified vs skipped at $0.00 (no API key needed)
./node_modules/.bin/inboxfound rescue leads.csv --dry-run

# 2. Run Catch-All Second-Pass verification and write enriched CSV
./node_modules/.bin/inboxfound rescue leads.csv --output rescued.csv

# 3. Override column names if needed
./node_modules/.bin/inboxfound rescue leads.csv --email-col work_email --status-col zb_status --output rescued.csv
```

`inboxfound rescue` automatically:
1. Detects the email column (`email`, `work_email`, `Email`, etc.) and upstream status column (`status`, `verification_status`, `result`, `zb_status`, `mv_result`, etc.).
2. Skips already-decided `valid` / `invalid` rows locally at `$0.00`.
3. Batch-verifies only `catch_all` / `accept_all` / `risky` / `unknown` rows (auto-chunking >1,000 rows).
4. Appends five clean output columns: `inboxfound_status`, `inboxfound_provider`, `inboxfound_catch_all`, `inboxfound_billing`, and `inboxfound_job_id`.

### All CLI Commands

```bash
inboxfound account [--json]
inboxfound find --name "Rachel Okafor" --domain example.com [--no-poll] [--json]
inboxfound find --first Rachel --last Okafor --domain example.com [--json]
inboxfound verify rachel@example.com [--upstream-status catch_all] [--only-catch-all] [--no-poll] [--json]
inboxfound job <job_id> [--wait] [--json]
inboxfound rescue <input.csv> [--output rescued.csv] [--email-col email] [--status-col status] [--dry-run] [--json]
```

---

## Pricing

Pay only for decisive outcomes — unresolved lookups are released automatically at `$0.00`:

| Operation | Charged Outcome | Price | Unresolved / Failed |
|---|---|---:|---:|
| **Find** (`POST /api/v1/find`) | `status: "found"` (single qualified email) | **$0.008** (`8000` micros) | **$0.00** (`not_found`, `unknown`, `incomplete`) |
| **Verify** (`POST /api/v1/verify`) | `status: "valid"` or `"invalid"` | **$0.002** (`2000` micros) | **$0.00** (`catch_all`, `unknown`, `incomplete`) |
| **Catch-All Second-Pass Local Skip** | Upstream already `valid` / `invalid` | **$0.00** | No API call made |

---

## API Reference

### Client Configuration

```ts
const client = new InboxFound({
  apiKey: process.env.INBOXFOUND_API_KEY, // defaults to process.env.INBOXFOUND_API_KEY
  baseUrl: "https://inboxfound.com",      // default
  timeoutMs: 45_000,                      // per-request timeout (default 45s)
  maxRetries: 3,                          // jittered exponential retries on 429 & 5xx
  fetch: customFetch,                     // optional Fetch API override
  userAgent: "my-app/1.0.0",              // optional User-Agent override
});
```

### Methods

- `client.account()` — `GET /api/v1/account`
- `client.find(input, opts?)` — `POST /api/v1/find` (`wait: true` and `poll: true` by default; `maxPollMs: 300_000`)
- `client.verify(input, opts?)` — `POST /api/v1/verify` (`wait: true` and `poll: true` by default; supports `onlyCatchAllOrRisky`)
- `client.getJob(id, opts?)` — `GET /api/v1/jobs/:id` (supports `wait` and `retryPending`)
- `client.getJobsBatch(ids)` — `POST /api/v1/jobs/batch` (auto-chunks into slices of 20 IDs)
- `client.findBatch(jobs, opts?)` — `POST /api/v1/find/batch` (auto-generates deterministic keys, auto-chunks >1,000 items, optional `poll` + `onProgress`)
- `client.verifyBatch(jobs, opts?)` — `POST /api/v1/verify/batch` (auto-chunks >1,000 items, optional `onlyCatchAllOrRisky`, optional `poll` + `onProgress`)
- `rescueCsv(csvText, client, opts?)` — RFC-4180 CSV Catch-All Second-Pass rescuer

### Typed Error Hierarchy

All errors extend `InboxFoundError` (carrying `.status`, `.code`, `.requestId`, `.retryAfterMs`, `.body`):

- `AuthenticationError` (`401`, `403`, or missing API key)
- `InsufficientBalanceError` (`402`)
- `ValidationError` (`400`, `413`, `422`)
- `NotFoundError` (`404`)
- `ConflictError` (`409` idempotency conflict)
- `RateLimitError` (`429`, exposes `.retryAfterMs`)
- `TimeoutError` (`408`, request timeout, or poll timeout; carries `.job` when available)
- `ServerError` (`5xx`)

---

## Support & License

- [Documentation](https://docs.inboxfound.com) · [Issues](https://github.com/NewBizBot/inboxfound-js/issues)
- License: [MIT](./LICENSE) — Copyright (c) 2026 NewBizBot, Inc.

## Local development with Bun 1.5

Use `bun install --frozen-lockfile --linker hoisted --ignore-scripts` for development. Keep the npm lockfile for Node workflows. After changing dependencies with npm, regenerate `bun.lock` with `bun pm migrate --force` and commit both lockfiles.

Build first with `npm run build`. Run `npm test` for isolated Bun tests or `npm run test:vitest` for Node compatibility. Use `bun run format` to format source files.
