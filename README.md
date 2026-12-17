# Pulse

Pulse is a monorepo with two independent top-level projects. Each has its own `package.json`,
lockfile, configuration and tests; run its commands from its own directory.

| Project | What it is | Docs |
| --- | --- | --- |
| [`audit/`](audit/) | `@mtlh/pulse-audit` — performance, accessibility and page-weight budgets that survive CI. One config, one `npx` command, one self-contained offline report; no server, account or database. | [audit/README.md](audit/README.md) |
| [`trace/`](trace/) | `pulse-trace` — a personal OTLP/HTTP JSON trace sink and hotspot-first viewer on Turso/libSQL. Next.js app with private viewer, ingest keys, caps/redaction and retention. | [trace/README.md](trace/README.md) |

## Quick start

```bash
# Audit (published package)
npx @mtlh/pulse-audit@0.4.0 init --from https://example.com
npx @mtlh/pulse-audit@0.4.0 audit

# Audit (from source)
cd audit
npm ci
npm run dev -- audit

# Trace (from source)
cd trace
npm ci
npm run dev
```

## Repository layout

```
.
├─ audit/                 @mtlh/pulse-audit (CI audit CLI + reports)
├─ trace/                 pulse-trace (OTLP trace sink + hotspot viewer)
├─ assets/                shared repo assets
└─ .github/workflows/     CI (audit + trace), npm release (audit), trace retention cron
```

## Continuous integration

- `.github/workflows/ci.yml` runs the `audit` checks (format, lint, typecheck, unit tests, e2e,
  CLI performance self-audit) and the `trace` checks (lint, typecheck, unit/integration tests,
  production build).
- `.github/workflows/release.yml` publishes `@mtlh/pulse-audit` from `audit/` when its
  `package.json` version is not yet on npm, then tags and creates the GitHub release.
- `.github/workflows/trace-retention.yml` optionally calls the deployed trace retention
  endpoint daily (alternative to Vercel Cron).
