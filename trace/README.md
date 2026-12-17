# pulse-trace

A personal, free-forever **OTLP trace sink + hotspot-first viewer** on Turso/libSQL.

Apps export OpenTelemetry traces over OTLP/HTTP JSON to `POST /v1/traces`; pulse-trace stores them per project and
shows which operations actually burn time: a ranked **hotspot table** (self time and total duration), a **waterfall**
with attributes, and **aggregate hotspots** per route/operation across traces.

It is deliberately small: one Next.js (App Router) app, one libSQL database, no collector, no Redis, no paid services.
It is the top-level `trace/` project in the [pulse monorepo](../README.md); `audit/` (`pulse-audit`) is the separate CI gate with no server/DB.

- Design notes: [docs/pulse-trace-plan.md](docs/pulse-trace-plan.md)
- Superseded fallback (reference only): [docs/api-traces.md](docs/api-traces.md)

---

## Contents

- [What is implemented](#what-is-implemented)
- [Architecture](#architecture)
- [Quick start (local, no cloud account)](#quick-start-local-no-cloud-account)
- [Commands](#commands)
- [Environment variables](#environment-variables)
- [Ingest API contract](#ingest-api-contract)
- [Data model and migrations](#data-model-and-migrations)
- [Viewer guide](#viewer-guide)
- [Retention](#retention)
- [Deploying on free tiers](#deploying-on-free-tiers)
- [Instrumenting an app (PortfolioV2 / olantis / quartu)](#instrumenting-an-app-portfoliov2--olantis--quartu)
- [Security notes and limits](#security-notes-and-limits)
- [Testing and verification](#testing-and-verification)
- [Deviations from the brief / plan](#deviations-from-the-brief--plan)
- [Project layout](#project-layout)

---

## What is implemented

- **Ingest** — `POST /v1/traces`, OTLP/HTTP **JSON only** (`application/json`). Bearer project key resolved from
  `project_keys` (never from the payload). Honest status codes: `401` bad/revoked key, `415` non-JSON/protobuf/gRPC,
  `413` over 1 MiB, `429` rate limited with `Retry-After`, `400` malformed JSON / non-OTLP payload, `400/200` with OTLP
  `partialSuccess` when spans are rejected by the 2,000-span request cap or are malformed/duplicated.
- **Parsing** — `resourceSpans[].scopeSpans[].spans[]` across multiple resources/scopes/traces; 64-bit nanosecond
  timestamps as strings parsed in `BigInt`; resource `service.name`, `deployment.environment`/`deployment.environment.name`,
  `service.version`; kind/status as proto JSON enum names or numbers; HTTP method/route/status attributes.
- **Self time** — computed at ingest as `max(0, span duration - sum(direct children durations))` and stored, so the
  hotspot list and aggregate queries are cheap. Root = span with no parent; falls back to the earliest server span when
  roots are missing or multiple roots exist.
- **Idempotency** — keyed by `(project_id, trace_id)`: a re-export/retry deletes that trace's spans and upserts the trace
  and spans in **one** `client.batch([...], 'write')`.
- **Caps and redaction (fail-safe)** — body ≤ 1 MiB, ≤ 2,000 spans/request, ≤ 32 attributes/span, attribute value ≤ 512
  chars (also key ≤ 128, span name ≤ 256, status message ≤ 512, route ≤ 128). Sensitive-looking attributes are dropped
  before storage (authorization/cookie headers, tokens/secrets/passwords, request/response bodies and payloads, URL
  queries, raw DB statements/SQL and DB parameters); URL-like values have userinfo/query/fragment stripped; the rest is
  truncated. Truncation/redaction notes go to the server log.
- **Projects and keys** — `npm run seed -- --slug <slug> --name "<name>"` creates/reuses a project and mints a key
  (`ptk_…`, 192 bits). Only the SHA-256 hash and a 12-char display prefix are stored; the key is printed once.
  `npm run revoke-key` sets `revoked_at`; revoked keys get `401`.
- **Private viewer** — shared read token (`PULSE_TRACE_READ_TOKEN`), login page, HMAC-derived `HttpOnly` session cookie,
  fail-closed when the token is unset. Pages: project list (24h trace count, error rate, p95), trace list with filters,
  trace detail (hotspot ranking + waterfall + span attributes), and aggregate hotspots by route/operation. Dependency-free
  CSS, no chart library, all untrusted strings escaped by React.
- **Aggregate hotspots** — top operations by total self time (counts, distinct traces, p50/p95 of duration and self time,
  error rate), per-route error rate and duration percentiles, slowest traces. Bounded to the latest 10,000 traces and
  10,000 spans in the window, with a visible sample notice when the cap is hit.
- **Retention** — CLI (`npm run retention`) and admin endpoint (`GET|POST /api/admin/retention`) protected by
  `PULSE_TRACE_ADMIN_TOKEN` (or `CRON_SECRET`). Deletes traces/spans received more than 14 days ago (default) and trims
  each project to its newest 20,000 traces (default). Scheduled via Vercel Cron (`vercel.json`) or the included GitHub
  Action at the repo root (`.github/workflows/trace-retention.yml`).
- **Migrations** — versioned, idempotent runner (`npm run migrate`), applied automatically by the seed/retention scripts.

---

## Architecture

```
app (OTel SDK / auto-instrumentation, Node runtime)
  │  POST /v1/traces   OTLP/HTTP JSON, Authorization: Bearer <project-ingest-key>
  ▼
Next.js route handler  src/app/v1/traces/route.ts → src/lib/ingest.ts
  │  auth → content-type → rate limit → body cap → parse/cap/redact → compute self time
  ▼
Turso / libSQL (dedicated trace DB, every row scoped by project_id)
  │  one client.batch([...], 'write') per request, idempotent by (project_id, trace_id)
  ▼
Server-rendered viewer (login → projects → traces → trace hotspot+waterfall / aggregate hotspots)
```

---

## Quick start (local, no cloud account)

Requirements: **Node.js ≥ 22.12** (developed and verified on Node 24.22) and npm. No Turso account, collector, Redis or
other service is needed locally; the default database is a libSQL file at `.data/pulse-trace.db`.

```bash
npm install

# 1. Configure local secrets (copy the example, then edit the two tokens)
cp .env.example .env.local            # Windows PowerShell: Copy-Item .env.example .env.local
#   PULSE_TRACE_READ_TOKEN=<long random string used to sign in to the viewer>
#   PULSE_TRACE_ADMIN_TOKEN=<different long random string for retention>

# 2. Create the schema (idempotent)
npm run migrate

# 3. Add a project and mint its ingest key — copy the key printed once
npm run seed -- --slug olantis --name "Olantis"

# 4. Start the viewer + ingest endpoint
npm run dev                           # http://localhost:3000

# 5. In another terminal, send the sample OTLP export
npm run post-fixture -- --key <project-ingest-key>
```

Open <http://localhost:3000>, sign in with `PULSE_TRACE_READ_TOKEN`, and you should see:

- **Projects** — `Olantis` with 3 traces in the last 24h, 33.3% error rate, p95 218.4 ms.
- **Traces** — three fixture traces: `GET /api/items` (218.4 ms), `POST /api/orders` (error, 142 ms),
  `GET /api/projects` (48.5 ms). Try the service/route/environment/status/range/min-duration filters.
- **Trace detail** (click `GET /api/items`) — hotspot ranking with `db.query items` first (118.6 ms self time, 54.3% of
  the trace), a waterfall with nested spans, and expandable span details (attributes, status, timings). Sensitive fixture
  attributes (`authorization`, `cookie`, request body, SQL text/params, URL query tokens) are gone.
- **Hotspots** — top operations (`db.query items`, `upstream.charge`, …), per-route error rate/percentiles, and slowest
  traces. Filter by route to see only `POST /api/orders`.

### POST the fixture with curl

The raw fixture has timestamps pinned to `2026-12-17T20:30:00Z`, so it is always visible in the trace list (default range
"All time"); for the 24h hotspot window use `npm run post-fixture`, which shifts timestamps so the newest span ends
"now". The curl scripts post the raw file byte-for-byte:

```bash
# Git Bash / macOS / Linux
scripts/post-fixture.sh <project-ingest-key> http://localhost:3000

# Windows PowerShell (uses curl.exe)
powershell -ExecutionPolicy Bypass -File scripts\post-fixture.ps1 -Key <project-ingest-key> -Url http://localhost:3000

# Or plain curl
curl -i -X POST http://localhost:3000/v1/traces \
  -H "Authorization: Bearer <project-ingest-key>" \
  -H "Content-Type: application/json" \
  --data-binary @fixtures/sample-otlp.json
```

Other useful commands:

```bash
npm run retention                     # run retention against the local DB
npm run seed -- --slug olantis        # add another key for an existing project
npm run revoke-key -- --prefix ptk_xxxxxxxx
```

### Trying the failure cases

```bash
curl -i -X POST http://localhost:3000/v1/traces -H "Content-Type: application/json" -d '{}'             # 401
curl -i -X POST http://localhost:3000/v1/traces -H "Authorization: Bearer nope" \
  -H "Content-Type: application/json" -d '{}'                                                           # 401
curl -i -X POST http://localhost:3000/v1/traces -H "Authorization: Bearer <key>" \
  -H "Content-Type: application/x-protobuf" --data-binary @fixtures/sample-otlp.json                    # 415
curl -i -X POST http://localhost:3000/v1/traces -H "Authorization: Bearer <key>" \
  -H "Content-Type: application/json" -d '{"resourceSpans": ['                                          # 400
curl -i -X POST http://localhost:3000/api/admin/retention                                                # 401
curl -i -X POST http://localhost:3000/api/admin/retention -H "Authorization: Bearer <admin-token>"      # 200 JSON
```

---

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Next.js dev server (viewer + ingest + admin endpoint). |
| `npm run build` / `npm run start` | Production build / serve the build. |
| `npm test` | Vitest unit + integration + SSR render tests (`tests/`, in-memory libSQL). |
| `npm run typecheck` | `tsc --noEmit`. |
| `npm run lint` | ESLint 9 flat config (`eslint-config-next`). |
| `npm run migrate` | Apply pending migrations to `PULSE_TRACE_DB_URL`. |
| `npm run seed -- --slug <slug> [--name "<name>"]` | Create/reuse a project and mint an ingest key (printed once). |
| `npm run revoke-key -- (--prefix <prefix> \| --key <key> \| --hash <sha256>)` | Revoke active ingest key(s). |
| `npm run retention [-- --days N] [--max-traces N]` | Run age-based retention + per-project trace cap. |
| `npm run post-fixture -- --key <key> [--url <base-url>] [--raw]` | POST `fixtures/sample-otlp.json` (timestamps shifted to "now" unless `--raw`). |

CLI scripts load `.env.local` then `.env` (without overriding variables already set in the process environment), so the
same commands work against Turso by exporting `PULSE_TRACE_DB_URL` / `PULSE_TRACE_DB_AUTH_TOKEN` inline.

---

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PULSE_TRACE_DB_URL` | `file:.data/pulse-trace.db` | libSQL/Turso URL. Falls back to `TURSO_DATABASE_URL` (set by the Turso Vercel integration). |
| `PULSE_TRACE_DB_AUTH_TOKEN` | — | Turso token. Falls back to `TURSO_AUTH_TOKEN`. Not needed for local `file:` DBs. |
| `PULSE_TRACE_READ_TOKEN` | — | Shared viewer password. **Viewer fails closed while unset.** Rotating it invalidates all sessions. |
| `PULSE_TRACE_ADMIN_TOKEN` | — | Bearer token for `/api/admin/retention`. |
| `CRON_SECRET` | — | Optional second bearer accepted by `/api/admin/retention`; Vercel Cron sends it automatically when set. |
| `PULSE_TRACE_RETENTION_DAYS` | `14` | Age cutoff for retention. |
| `PULSE_TRACE_MAX_TRACES_PER_PROJECT` | `20000` | Newest-per-project trace cap. |
| `PULSE_TRACE_RATE_LIMIT_PER_MINUTE` | `120` | In-memory per-key ingest limit per warm instance. |
| `PULSE_TRACE_URL`, `PULSE_TRACE_INGEST_KEY` | — | Optional helper defaults for the local scripts only. |

Copy [.env.example](.env.example) to `.env.local` for local development.

---

## Ingest API contract

`POST /v1/traces` — OTLP/HTTP JSON (`Content-Type: application/json`, charset parameter allowed). No gRPC, no protobuf,
no logs/metrics endpoints.

### Authentication and project resolution

```
Authorization: Bearer ptk_…
```

The key is hashed with SHA-256 and looked up in `project_keys` together with its project (only if `revoked_at IS NULL`).
The project **never** comes from the payload. `last_used_at` is updated in the same write batch. Missing, unknown and
revoked keys all return `401` (`WWW-Authenticate: Bearer`); revoked keys get `"Ingest key has been revoked."`.

### Responses

| Status | When | Body |
| --- | --- | --- |
| `200` | Stored (all spans accepted) | `{}` |
| `200` | Some spans rejected (cap/malformed/duplicate) | `{ "partialSuccess": { "rejectedSpans": n, "errorMessage": "…" } }` |
| `400` | Malformed JSON, invalid UTF-8, non-OTLP JSON (e.g. missing `resourceSpans`) | `{ "error": "…" }` |
| `401` | Missing / invalid / revoked key | `{ "error": "…" }` |
| `413` | Body over 1 MiB (1,048,576 bytes) | `{ "error": "…" }` |
| `415` | Content-Type is not `application/json` (including protobuf/gRPC/missing) | `{ "error": "…" }` with JSON-exporter hint |
| `429` | Per-key rate limit exhausted (includes `Retry-After` seconds) | `{ "error": "…" }` |
| `500` | Storage failure (exporters retry 5xx) | `{ "error": "…" }` |
| `405` | `GET /v1/traces` | `{ "error": "…" }`, `Allow: POST` |

OTel exporters retry `429`/`5xx` and drop `4xx`, so errors stay truthful. The rate limiter is a best-effort fixed
window per warm server instance (not a global quota); it protects the database from retry storms and misconfigured
exporters.

### Parsing, grouping and trace metadata

- Iterates `resourceSpans[] → scopeSpans[] → spans[]` (legacy `instrumentationLibrarySpans` is accepted too). Resource
  attributes are read per `resourceSpans` entry: `service.name` (default `unknown_service`), `service.version`,
  `deployment.environment` (fallback `deployment.environment.name`). Spans from different services can share one trace.
- Timestamps: `startTimeUnixNano` / `endTimeUnixNano` as decimal strings (or safe integer numbers) are parsed in
  `BigInt`; `start_time_ms = floor(ns / 1e6)`; duration keeps microsecond precision (`ns` delta / 1e6, clamped ≥ 0).
- `traceId` must be 32 hex chars and `spanId` 16 hex chars (not all zero); ids are lowercased. Invalid spans are
  rejected. Events/links and per-span resource attributes are not stored.
- `kind`: numbers `0..5` or `SPAN_KIND_*` names → `unspecified|internal|server|client|producer|consumer`.
- `status`: `{ code, message }` (numbers `0/1/2` or `STATUS_CODE_*` names) → `unset|ok|error` + truncated message.
- HTTP metadata for the trace: from the root span first, then the earliest server span, then any span:
  `http.request.method` (fallback `http.method`, uppercased), `http.route`, `http.response.status_code` (fallback
  `http.status_code`, 100–599). `error_count` = spans with status `error`.
- **Root selection**: spans with no parent (empty or all-zero `parentSpanId`); among them prefer the earliest `server`
  span, else the earliest span. If no span has an empty parent (root dropped), orphans (parent id not present) are the
  candidates and the earliest server span wins. Self-referencing parents are ignored.
- **Self time**: `max(0, duration - sum(durations of spans whose parentSpanId is this span))`; children whose parent is
  missing do not reduce anything. Overlapping/async children can make the sum exceed the parent, hence the clamp — self
  time is not exact wall time for concurrent work.
- **Trace window**: `start_time_ms = min(span starts)`, `duration_ms = max(span ends) - min(span starts)`. The waterfall
  uses the same window, so a child that starts before its parent (clock skew) never produces a negative offset.

### Limits and rejection accounting

| Limit | Value | Behaviour |
| --- | --- | --- |
| Request body | 1,048,576 bytes (1 MiB) | `413` (pre-checked via `Content-Length`, then enforced while streaming) |
| Spans per request | 2,000 | Extra spans rejected and counted in `partialSuccess.rejectedSpans`; accepted ones stored |
| Attributes per span | 32 (after redaction) | Extras dropped; count noted in server log |
| Attribute value | 512 chars | Strings sliced; composite values serialised as JSON and sliced; noted in log |
| Attribute key | 128 chars | Truncated |
| Span name | 256 chars | Truncated (empty → `(unnamed)`) |
| Status message | 512 chars | Truncated |
| `http.route` | 128 chars | Truncated |
| `service.version` | 64 chars | Truncated |

`partialSuccess.rejectedSpans` counts malformed spans (bad ids/timestamps), duplicate span ids within the same trace in
one request, and spans after the 2,000 accepted-span cap. `errorMessage` summarises the reasons. Truncation/redaction
never rejects a span; notes are logged via `console.warn` (`[pulse-trace ingest] …`).

### Idempotency

Each trace in a request becomes: `DELETE FROM spans WHERE project_id = ? AND trace_id = ?`,
`INSERT INTO traces … ON CONFLICT(project_id, trace_id) DO UPDATE SET …`, then inserts for its spans, plus the
`project_keys.last_used_at` update — all executed in **one** `client.batch([...], 'write')`. Retries and re-exports of
the same trace therefore never duplicate rows, and a later export of the same trace replaces the earlier copy.

---

## Data model and migrations

One dedicated libSQL database; every row is scoped by `project_id`. Do not mix these tables with app data. Migrations
live in [src/lib/migrations.ts](src/lib/migrations.ts) and are tracked in `pulse_trace_migrations`.

- **`projects`** — `id` (PK), `slug` (unique), `name`, `created_at`.
- **`project_keys`** — `id` (PK), `project_id`, `key_prefix` (first 12 chars, display only), `key_hash` (SHA-256 hex,
  unique), `created_at`, `last_used_at`, `revoked_at`. Index: `(project_id)`.
- **`traces`** — PK `(project_id, trace_id)`; `service_name`, `root_name`, `http_method`, `http_route`, `status_code`,
  `environment`, `start_time_ms`, `duration_ms`, `span_count`, `error_count`, `received_at`.
  Indexes: `traces_recent (project_id, start_time_ms DESC)`, `traces_route (project_id, http_route, start_time_ms DESC)`,
  `traces_trace (project_id, trace_id)`, `traces_received (project_id, received_at)` (for retention).
- **`spans`** — PK `(project_id, trace_id, span_id)`; `parent_span_id`, `service_name`, `service_version`, `name`,
  `kind`, `start_time_ms`, `duration_ms`, `self_time_ms`, `status`, `status_message`, `attributes_json`.
  Indexes: `spans_trace (project_id, trace_id)`, `spans_recent (project_id, start_time_ms)`.

Migrations: `0001_init` (tables + indexes) and `0002_span_service_version` (`ALTER TABLE spans ADD COLUMN
service_version TEXT`). `npm run migrate` is idempotent and prints what it applied.

---

## Viewer guide

All viewer pages require the read token; unauthenticated requests are redirected to `/login` and sessions last 30 days.
The session cookie is `pulse_trace_session = HMAC-SHA256(PULSE_TRACE_READ_TOKEN, "pulse-trace-viewer-session-v1")`
(`HttpOnly`, `SameSite=Lax`, `Secure` when served over HTTPS / behind an HTTPS proxy). The database stores only key
hashes, and rotating `PULSE_TRACE_READ_TOKEN` signs everyone out.

| Page | What it shows |
| --- | --- |
| `/` | Projects with last-24h trace count, error rate and p95 trace duration (bounded sample of up to 10,000 recent traces per project). Empty state shows the seed command. |
| `/p/<slug>` | Trace list, newest first. Filters: service (matches any span, including non-root services), route, environment, status (errors only / successful only), time range (`1h`, `6h`, `24h`, `7d`, `14d`, `all` — default `all`), minimum duration (ms). 50 per page, prev/next pager. |
| `/p/<slug>/traces/<traceId>` | Header (copyable trace ID, route, status, duration, services, environment), **hotspot ranking**, **waterfall**, expandable span detail. `?sort=total` switches the ranking from self time to total duration. |
| `/p/<slug>/hotspots` | Window (`1h` … `14d`, `all`; default `24h`), route/service/environment filters. Summary cards, top operations by total self time (count, traces, total self/total duration, p50/p95 duration and self time, error rate), per-route summary with "Focus" links, slowest traces. |

**Hotspot ranking** groups spans by `(service_name, name, kind)`: count, summed self time, summed duration, error count,
and share of the trace window (`sum / trace duration`, so concurrent/async work can exceed 100% — a note appears when
it does). Selecting an operation jumps to its slowest span's row in the waterfall.

**Waterfall** is depth-first ordered by parent/child depth (children sorted by start time), indented in the label column,
with bars positioned at `(span.start - traceStart) / traceDuration` and sized `span.duration / traceDuration`. Each row
is a native `<details>` element, so clicking it reveals status/message, service + version, kind, absolute and relative
start, duration, self time, span/parent ids, and the stored attributes (a small client script opens the target `<details>`
when a `#span-<id>` link is followed). Orphan spans (missing parent) are shown at depth 0 and flagged; spans in a pure
parent cycle are promoted without being dropped or duplicated; clock-skewed children are indented normally with bars
placed by absolute time.

**Aggregate hotspots** is bounded: it samples at most the latest 10,000 traces and 10,000 spans in the window (driven by
`traces_recent` / `traces_route` and `spans_trace`), aggregated in application code with nearest-rank percentiles. When
the cap is hit, the counts show `+` and a "Bounded sample" notice explains how to narrow the window/filters.

All span names, attributes, routes, services, project names and status messages are untrusted strings and are rendered
through React (escaped); inline styles only contain server-computed numeric percentages.

---

## Retention

- **Age cutoff**: traces with `received_at < now - retentionDays × 24h` are deleted together with their spans (default 14
  days). Using server `received_at` means skewed app clocks cannot make rows immortal. `received_at == cutoff` is kept.
- **Per-project cap**: each project keeps its newest `maxTracesPerProject` traces (default 20,000), ordered by
  `start_time_ms DESC, received_at DESC, trace_id DESC`; older extras and their spans are deleted. The cap applies per
  project and never affects another project.
- **Orphan sweep**: spans without a matching trace row (e.g. after a manual delete or crashed run) are removed.
- Returns counts per project and in total (`totalExpiredTraces`, `totalExpiredSpans`, `totalCappedTraces`,
  `totalCappedSpans`, `totalOrphanSpansRemoved`).

Run it with:

```bash
npm run retention                            # uses PULSE_TRACE_RETENTION_DAYS / PULSE_TRACE_MAX_TRACES_PER_PROJECT
npm run retention -- --days 7 --max-traces 5000
curl -X POST https://<host>/api/admin/retention -H "Authorization: Bearer <PULSE_TRACE_ADMIN_TOKEN>"
```

The endpoint accepts `GET` (for Vercel Cron) and `POST` (GitHub Action / curl). It fails closed with `503` when neither
`PULSE_TRACE_ADMIN_TOKEN` nor `CRON_SECRET` is configured, and `401` for missing/wrong tokens.

**Scheduling options (pick one):**

1. **Vercel Cron** — [`vercel.json`](vercel.json) schedules `GET /api/admin/retention` daily at 03:00 UTC. Vercel Hobby
   includes cron jobs (Hobby allows daily schedules; check current plan terms). Set `CRON_SECRET` in the Vercel project
   env; Vercel sends `Authorization: Bearer <CRON_SECRET>` automatically. (`PULSE_TRACE_ADMIN_TOKEN` is accepted too.)
2. **GitHub Action** — [`.github/workflows/trace-retention.yml`](../.github/workflows/trace-retention.yml) runs daily and on
   `workflow_dispatch`, POSTing to `${vars.PULSE_TRACE_URL}/api/admin/retention` with the `PULSE_TRACE_ADMIN_TOKEN`
   secret. Add repository variable `PULSE_TRACE_URL` and secret `PULSE_TRACE_ADMIN_TOKEN`.
3. **Manual** — run `npm run retention` locally with cloud DB env vars, or the curl command above.

If the retention call fails (non-2xx or network error), the GitHub Action fails and Vercel logs the failed cron
invocation; trace storage simply keeps growing until it succeeds, so it is worth checking the first runs.

---

## Deploying on free tiers

Nothing below is needed for local development; this is the exact checklist for going live with **Turso free tier +
Vercel Hobby** (or any Node 22 host). No paid services are required.

### 1. Create the dedicated Turso database

Use the Turso CLI (install instructions at <https://docs.turso.tech/cli>) or the Turso dashboard:

```bash
turso auth login
turso db create pulse-trace
turso db show pulse-trace --url        # libsql://pulse-trace-<org>.turso.io
turso db tokens create pulse-trace     # copy the token (shown once)
```

Keep this database separate from every app's own database. Check the current Turso free plan's storage/row limits before
turning sampling down/up; at personal volume (e.g. 2,000 requests/day × 15 spans ≈ 30k rows/day, ~420k rows over 14 days)
it fits comfortably.

### 2. Apply migrations and seed a project key against Turso

Run once from your machine with the cloud URL/token exported inline (process env overrides `.env.local`):

```bash
# bash / Git Bash / macOS / Linux
export PULSE_TRACE_DB_URL="libsql://pulse-trace-<org>.turso.io"
export PULSE_TRACE_DB_AUTH_TOKEN="<turso-token>"
npm run migrate
npm run seed -- --slug olantis --name "Olantis"
```

```powershell
# Windows PowerShell
$env:PULSE_TRACE_DB_URL = "libsql://pulse-trace-<org>.turso.io"
$env:PULSE_TRACE_DB_AUTH_TOKEN = "<turso-token>"
npm run migrate
npm run seed -- --slug olantis --name "Olantis"
```

Copy the printed ingest key now (shown once). Repeat `npm run seed` for each app (`olantis`, `quartu`,
`portfolio-v2`); each call mints a fresh key for that project. Do not put the cloud token or keys in `.env.local` if you
commit/share the machine, and never commit them.

### 3. Deploy the Next.js app to Vercel Hobby

1. Import the `pulse` repo in Vercel and set **Root Directory** to `trace` (framework auto-detects Next.js; build
   `npm run build`, install `npm install`, Node 22+).
2. Set environment variables for Production (and Preview if you want a staging instance — note Preview would share the
   same DB unless you add a separate DB/vars):

   | Variable | Value |
   | --- | --- |
   | `PULSE_TRACE_DB_URL` | `libsql://pulse-trace-<org>.turso.io` |
   | `PULSE_TRACE_DB_AUTH_TOKEN` | Turso token |
   | `PULSE_TRACE_READ_TOKEN` | long random string for viewer sign-in |
   | `PULSE_TRACE_ADMIN_TOKEN` | different long random string for retention |
   | `CRON_SECRET` | optional; Vercel Cron sends it automatically if set (or rely on `PULSE_TRACE_ADMIN_TOKEN`) |
   | `PULSE_TRACE_RETENTION_DAYS` | optional, default `14` |
   | `PULSE_TRACE_MAX_TRACES_PER_PROJECT` | optional, default `20000` |

   Alternatively, the Turso Vercel integration sets `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN`, which are used as
   fallbacks when the `PULSE_TRACE_*` names are unset.
3. Deploy. `vercel.json` registers the daily retention cron.
4. Do **not** enable Vercel Deployment Protection (SSO) on the production deployment: OTLP exporters cannot authenticate
   through it, so `/v1/traces` must be publicly reachable. The app protects the viewer with the read token and the admin
   endpoint with the admin/cron secret. Ingest is protected only by the per-project bearer key.
5. Smoke test the deployment:

   ```bash
   npm run post-fixture -- --key <project-ingest-key> --url https://<host>
   # or: bash scripts/post-fixture.sh <project-ingest-key> https://<host>
   curl -X POST https://<host>/api/admin/retention -H "Authorization: Bearer <PULSE_TRACE_ADMIN_TOKEN>"
   ```

   Then sign in at `https://<host>` and confirm the fixture traces appear in projects/traces/trace detail/hotspots.

Any host that can run `npm run build && npm run start` with Node ≥ 22.12 works the same way (set the same env vars and
schedule `POST /api/admin/retention`). The app uses the Node.js runtime for every route; it does not depend on Vercel-only
APIs. A Cloudflare Workers/Hono port is possible against the same libSQL DB but is not implemented here.

---

## Instrumenting an app (PortfolioV2 / olantis / quartu)

The intake is standard OTLP/HTTP JSON to `/v1/traces` with a project ingest key. Use the same project (key) for all
instances/environments of one app; `deployment.environment` separates `production`/`preview`/`ci` in the viewer.

### Exporter environment (app runtime)

```bash
OTEL_SERVICE_NAME=<app>
OTEL_RESOURCE_ATTRIBUTES=deployment.environment=production,service.version=<version>
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://<host>/v1/traces
OTEL_EXPORTER_OTLP_PROTOCOL=http/json
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer <project-ingest-key>
OTEL_TRACES_SAMPLER=parentbased_traceidratio
OTEL_TRACES_SAMPLER_ARG=1.0
```

- `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` is **required**: the endpoint returns `415` with a hint for protobuf/gRPC.
- `OTEL_EXPORTER_OTLP_HEADERS` is a secret: put it in the host's environment settings, never in the repo.
- Start with sampler `1.0` (keep everything) for low-traffic apps; lower `OTEL_TRACES_SAMPLER_ARG` (e.g. `0.2`) only
  when Turso write volume/storage says so. "Keep all errors and slow traces" needs a collector or custom sampler and is
  out of scope for v1.
- For plain Node servers, `OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES` are read by the SDK's default env resource
  detector; the OTLP HTTP exporter reads the endpoint/headers/protocol env vars.

Install the SDK pieces in the consumer app (not in pulse-trace):

```bash
npm install @opentelemetry/sdk-node @opentelemetry/auto-instrumentations-node \
  @opentelemetry/exporter-trace-otlp-http @opentelemetry/sdk-trace-base @opentelemetry/api
```

### Next.js (Node runtime) — `instrumentation.ts`

Place `instrumentation.ts` in the project root (or `src/`) and make sure the traced routes run on the Node runtime:

```ts
// instrumentation.ts
export async function register() {
  // Auto-instrumentation only works in the Node.js runtime; skip edge bundles and builds.
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.OTEL_SDK_DISABLED === 'true') return;

  const { NodeSDK } = await import('@opentelemetry/sdk-node');
  const { getNodeAutoInstrumentations } = await import('@opentelemetry/auto-instrumentations-node');
  const { OTLPTraceExporter } = await import('@opentelemetry/exporter-trace-otlp-http');

  const sdk = new NodeSDK({
    // Reads OTEL_SERVICE_NAME / OTEL_RESOURCE_ATTRIBUTES / OTEL_TRACES_SAMPLER* from env.
    // OTLPTraceExporter reads OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
    // OTEL_EXPORTER_OTLP_PROTOCOL=http/json and OTEL_EXPORTER_OTLP_HEADERS.
    traceExporter: new OTLPTraceExporter(),
    instrumentations: [
      getNodeAutoInstrumentations({
        // fs spans are noisy for a personal trace sink; keep HTTP, undici/fetch, DB drivers, etc.
        '@opentelemetry/instrumentation-fs': { enabled: false },
      }),
    ],
  });
  sdk.start();

  process.once('SIGTERM', () => {
    sdk.shutdown().finally(() => process.exit(0));
  });
}
```

Notes for Next.js:

- `register()` runs once when a server process starts; `instrumentation.ts` must exist before you start the server, and
  dynamic `import()` keeps edge bundles from pulling in Node-only SDK modules.
- Auto-instrumentation covers Node-runtime route handlers, `fetch`/undici, and common DB drivers. **Edge runtime routes
  cannot run the Node auto-instrumentation** — either keep traced API routes on Node (`export const runtime = 'nodejs'`)
  or emit spans manually. (Next.js may also emit its own request spans; check what arrives.)
- Verify the spans carry a stable route attribute (`http.route`) on the server span. The trace list and aggregate
  hotspots use `http.route` for routes; if your framework integration doesn't provide it, add a small custom span around
  the handler with `http.request.method`, `http.route` and `http.response.status_code` attributes, or set it on the
  active span.

### Plain Node server — `instrumentation.mjs`

```js
// instrumentation.mjs — load before app code: node --import ./instrumentation.mjs server.js
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';

const sdk = new NodeSDK({
  traceExporter: new OTLPTraceExporter(),
  instrumentations: [getNodeAutoInstrumentations()],
});
sdk.start();

process.once('SIGTERM', () => {
  sdk.shutdown().finally(() => process.exit(0));
});
```

Load it **before** the app imports its HTTP framework/DB modules (`node --import ./instrumentation.mjs …`, or
`--require` for CommonJS) so the auto-instrumentation hooks are in place first.

### Manual spans (edge runtimes or important operations)

```ts
import { trace, SpanStatusCode } from '@opentelemetry/api';

const tracer = trace.getTracer('olantis');

export async function GET(_req: Request) {
  return tracer.startActiveSpan(
    'GET /api/items',
    { attributes: { 'http.request.method': 'GET', 'http.route': '/api/items' } },
    async (span) => {
      try {
        const body = await loadItems();
        span.setAttribute('http.response.status_code', 200);
        return Response.json(body);
      } catch (error) {
        span.recordException(error as Error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: String(error) });
        throw error;
      } finally {
        span.end();
      }
    },
  );
}
```

For an edge runtime you also need an edge-compatible tracer provider/exporter (e.g. an OTLP HTTP JSON exporter that uses
`fetch`) configured in that runtime; the Node SDK snippet above does not run on edge.

### Rollout checklist per app (suggested order: olantis or quartu first, then PortfolioV2, then the remaining app)

1. `npm run seed -- --slug <app> --name "<App>"` against the deployed DB; store the key as a secret in the app's host.
2. Add the exporter env vars above and the bootstrap module/`instrumentation.ts`; deploy. Keep `http/json` and sampler
   `1.0` initially.
3. Hit a few API routes and open pulse-trace:
   - project appears on `/` with recent traces,
   - `/p/<app>` shows routes, services, environments, errors,
   - trace detail shows HTTP/DB/upstream spans and a sensible hotspot ranking,
   - `/p/<app>/hotspots` shows your routes and top operations.
4. Check captured attributes for sensitive or personal data. The ingest denylist drops credential-like keys, bodies/SQL,
   and URL queries, but it is **not** an allowlist: custom attributes such as `user.email`, `customer.name` or
   `http.request.header.x-custom` will be stored unless you remove/redact them in the app (e.g. an OTel span processor
   or the instrumentation's `ignoreIncomingRequestHook` / attribute hooks). Service spans may also include raw URLs in
   span names depending on the framework.
5. Only then consider lowering `OTEL_TRACES_SAMPLER_ARG` or widening retention; review Turso row writes/storage after a
   week of real traffic.

---

## Security notes and limits

- **Private viewer, shared token.** Single-owner instance: one `PULSE_TRACE_READ_TOKEN`; no per-user accounts, orgs or
  project-scoped read keys (out of scope). Rotate the token to revoke all viewer sessions.
- **Ingest keys** are 192-bit random values stored only as SHA-256 hashes; revoke individually by prefix/key/hash. Keys
  are separate from the viewer read token and only work on `POST /v1/traces`.
- **Redaction is a fail-safe denylist, not a guarantee.** Dropped keys include (case/separator-insensitive) authorization,
  cookie/set-cookie, password/passwd/pwd, secret, token/tokens, API key, credential, JWT, bearer, CSRF/XSRF, passphrase,
  session id, private key, signature, connection string, `url.query`, request/response bodies/payloads (any key containing
  the `body` or `payload` token, including `http.request.body.size`), and SQL/DB statement/parameter attributes
  (`db.statement*`, `db.query.text`, `db.query.parameter*`, `db.params`, `sql.query`, `raw_sql`, …). URL-like attributes
  (`url.full`, `http.url`, `http.target`, …) keep scheme/host/path but lose userinfo, query string and fragment.
  `bytesValue` attribute payloads are replaced with `[bytes omitted]`. Review what your app actually emits.
- **HTML escaping**: the viewer renders all span names, attributes, routes, service names, project names and messages
  through React text nodes (escaped). No `dangerouslySetInnerHTML` is used and no inline scripts carry trace data; the
  copy button and hash helper are tiny client components.
- **Body/spans caps** protect the DB from oversized payloads; rejected spans are reported via OTLP `partialSuccess`.
- **Rate limiting** is per warm instance and per key; serverless instances do not share counters.
- **Trace data is not encrypted at rest by this app** beyond what Turso/libSQL provides. Treat the DB and tokens as
  secrets.
- **No gRPC/protobuf, logs, metrics, Prometheus, alerting, multi-tenant signup, billing, tail sampling, collector fleet,
  or pulse-audit integration** — all explicitly out of scope for this MVP. (`trace.url` deep links in Pulse reports are
  a later, separate change in `pulse-audit`; this repo was not touched by it.)

---

## Testing and verification

```bash
npm test           # 170 tests in 9 files (Vitest, in-memory libSQL)
npm run typecheck  # tsc --noEmit
npm run lint       # eslint .
npm run build      # next build (Next.js 16.5.3, Turbopack)
```

Test coverage:

- `tests/otlp.test.ts` — 64-bit nanosecond strings beyond `Number.MAX_SAFE_INTEGER`, sub-ms precision, clock-clamped
  spans, multi-resource/scope/trace grouping, root selection and fallbacks (dropped root, multiple roots, orphans),
  self-time computation and clamping, enum names/numbers, AnyValue decoding, redaction/truncation/caps, rejection
  accounting and 2,000-span cap.
- `tests/redact.test.ts` — denylist true positives (headers, tokens, bodies, SQL, URL query) and benign keys, URL
  sanitisation, value/key truncation.
- `tests/ingest.test.ts` — auth (missing/unknown/revoked), key hashing, project resolved from key only, content-type
  matrix (protobuf/gRPC → 415), malformed JSON/UTF-8/non-OTLP/empty body → 400, 1 MiB cap → 413, rate limiting → 429,
  storage failure → 500, idempotent retries and re-export replacement, cross-project isolation, `partialSuccess`,
  redaction persisted to the DB, and the full fixture (3 traces / 22 spans) end to end.
- `tests/retention.test.ts` — cutoff semantics (`received_at == cutoff` kept), spans deleted with traces, per-project
  newest-N cap by start time, cross-project isolation, orphan sweep, zero cap, admin handler auth/methods/status codes.
- `tests/aggregate.test.ts` — nearest-rank percentiles, hotspot grouping/sorting, waterfall layout (depth, positioning,
  clock skew, orphans, cycles, zero-duration), operation/route aggregation and window summaries.
- `tests/queries.test.ts` — project stats and bounded sampling, every trace-list filter, service matching across any
  span, pagination and clamping, filter options, trace detail, bounded hotspot samples and filters, fixture aggregation.
- `tests/render.test.tsx` — SSR rendering of all four views: hotspot ordering, self-time/total sorting, percentages,
  waterfall indentation/positioning, expandable attributes, XSS escaping of hostile names/attributes/routes/projects,
  orphan/skew notices, bounded-sample/empty/onboarding states.
- `tests/auth.test.ts` — session HMAC, read-token comparison, cookie attributes, redirect sanitisation, login/logout
  handlers (wrong token, unconfigured, HTTPS `Secure`, malformed form).
- `tests/migrations.test.ts` — migration runner idempotency/upgrade path, tables/columns/indexes, seed/reuse project,
  key hashing/prefix, slug validation, revocation by prefix/hash.

Local end-to-end verification (production build served with `npm run start`, local libSQL file):

1. `npm run migrate` (twice: applied `0001_init` then `0002_span_service_version`, second run up to date).
2. `npm run seed -- --slug olantis --name "Olantis"` → key printed once, stored as hash + prefix.
3. `scripts/post-fixture.ps1` and Git-Bash `scripts/post-fixture.sh` both POST'ed raw `fixtures/sample-otlp.json`:
   `HTTP 200 {}`.
4. `npm run post-fixture -- --key <key> --url http://localhost:3100` shifted timestamps to "now": `HTTP 200 {}`.
5. 58 HTTP checks passed against the running server: viewer auth/redirects/session cookie; 401/415/413/400/405 ingest
   negative cases; project list stats; all trace filters (service, route, environment, status, min duration); trace
   detail hotspot order, 54.3% share, nested waterfall, sanitized attributes and zero leaked secrets; `?sort=total`;
   error trace with clamped self time and status messages; hotspots page sorting, route focus, empty state; retention
   endpoint auth and summary; seed + revoke-key CLI flow with a revoked key returning `401`.
6. `npm run retention` CLI ran against `.data/pulse-trace.db` and reported 0 expired / 0 capped (fresh traces).

No cloud credentials were used or required.

---

## Deviations from the brief / plan

Small, deliberate adjustments made while building:

- **Stack versions**: Next.js 16.5.3 (App Router, route handlers, server components, Turbopack build), React 19.3.1,
  TypeScript 5.9, ESLint 9 flat config, Vitest 5, `@libsql/client` 0.18. Node ≥ 22.12 is required (Vitest 5); verified on
  Node 24.22.3.
- **Schema additions**: `spans.status_message` (shown in span detail) and `spans.service_version` (migration 0002; shown
  in span detail) beyond the sketch; `spans.start_time_ms` is `NOT NULL`; added `traces_received` index for retention;
  `traces_trace` index on `(project_id, trace_id)` in addition to the primary key. Idempotency/replacement semantics are
  unchanged.
- **Ingest details**: spans over the 2,000 cap and malformed/duplicate-id spans are reported via `partialSuccess` rather
  than rejecting the whole request; truncation/redaction notes are logged server-side only. `bytesValue` attributes are
  omitted rather than stored. Legacy `instrumentationLibrarySpans`, numeric or string proto enums, and numeric
  timestamps are accepted. `http.method`/`http.status_code` legacy attribute names are accepted. Span events/links are
  not stored. `http.request.body.size` and similar body-token keys are dropped by the fail-safe body rule. URL-like
  attribute values also lose fragments/userinfo.
- **Service version** is extracted and stored per span (not per trace); the trace header shows root service and the
  span detail shows `service · v<version>`.
- **Rate limiting** is an in-memory fixed-window limiter per warm instance (default 120/min per key), aligned to minute
  boundaries; serverless hosts cannot enforce a global limit without another service (out of scope).
- **Viewer read auth** is a login form + HMAC-derived `HttpOnly` session cookie (30 days) rather than HTTP Basic or a
  Next.js middleware; pages are guarded in server components, and the viewer fails closed (login page explains the
  missing env var) when `PULSE_TRACE_READ_TOKEN` is unset. `Secure` is set when the request is HTTPS / behind an HTTPS
  proxy.
- **Trace list default range** is "All time" (the DB is already bounded by retention and the 20k cap) so raw pinned
  fixtures and older traces remain visible; hotspots default to 24 hours. Pages are 50 rows with prev/next.
- **Retention endpoint** accepts both `GET` (Vercel Cron) and `POST`, and accepts either `PULSE_TRACE_ADMIN_TOKEN` or
  `CRON_SECRET` as bearer; returns `503` when neither is configured. Per-project cap keeps newest traces by start time
  (tie-breakers: received_at, trace_id).
- **Hotspot aggregation**: trace summary counts and slowest traces are computed from the bounded latest-10k-trace sample
  in the window (not a separate unbounded query); figures show `+` and a notice when capped. Self-time percentages of
  a trace can exceed 100% for async/overlapping spans and the UI says so.
- **UI**: no chart library, custom CSS; waterfall rows are native `<details>` (works without JS except automatically
  opening a row when following a `#span-…` hotspot link); trace ID copy button uses the Clipboard API. A "recent ingest
  diagnostics" view was not built (optional in the plan).
- **Turso env aliases**: `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` are accepted as fallbacks for the `PULSE_TRACE_*`
  DB names, which matches the Turso Vercel integration.

Out of scope and untouched: gRPC/protobuf, logs/metrics, Prometheus, alerting, multi-tenant signup/orgs/users, billing,
tail sampling, collector fleet, and the `pulse-audit` repo.

---

## Project layout

```
trace/
├─ src/
│  ├─ app/
│  │  ├─ page.tsx                         project list (24h stats)
│  │  ├─ login/page.tsx                   shared read-token login
│  │  ├─ p/[slug]/page.tsx                trace list + filters
│  │  ├─ p/[slug]/traces/[traceId]/page.tsx   trace detail (hotspots + waterfall)
│  │  ├─ p/[slug]/hotspots/page.tsx       aggregate hotspots
│  │  ├─ v1/traces/route.ts               OTLP/HTTP JSON ingest endpoint
│  │  ├─ api/auth/{login,logout}/route.ts session cookie handlers
│  │  ├─ api/admin/retention/route.ts     admin retention endpoint (GET/POST)
│  │  ├─ layout.tsx, not-found.tsx, globals.css
│  ├─ components/                         server-rendered views + tiny client helpers
│  └─ lib/
│     ├─ otlp.ts, redact.ts, limits.ts    parser, 64-bit time, redaction, caps
│     ├─ ingest.ts, rate-limit.ts, http.ts   ingest handler, limiter, response helpers
│     ├─ db.ts, migrations.ts, config.ts  libSQL client, schema migrations, env config
│     ├─ projects.ts, keys.ts             seed/revoke logic, key generation + hashing
│     ├─ retention.ts                     retention logic + admin handler
│     ├─ queries.ts, aggregate.ts         viewer queries, percentiles, ranking, waterfall
│     ├─ viewer-auth.ts, viewer-session.ts read-token session, page guard
│     └─ format.ts, ranges.ts, params.ts, attributes.ts, load-env.ts, types.ts, time.ts
├─ scripts/                               migrate, seed-project, revoke-key, retention,
│                                         post-fixture.ts/.sh/.ps1
├─ fixtures/sample-otlp.json              3 traces / 22 spans sample export
├─ tests/                                 Vitest unit, integration, SSR render tests
├─ docs/                                  pulse-trace-plan.md, api-traces.md
├─ vercel.json                            Vercel Cron for /api/admin/retention
├─ .env.example
└─ README.md

(repo root) .github/workflows/trace-retention.yml   optional scheduled retention
```
