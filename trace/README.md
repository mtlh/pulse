# pulse-trace (Rust)

A small, free-tier **OTLP/HTTP JSON trace sink**:

- **Rust Cloudflare Worker** (WASM) receives `POST /v1/traces` — no frontend, ingest + health + admin API only.
- **One Turso/libSQL database per project** (`olantis-trace`, `quartu-trace`, `portfolio-v2-trace`, …) holds that project's traces as **one row per trace** with all normalized spans in a JSON blob (`traces.spans_json`).
- **Cloudflare KV** is the control-plane registry: ingest key hashes → projects, and project slug → Turso URL + token.
- A **separate Rust CLI (`pt`)** registers projects, mints/revokes ingest keys, runs retention and posts a test fixture.

The previous Next.js viewer app was removed. There is no web UI; read traces with `pt traces list`, `pt traces show`, and `pt traces summary` (or the admin read API).

```
app (OTel SDK, OTLP/HTTP JSON)
   │ POST /v1/traces  Authorization: Bearer ptk_…
   ▼
Rust Worker (workers-rs → WASM)
   │ 1. SHA-256(key) → KV `key:<hash>` → project slug  (fresh every request)
   │ 2. KV `project:<slug>` → { db_url, db_token }    (30 s bounded isolate cache)
   │ 3. parse / cap / redact / self-time  (pulse-trace-core, env-tunable span cap)
   │ 4. one Hrana batch (BEGIN … COMMIT/ROLLBACK) over HTTPS fetch
   ▼
Turso DB per project (e.g. olantis-trace)
   traces: one row per trace, spans_json = { version: 1, spans: [...] }

pt CLI ──► /admin/v1/* (Bearer admin token) ──► KV registry / Turso DBs
```

## Workspace layout

```
trace/
├─ Cargo.toml                       workspace: core, worker, cli
├─ crates/
│  ├─ core/                         pure, wasm-friendly logic (no I/O)
│  │  └─ src/{otlp,redact,time,key,store,limits}.rs
│  ├─ worker/                       Cloudflare Worker (cdylib → WASM)
│  │  ├─ wrangler.toml
│  │  └─ src/{lib,registry,turso,util}.rs
│  └─ cli/                          `pt` binary (clap + ureq)
│     └─ src/{main,client,fixture}.rs
├─ fixtures/sample-otlp.json        3 traces / 22 spans sample export
└─ .github/workflows/retention.yml  optional daily retention via GitHub Actions
```

## Ingest contract — `POST /v1/traces`

Same behaviour as the previous implementation (the TypeScript tests were ported into `pulse-trace-core`):

- **Auth:** `Authorization: Bearer ptk_…`. SHA-256 of the key is looked up in KV (`key:<sha256>`); only active keys are accepted. The project comes from the key, never from the payload.
- **Content-Type:** `application/json` only (parameters like `; charset=utf-8` allowed). Protobuf/gRPC/missing → `415` with a hint to set `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`.
- **Body:** ≤ 1 MiB (`413`), optionally `Content-Encoding: gzip` (decompressed with the same cap). Invalid UTF-8 / malformed JSON / non-OTLP payload → `400`.
- **Rate limit:** best-effort fixed 1-minute window per key per warm isolate, default 120/min (`PULSE_TRACE_RATE_LIMIT_PER_MINUTE`), `429` with `Retry-After`.
- **Limits:** hard ceiling 2,000 spans/request. The Worker defaults to a **512-span** request cap (`PULSE_TRACE_MAX_SPANS_PER_REQUEST`; valid positive values are clamped to 2,000, and unset/0/invalid values use the 512 default). Spans over the active cap are rejected via `partialSuccess` exactly as before. Because every trace needs at least one span, the cap also bounds trace count and Turso pipeline size; other limits are 32 attributes/span, 512-char values, 128-char keys, 256-char span names, 512-char status message, 128-char route, 64-char service version.
- **Redaction (fail-safe denylist, not an allowlist):** drops authorization/cookie/password/secret/token/API-key/credential/JWT/bearer/CSRF/session/private-key/signature/connection-string-like keys, request/response bodies & payloads, SQL/DB statements and parameters; strips userinfo/query/fragment from URL-like attributes; `bytesValue` → `[bytes omitted]`. Custom attributes (e.g. `user.email`) are still stored unless the app removes them.
- **Normalisation:** 64-bit nanosecond timestamps parsed in `u128`; duration keeps microsecond precision; root = span without parent preferring earliest `server` span (falls back to earliest orphan/server span); self time = `max(0, duration − Σ direct child durations)`; trace window = min start → max end.
- **Storage:** one `INSERT … ON CONFLICT(trace_id) DO UPDATE` per trace inside a single Turso transaction, so exporter retries and re-exports replace that trace instead of duplicating it. This write is synchronous (the Worker returns `200` only after Turso commits); see [docs/ingest-write-path.md](docs/ingest-write-path.md) for the latency measurements, rejected buffering approach and future queue/Durable Object options.
- **Responses:** `200 {}`; `200 {"partialSuccess":{"rejectedSpans":n,"errorMessage":"…"}}`; `401` missing/invalid/revoked key; `400` bad body; `405` non-POST; `413`; `415`; `429`; `500` storage failure.

Only OTLP **traces** are accepted (no logs/metrics endpoints, no gRPC).

## Per-project database schema (Turso)

`pt projects add <slug> …` initialises it automatically (all statements idempotent):

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS traces (
  trace_id TEXT PRIMARY KEY,          -- 32 lowercase hex
  received_day INTEGER NOT NULL,      -- floor(received_at / 86_400_000), UTC day
  service_name TEXT NOT NULL,         -- root span's resource service.name
  root_name TEXT NOT NULL,
  http_method TEXT,
  http_route TEXT,
  status_code INTEGER,
  environment TEXT,
  start_time_ms INTEGER NOT NULL,     -- trace window start (min span start)
  duration_ms REAL NOT NULL,          -- max end − min start
  span_count INTEGER NOT NULL,
  error_count INTEGER NOT NULL DEFAULT 0,
  received_at INTEGER NOT NULL,       -- server ms at ingest
  spans_json TEXT NOT NULL            -- { version: 1, spans: [...] } (or truncated: true)
);
CREATE INDEX IF NOT EXISTS traces_received_day ON traces (received_day);
```

`spans_json` holds the normalised spans in payload order:

```json
{
  "version": 1,
  "spans": [{
    "trace_id": "…", "span_id": "…", "parent_span_id": null,
    "service_name": "olantis", "service_version": "1.4.2", "environment": "production",
    "name": "db.query items", "kind": "client",
    "start_time_ms": 1797539400000, "duration_ms": 118.6, "self_time_ms": 118.6,
    "status": "unset", "status_message": null,
    "attributes": { "http.request.method": "GET", "http.route": "/api/items" }
  }]
}
```

If a trace's serialised blob would exceed 1.5 MB (keeps rows within D1/Turso row limits), only the slowest spans are stored and the blob carries `"truncated": true, "omitted_spans": n`; `span_count` still records the real total and a note is logged.

### Why one row per trace?

Turso Free counts **rows written** (10M/month, org-wide, blocks when exceeded). Inserting one row per span with indexes costs several row writes per span; one row per trace costs ~2–3 row writes per trace (row + PK + `received_day` index). At 15 spans/trace that is roughly **20× more spans per month** for the same quota. Reads are CLI-side, so there is no need for per-span SQL tables.

## Control plane (Cloudflare KV `REGISTRY`)

| KV key | Value |
| --- | --- |
| `project:<slug>` | `{ id, slug, name, db_url, db_token, created_at }` |
| `key:<sha256>` | `{ id, project: "<slug>", key_prefix: "ptk_…", hash, created_at, revoked_at }` |

The Turso DB token is stored in KV (not in Worker secrets) so projects can be added dynamically; it is never returned by the admin API. KV writes happen only on project/key changes. KV is eventually consistent, so key revocation can take up to ~60 s to apply on every edge isolate.

Ingest caches each `project:<slug>` record in memory per isolate for **30 s** (bounded to 256 entries) to avoid a second sequential KV read on every request. Warm-isolate ingests therefore do **one** KV read (`key:<sha256>`) instead of two, doubling the Free-tier KV read ceiling from ~50k to ~100k requests/day (cold/expired requests still do two reads). Admin project registration/update invalidates that slug in the handling isolate; other isolates may serve the previous DB URL/token for at most 30 s (within KV's existing eventual-consistency window). Key records are **never** cached: every ingest re-reads `key:<sha256>` and checks `revoked_at`, so revocation is bounded only by KV's existing propagation (~60 s), not by the project cache. Cached tokens live only in isolate memory and are never logged.

## Admin API (Bearer `PULSE_TRACE_ADMIN_TOKEN`)

| Method & path | Purpose |
| --- | --- |
| `GET /healthz` | Liveness (no auth) |
| `POST /v1/traces` | OTLP ingest (project key) |
| `GET /admin/v1/projects` | List projects (no DB tokens) |
| `POST /admin/v1/projects` | Register/update `{ id?, slug, name?, db_url, db_token, created_at? }`; runs schema init against Turso first (returns `502` if the DB is unreachable) |
| `GET /admin/v1/projects/<slug>/keys` | List key prefixes and revocation state |
| `POST /admin/v1/projects/<slug>/keys` | Store a key generated by the CLI `{ id, prefix, hash, created_at? }` |
| `POST /admin/v1/projects/<slug>/keys/<prefix>/revoke` | Revoke active keys with that display prefix |
| `GET /admin/v1/projects/<slug>/traces` | Query stored traces newest-first: optional `route`, `environment`, `errors=1`, `since_ms`, `min_duration_ms`, `include_spans=1`, `limit` (1-1000, default 200); DB token stays server-side |
| `GET /admin/v1/projects/<slug>/traces/<trace_id>` | Fetch one stored trace with its `spans` blob (hotspots/waterfall data) |
| `POST /admin/v1/retention` | `{ days?: 14, max_traces?: 20000 }` — deletes old traces and trims each project DB to the newest N traces |

Admin requests return `503` when `PULSE_TRACE_ADMIN_TOKEN` is unset and `401` for missing/wrong tokens.

## CLI (`pt`)

Build/install:

```bash
cargo install --path crates/cli      # installs `pt`
# or: cargo run -p pulse-trace-cli -- <args>
```

Environment:

```bash
export PULSE_TRACE_URL="https://pulse-trace.<your-subdomain>.workers.dev"
export PULSE_TRACE_ADMIN_TOKEN="<same as Worker secret>"

# Only needed for the one-command `pt setup project` flow (Turso Platform API):
# create once with `turso auth api-tokens mint pulse-trace-setup` (or the Turso dashboard)
export TURSO_API_TOKEN="<turso-platform-api-token>"
```

### Guided setup (recommended)

Deploying the Worker does **not** create any databases. Register each project on demand with the CLI:

```bash
# 1. Verify Worker reachability, admin token and Turso Platform API access
pt setup check

# 2. One command per project:
pt setup project olantis --name "Olantis" --fixture
```

`pt setup project <slug>` prints numbered steps and does everything:

1. checks Worker health (`GET /healthz`);
2. checks the admin token and whether the project already exists (re-running updates it);
3. resolves the Turso organization (`--org` / `TURSO_ORG`; auto-picked when the token has one org) and database group (`--group`; defaults to `default` or the only group);
4. creates the Turso database `<slug>-trace` in that group (or reuses it if it already exists; override with `--db-name`);
5. mints a database auth token for it;
6. registers `{ slug, name, db_url, db_token }` with the Worker, which initialises the `traces` schema in that database;
7. generates a fresh ingest key locally, stores its hash in KV, and prints the plaintext key + ready-to-paste exporter env block (shown once);
8. with `--fixture`, posts the 3-trace sample payload to `/v1/traces` to confirm ingest end-to-end.

Optional flags: `--org <slug>`, `--group <name>`, `--db-name <name>`, `--name "<display name>"`, `--turso-token <token>`.

### Manual flow (existing Turso database, or no Platform API token)

If you prefer to create the Turso database yourself (Turso CLI/dashboard) or don't have a Platform API token:

```bash
turso db create olantis-trace
turso db show olantis-trace --url           # libsql://olantis-trace-<org>.turso.io
turso db tokens create olantis-trace        # DB auth token

pt projects add olantis --name "Olantis" \
  --db-url "libsql://olantis-trace-<org>.turso.io" \
  --db-token "<turso-db-token>"
pt keys create olantis                      # prints the ingest key + exporter env once

# Other commands
pt projects list
pt keys list olantis
pt keys revoke olantis ptk_xxxxxxxx
pt fixture post --key "ptk_…" --raw         # pinned fixture timestamps (default shifts to now)
pt retention run --days 14 --max-traces 20000
pt health
```

`pt keys create` prints ready-to-use exporter environment lines for the app. Keys are generated locally (`ptk_` + 24 random bytes base64url); the Worker never sees the plaintext key.

### Reading traces (insights)

The read commands use the same admin URL/token and never need the project's Turso database token:

```bash
pt traces list olantis                       # newest-first trace table
pt traces list olantis --since 24h --route /api/items --errors --limit 50
pt traces show olantis <trace-id> --attrs    # hotspot ranking + waterfall + stored attributes
pt traces summary olantis --since 7d --top 20
pt traces summary olantis --json             # machine-readable aggregate summary
```

`pt traces summary` reports trace/span totals, error rate, duration percentiles (nearest-rank), total self time, overlapping-child notes, top operations by summed self time (counts, traces, p50/p95 duration, error rate), per-route and per-service breakdowns, and the slowest traces. It samples at most `--limit` traces (default 500, max 1000); when the limit is reached it prints a bounded-sample note, so narrow with `--since`, `--route`, `--environment`, or `--limit`.

## Deploying the Worker (Cloudflare Workers Free)

Requirements: Rust stable with the `wasm32-unknown-unknown` target (see `rust-toolchain.toml`), Node.js for Wrangler, and `worker-build`:

```bash
rustup target add wasm32-unknown-unknown
cargo install worker-build          # provides the build command in wrangler.toml
npm install                        # or use npx wrangler
```

1. **Create the KV namespace** and put its id in `crates/worker/wrangler.toml`:
   ```bash
   cd crates/worker
   npx wrangler kv namespace create REGISTRY
   ```
2. **Set the admin secret** (and optional vars in `wrangler.toml` / dashboard):
   ```bash
   npx wrangler secret put PULSE_TRACE_ADMIN_TOKEN
   ```
   Optional Worker vars:

   | Var | Default | Notes |
   | --- | --- | --- |
   | `PULSE_TRACE_RATE_LIMIT_PER_MINUTE` | `120` | Best-effort per key per isolate; `0` disables |
   | `PULSE_TRACE_MAX_TRACES_PER_PROJECT` | `20000` | Default retention cap |
   | `PULSE_TRACE_MAX_SPANS_PER_REQUEST` | `512` | Request span cap; positive values clamp to the hard 2000 ceiling, unset/0/invalid uses 512. Set `128` on Workers Free to stay under 10 ms parse CPU. Spans over the cap are rejected via `partialSuccess`. |
3. **Deploy** from `crates/worker/`:
   ```bash
   npx wrangler deploy
   ```
   Wrangler runs `worker-build --release` (Rust → WASM + JS shim) and uploads the Worker.
4. **Deployment creates no project databases.** Register each project on demand with `pt setup project <slug> --fixture` (creates `<slug>-trace` on Turso and initialises its schema) — see [Guided setup](#guided-setup-recommended). The free plan allows 100 databases; quota is pooled per organisation, not per database.
5. **Smoke test**: `pt health`, then `pt fixture post --key ptk_…` (or rely on `--fixture` during setup).

Local development: `cargo test -p pulse-trace-core -p pulse-trace-cli` runs the parser, redaction, SQL/retention (against in-memory SQLite) and CLI tests. `cargo check -p pulse-trace-worker --target wasm32-unknown-unknown` type-checks the Worker. `crates/worker/.dev.vars.example` shows local Worker vars for `wrangler dev` (it still needs a `REGISTRY` KV namespace and real/seeded KV entries).

### Free-tier maths (December 2026)

| Resource | Limit | Notes |
| --- | --- | --- |
| Workers requests | 100,000/day | OTel batching makes this a non-issue |
| Workers CPU | 10 ms/invocation | Parsing/gzip only; KV/Turso I/O wait is not CPU. On Free, keep exporter batches at **64–128 spans** (measured parse CPU on local workerd: ~10–12 ms at 256 spans, ~15–20 ms at 512, ~31–40 ms at 1 MB / 2000 spans). The Worker's default 512-span cap is a guardrail; set `PULSE_TRACE_MAX_SPANS_PER_REQUEST=128` on Free for extra protection |
| Workers memory / subrequests | 128 MB / 50 per request | 1 KV read for auth + 1 Turso fetch on a warm isolate; cold/expired project cache adds 1 KV read. A 1000-trace request used to build a ~2.3 MB pipeline body; the 512-span default bounds trace count/pipeline size |
| Workers KV | 100k reads/day, 1k writes/day | Warm-isolate ingest uses 1 read/request (`key:<sha256>`) instead of 2 (project records cached 30 s, max 256 entries per isolate); revocation is eventually consistent (~60 s) and key records are never cached |
| Turso databases | 100 | One per project (`<slug>-trace`) |
| Turso storage | 5 GB total | A trace blob is typically a few KB |
| Turso rows read | 500M/month | Only CLI/retention reads |
| Turso rows written | 10M/month, org-wide | ~2–3 per trace upsert + deletes from retention; splitting DBs does **not** multiply the quota |

If any Turso metric is exceeded, the Free plan blocks all databases until the next month / upgrade (Developer is $4.99+/mo with 25M rows written). Workers Paid ($5/mo) raises CPU to 30M CPU-ms/mo and removes the 10 ms per-request ceiling if you want larger batches (you can raise `PULSE_TRACE_MAX_SPANS_PER_REQUEST` up to 2000).

**Retention:** run `pt retention run` (or the included GitHub Action `.github/workflows/retention.yml`, which runs daily at 03:15 UTC) — age cutoff (`received_day < today − 14 days`) plus the newest-20,000-traces-per-project cap. Deletes count as rows written too.

## Instrumenting an app

Use the same project/key for all instances of one app and separate environments with `deployment.environment`.

```bash
OTEL_SERVICE_NAME=olantis
OTEL_RESOURCE_ATTRIBUTES=deployment.environment=production,service.version=1.4.2
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://pulse-trace.<subdomain>.workers.dev/v1/traces
OTEL_EXPORTER_OTLP_PROTOCOL=http/json
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer <project-ingest-key>
# Optional but useful for Workers Free CPU / bandwidth:
OTEL_EXPORTER_OTLP_COMPRESSION=gzip
# 64-128 spans fits Workers Free 10 ms CPU (256+ can exceed it); raise to 512+
# only on Workers Paid, and match with PULSE_TRACE_MAX_SPANS_PER_REQUEST (max 2000).
OTEL_BSP_MAX_EXPORT_BATCH_SIZE=128
OTEL_BSP_SCHEDULE_DELAY=5000
OTEL_BSP_MAX_QUEUE_SIZE=2048
OTEL_TRACES_SAMPLER=parentbased_traceidratio
OTEL_TRACES_SAMPLER_ARG=1.0
```

- `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` is **required** (the Worker returns `415` otherwise).
- For Next.js (Node runtime), create `instrumentation.ts` with `NodeSDK` + `getNodeAutoInstrumentations` + `OTLPTraceExporter`; skip edge routes (they cannot run Node auto-instrumentation) or emit manual spans. For plain Node, load an `instrumentation.mjs` via `node --import ./instrumentation.mjs`.
- Verify server spans carry `http.route`; it is used for the trace row's route metadata. Custom attributes such as `user.email` are **not** on the denylist — redact them in the app if needed.
- Start with sampler `1.0` for low-traffic apps; lower it if Turso rows written or storage grows too fast.

## Security notes

- The Worker has no public read API and no frontend; only ingest (project key) and admin (admin token) routes exist.
- Ingest keys are stored as SHA-256 hashes in KV; the plaintext is printed once by the CLI.
- Viewer/read-token sessions from the old Next.js app no longer exist.
- Turso DB tokens are stored in KV and sent only as `Authorization: Bearer` to the project's Turso endpoint; admin responses omit them.
- Worker logs include project slugs, trace/span counts and error messages, never ingest keys or DB tokens.
- Redaction is a fail-safe denylist, not a guarantee — review what your app emits.
