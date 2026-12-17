# API traces and hotspot views: is it worth it?

Status: superseded proposal, 2026-12-17. No code; kept for reference only.

> **Repo note:** this page was copied from the `pulse-audit` docs as background for the
> superseded `Server-Timing` fallback. `pulse-trace` does not implement anything here.

> **Update (2026-12-17):** the preferred direction after review is a separate project,
> [`pulse-trace`](pulse-trace-plan.md) - an OTLP trace sink on Turso with a hotspot-first
> viewer - rather than embedding trace capture in `pulse-audit`. This page is kept as the
> zero-infrastructure fallback (apps that will never run an OpenTelemetry SDK) and is not
> planned for implementation while `pulse-trace` is being built.

## Short answer

**Worth doing, in a narrow form.** Capture the server-reported stage timings that an audited
API already can return in the standard `Server-Timing` response header, show them as a ranked
"where the time went" breakdown (hotspot table) in the API section of the report, and allow
per-stage budgets. The cost in each audited codebase is one small helper or middleware that
sets a response header. No collector, no SDK, no trace-id correlation and no change to how
Pulse launches the app.

**Not worth doing:** a flame graph, CPU profiler or full OpenTelemetry span viewer inside
Pulse. Function-level hotspots need runtime-specific profiling and an interactive UI, which
breaks Pulse's contract (one self-contained offline HTML report with no JavaScript, app-agnostic
targets) and duplicates the APM/profiler tools consumers already have.

**If no consumer will add the middleware, do not build it.** Everything Pulse can observe from
outside an API without touching its code (DNS, TCP, TLS, TTFB, body download) is close to zero
against the localhost CI server that the baseline/PR comparison runs on (`--base-url` +
`--start`, see [ci.md](ci.md)). Client-side phase timing cannot say where time went inside an
API and would only add noise and config surface.

## What "hotspot" can mean for an API call

A single HTTP request from outside is a black box with two observable edges: when response
headers arrive (TTFB) and when the body ends (duration). "Hotspot style" usually means one of
four deeper views:

| Layer               | What you see                                                    | Where it comes from                         | Codebase change                    | Verdict                                                                             |
| ------------------- | --------------------------------------------------------------- | ------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------- |
| Wire / HTTP client  | DNS, connect, TLS, request write, TTFB, body download           | Node `fetch` / undici diagnostics           | none                               | Skip. Near-zero on localhost CI and says nothing about server hotspots              |
| Server phases       | Named timings: `auth`, `db`, `cache`, `upstream`, `render`      | `Server-Timing` response header             | one middleware / helper per app    | **Do this.** Cheap, standard, comparable in CI, gateable per stage                  |
| Span tree           | Nested parent/child spans across handlers, queries and services | OpenTelemetry SDK + exporter/collector      | SDK + collector + correlation id   | Defer. Needs infrastructure and an interactive viewer; overlaps existing APM tools  |
| CPU profile / flame | Function-level self time and call stacks                        | V8 `--cpu-prof`/inspector, `py-spy`, `perf` | process control + runtime-specific | Not Pulse's job. Use a profiler or DevTools when function-level hotspots are needed |

Note the terminology gap: developers often say "trace" when they mean a flame graph, but a
trace emitted by application code is normally a tree of timed spans or a flat list of named
durations. It tells you **which phase or operation is hot**, not which function is slow. If the
consumer truly needs function-level hotspots, the answer is a profiler, not this feature.

What exists today:

- `api` targets (`src/api.ts`) measure TTFB, total duration, response bytes and status with
  Node `fetch`, take median of N runs, and compare a baseline keyed `api::METHOD::url`. The
  report's API section (`src/reporters/html.ts`) shows checks and run spread only.
- Page targets run Lighthouse, which collects a full Chrome trace internally; Pulse does not
  parse or render it, and it describes browser main-thread work, not server code.
- CI already audits the branch's own production build on a local server (`docs/ci.md`), so
  server-emitted timings measured there compare the same code in the same environment on both
  sides of the baseline. That is exactly the property a stage-level regression gate needs.

## Why `Server-Timing`

`Server-Timing` is an HTTP response header standard (W3C Server Timing):

```
Server-Timing: auth;dur=4.1, db;dur=53.2;desc="items query", render;dur=12.7
```

- It rides on the exact response Pulse measures, so no trace IDs, clock sync, collector or
  exporter are needed, and correlation cannot drift across runs.
- It is language- and framework-agnostic: Node, Python, Go, Rust, .NET and others can all set a
  response header. `--base-url` origin rewriting, `--start`/`--wait-for` servers and
  `kind: "api"` actions all work unchanged because the header comes back with the response.
- Browsers already surface it in DevTools (Timing tab) when `Timing-Allow-Origin` is set, and
  developers can check it locally with `curl -i`. It is a normal part of the app's HTTP
  surface, not a Pulse-only protocol.
- It is flat (no parent/child links and no start offsets), which is enough for a ranked list of
  stages by median duration. It is **not** enough for a true timeline/waterfall; the report must
  draw ranked bars, not invent sequential offsets.

Limits to keep honest: timings are self-reported by the app (useful for regression and
diagnosis, not proof), proxies/CDNs may strip the header, reused names need a defined
aggregation rule, and every name/description lands in the report and baseline so it must be
bounded and escaped.

## Proposed feature

Two increments, each a focused PR. Increment 1 is useful on its own.

### Increment 1: visibility (capture and report)

Opt in per API target (and therefore also per `kind: "api"` action, which resolves into the
same target shape):

```json
{
  "api": [
    {
      "url": "https://api.example.com/v1/items",
      "runs": 3,
      "trace": { "format": "server-timing" },
      "budgets": {
        "ttfb": { "max": "300ms", "regression": 20 },
        "duration": { "max": "800ms", "regression": 20 }
      }
    }
  ]
}
```

- `trace.format` is explicit and mirrors `probe[].trace.format` (`src/types.ts`), leaving room
  for another format later without migrating existing configs.
- Capture in `src/api.ts` (`measureOnce`): read `response.headers.get('server-timing')` per run
  (Node joins repeated headers with commas), parse standard entries with `dur` in milliseconds.
  Entries without a finite non-negative `dur` are ignored; `desc` is kept as optional display
  text. Names are case-sensitive and kept verbatim.
- Bounded parsing: cap entries per response (32) and header size (8 KiB); ignore extra entries
  and record a truncation note. Duplicate names in one response are summed per run (for
  example a handler that times three `db` calls reports one `db` total); the first non-empty
  `desc` wins. Document both rules.
- Aggregation: keep a per-run stage map in `ApiResult.trace.samples`, publish the median per
  stage in `ApiResult.trace.metrics` plus optional `desc` and `missingRuns`. Stage medians follow
  the same median-of-N semantics as TTFB and duration. A stage missing from some runs is
  reported with its present-run count rather than treated as `0`.
- Missing data fails closed, matching probes and actions: once `trace` is configured, an API
  target that returns no parseable `dur` entries produces an `apiTrace` check with a diagnosis
  (middleware not present in this build, header set after headers were flushed, proxy stripped
  it) instead of silently rendering nothing. If a future consumer needs header presence to be
  informational only, add an explicit option rather than weakening the default.
- Reporting:
  - HTML (`renderApiEntry` in `src/reporters/html.ts`): a static "Server timing" table inside
    the API card, sorted by median duration (hottest first): stage name, optional description,
    median, min/median/max spread, and a CSS bar proportional to the slowest stage. No
    JavaScript, all names and descriptions HTML-escaped, bounded entry count so the single
    offline report stays small.
  - Terminal (`src/reporters/terminal.ts`): compact lines under the API entry (for example
    `server-timing: db 53.2ms, render 12.7ms`).
  - Markdown summary (`src/reporters/summary.ts`): top stages only, or only budgeted stages,
    so the PR summary stays skimmable.
  - JSON report: include the `trace` object; bump `REPORT_VERSION` (currently `6` in
    `src/report.ts`) to `7`. The baseline file stays version 3: the field is additive, and
    `normalizeApiResult` in `src/baseline.ts` validates `trace.metrics` as finite numbers so a
    malformed baseline still fails loudly.
- Unchanged: `--base-url` canonical URL/key behaviour (`src/cli-main.ts` rewrites the fetch URL
  and restores the canonical URL on the result), `--require-baseline` comparability rules,
  `--fast` (API targets are not part of it), and all existing API checks.

### Increment 2: gate stages

Add per-stage budgets under `trace`, using the free-form shape already used for generic action
budgets (`actionBudgets`, `ActionBudgetRule` in `src/types.ts`) because stage names are
consumer-defined and `ApiBudgetSet` is a fixed three-key schema:

```json
"trace": {
  "format": "server-timing",
  "budgets": {
    "db": { "max": "150ms", "regression": 20, "severity": "warn", "label": "Database" },
    "render": { "max": "80ms", "regression": 20, "label": "SSR render" }
  }
}
```

- Each stage budget produces a check with metric id `trace:<name>` and label
  `rule.label ?? name`, evaluated by the existing `evaluateBudget` in `src/compare.ts` so
  `max`, `regression`, `severity`, strict mode, ratchet semantics and formatting behave
  identically to every other budget. Default severity is `warn` (server stage timings are
  noisier than byte metrics); a consumer opts into `error` explicitly.
- A budgeted stage that the current run never measured fails as `no data` with the diagnosis,
  reusing the `missingDataCheck` / `dataPresenceCheck` pattern from `compareActionResult`.
- Baseline comparison uses the stage median stored in `baseline.apiResults[key].trace.metrics`.
  An old baseline without trace data, or without that stage, simply leaves regression
  unevaluated and enforces `max` only, as any missing baseline metric already does. New or
  renamed stages do not invalidate the rest of the baseline; the next `main` baseline capture
  seeds them.
- If the app removes a stage that is still budgeted, the check fails as missing data until the
  config is updated, which is the correct signal that the instrumentation and config drifted.

## Introducing it into codebases

This is the only part that touches consumer repositories. Keep it tiny and boring.

### What to instrument

Emit a handful of stable, action-oriented names for work you would actually fix: for example
`auth`, `db`, `cache`, `upstream`, `render`/`serialize`. Rules:

- **Stable names** - they become budget keys and baseline fields. No request ids, SQL, URLs or
  other high-cardinality values in names or descriptions. Put static human wording in `desc`.
- **No secrets or personal data** - the header is copied into the report and baseline artifacts.
- **Monotonic clock and full async cost** - measure with `performance.now()` (or the language
  equivalent) around awaited work, and set the header before the response headers are flushed.
  Streaming responses must set it before the first chunk, so work that finishes during
  streaming cannot be added afterwards.
- **Always on in every build** - a few dozen bytes of header are cheaper than the mismatch of
  instrumenting `main` but not the PR build (or vice versa). There is no env flag to forget.
- **Preserve through the proxy** - verify the header survives the production server/CDN path
  used by `--base-url` in CI. Local `vite preview`/`next start` serves it untouched.

Sketch of the application-side helper (framework-agnostic in shape; adapt to Express, Fastify,
Next route handlers, Hono, an ASGI middleware, an axum layer, and so on):

```ts
const stages: { name: string; ms: number; desc?: string }[] = [];
async function timed<T>(name: string, work: () => Promise<T> | T, desc?: string): Promise<T> {
  const started = performance.now();
  try {
    return await work();
  } finally {
    stages.push({ name, ms: performance.now() - started, desc });
  }
}

// In the handler, before sending the response:
const timing = stages.map((s) => `${s.name};dur=${s.ms.toFixed(1)}`).join(', ');
response.setHeader('Server-Timing', timing);
```

An existing `server-timing` middleware package can do the header formatting if preferred; the
contract Pulse reads is only the standard header.

### Rollout per codebase (PortfolioV2, olantis, quartu)

1. Add the helper/middleware to the API endpoints already listed in `.pulse.json`.
2. Verify locally with `curl -i <url>` and confirm the header is present in the production build.
3. Add `"trace": { "format": "server-timing" }` to those API targets, with no stage budgets
   yet; run `pulse audit` and check the report's stage table and spreads.
4. Merge the middleware to the default branch, then re-run the `main` baseline workflow so the
   stored baseline includes stage medians (see [ci.md](ci.md)).
5. After a few runs, add `warn` budgets only for stages whose spread is stable, with tolerance
   above observed run-to-run spread. Promote to `error` only once they are proven flake-free in
   CI.

## Implementation map

| Area                   | Files                                                                                                                                                            | Work                                                                                                                                                   | Size |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| Server-Timing parser   | new `src/util/server-timing.ts`                                                                                                                                  | Quoted `desc` with commas, whitespace/case, multiple entries, invalid/missing `dur`, duplicate sum, caps; exported for unit tests and library callers  | S    |
| Types and schema       | `src/types.ts`, `src/config-schema.ts`, `src/config.ts`                                                                                                          | `trace` on API targets, API actions and resolved targets; `ServerTimingTraceConfig` + free-form trace budgets; result/report types                     | S    |
| Runner                 | `src/api.ts`                                                                                                                                                     | Read header per run, parse, keep per-run stage samples, aggregate medians/spread, missing-data diagnosis                                               | S    |
| Compare and report     | `src/compare.ts`, `src/report.ts`, `src/reporters/{html,terminal,summary,spread}.ts`                                                                             | `apiTrace` presence check, stage budget checks, rendering, escaping, report schema bump                                                                | M    |
| Baseline               | `src/baseline.ts`                                                                                                                                                | Validate `trace` in `normalizeApiResult`; no version bump                                                                                              | S    |
| CLI wiring and exports | `src/cli-main.ts`, `src/index.ts`                                                                                                                                | Pass trace budgets into `ApiReportInput`; export parser/helpers for library users                                                                      | XS   |
| Tests                  | new parser tests, `test/api.test.ts`, `test/compare.test.ts`, `test/baseline.test.ts`, `test/html.test.ts`, `test/summary.test.ts`, one flow under `test/flows/` | Parser edge cases, capture against a local HTTP server, budget/strict/ratchet/missing-data cases, baseline roundtrip, HTML escaping, `--base-url` flow | M    |
| Docs                   | `README.md`, `docs/budgets.md`, this page                                                                                                                        | Config example, semantics, consumer middleware guide; only once implemented                                                                            | S    |

Rough shape: increment 1 is one focused PR (parser + runner + report, roughly a day), increment
2 is one focused PR (budgets + baseline + docs, roughly a day), and each consumer rollout is a
tiny PR plus a baseline recapture. Increment 1 ships no new gate, so it is the safe place to
validate adoption before budgeting anything.

### Acceptance criteria

- A fixture endpoint returning `Server-Timing: db;dur=120, app;dur=30` shows a ranked stage
  breakdown with medians and spread in HTML, terminal and JSON; the HTML report remains a
  single offline file with no JavaScript and stays within the existing report size budget.
- Adding a deliberately slow stage (for example `sleep;dur=200` or a real regression) makes that
  stage the top hotspot; a configured `warn`/`error` stage budget flags it with the usual
  delta/budget reason.
- A traced endpoint that returns no usable `Server-Timing` fails with the `apiTrace` diagnosis;
  a budgeted stage that disappears fails as `no data`.
- Existing baselines (v3, without `trace`) load and compare exactly as before; `--base-url`
  keeps canonical URLs and baseline keys; no auth secrets or request data appear in trace
  output.
- `docs/budgets.md` documents the header contract, duplicate/missing rules and an example
  middleware; `kind: "api"` actions get the same fields.

## Rejected or deferred alternatives

- **OpenTelemetry span ingestion / JSONL trace files.** A true span tree needs SDK
  instrumentation, an exporter or collector, and a correlation id injected into Pulse's
  request. If a consumer ever needs that depth, model it on the probe trace-file contract or a
  `custom` action rather than making an SDK a dependency of the gate. Not planned now.
- **CPU profiles / flame graphs.** Sampling noise, per-runtime parsers, controlled process
  lifecycle (`--start` or a new probe) and a large interactive viewer. A profiler is a
  debugging tool, not a CI budget; link to Node `--cpu-prof`/DevTools instead.
- **Client wire-phase timing.** No codebase change, but it only breaks down the network path,
  which is negligible on the localhost CI server and cannot explain server-side hotspots.
- **Pulse editing consumer codebases (codemods or auto-instrumentation).** Pulse stays
  app-agnostic. Ship copy-paste middleware examples in the docs; the consumer owns its
  instrumentation.

## Open decisions before implementation

1. **Missing header on a traced target:** fail (`apiTrace` check, recommended, consistent with
   `probeData` and fail-closed compare) or warn? Fail makes a silent proxy strip visible.
2. **Duplicate stage names within one response:** sum (recommended) or last-wins? Sum matches
   "total time spent in this kind of work"; document it either way.
3. **Opt-in per target:** require `trace: { format: "server-timing" }` (recommended) rather
   than auto-detecting the header on every API target, so report layout, baseline growth and
   failure semantics stay predictable.
4. **Default stage budget severity:** `warn` (recommended) so teams can observe noise before
   promoting a stage to a hard error.
