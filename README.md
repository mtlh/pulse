# Pulse

Pulse is a monorepo with two independent top-level projects. Each has its own manifest,
lockfile, configuration and tests; run its commands from its own directory.

| Project | What it is | Docs |
| --- | --- | --- |
| [`audit/`](audit/) | `@mtlh/pulse-audit` — performance, accessibility and page-weight budgets that survive CI. One config, one `npx` command, one self-contained offline report; no server, account or database. | [audit/README.md](audit/README.md) |
| [`trace/`](trace/) | `pulse-trace` — a personal OTLP/HTTP JSON trace sink: a Rust Cloudflare Worker, one Turso/libSQL database per project (`<slug>-trace`, trace-blob rows), a KV registry, and a separate `pt` CLI for project setup, ingest keys and retention. No frontend. | [trace/README.md](trace/README.md) |

## Quick start

```bash
# Audit (published package)
npx @mtlh/pulse-audit@0.4.0 init --from https://example.com
npx @mtlh/pulse-audit@0.4.0 audit

# Audit (from source)
cd audit
npm ci
npm run dev -- audit

# Trace (from source, Rust workspace: core + Cloudflare Worker + pt CLI)
cd trace
cargo test -p pulse-trace-core -p pulse-trace-cli
cargo check -p pulse-trace-worker --target wasm32-unknown-unknown
# Deploy: cd crates/worker && npx wrangler deploy (see trace/README.md)
```

## Repository layout

```
.
├─ audit/                 @mtlh/pulse-audit (CI audit CLI + reports)
├─ trace/                 pulse-trace (Rust Worker + core + pt CLI)
├─ assets/                shared repo assets
└─ .github/workflows/     CI (audit + trace), npm release (audit), trace retention cron
```

## Continuous integration

- `.github/workflows/ci.yml` runs the `audit` checks (format, lint, typecheck, unit tests, e2e,
  CLI performance self-audit) and the `trace` checks (Rust fmt, core/CLI tests, Worker wasm
  type-check).
- `.github/workflows/release.yml` publishes `@mtlh/pulse-audit` from `audit/` when its
  `package.json` version is not yet on npm, then tags and creates the GitHub release.
- `.github/workflows/trace-retention.yml` optionally calls the deployed Worker's
  `/admin/v1/retention` endpoint daily to prune old/over-cap traces.
