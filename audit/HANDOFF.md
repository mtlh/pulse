# Handoff â€” Pulse

You are picking up `pulse-audit`, a CLI package that gates performance, accessibility and page
weight in CI. This document is the brief: what exists, what is decided, what is left, and how
to verify it.

- **Repository:** `github.com/mtlh/pulse` (this project is the top-level `audit/` directory)
- **Owner:** Matthew Harvey (`github.com/mtlh`)
- **Status:** v0.4.0 adds CI build-compare flags (`--base-url`, `--require-baseline`, `--start`/`--wait-for`) on top of v0.3.0's consumer-defined actions; trustworthy-gate, WSL, the dependency refresh and the performance pass are merged; npx-first, no composite action
- **Git:** `main` pushed; release workflow publishes `v0.4.0` on merge
- **Related projects:** PortfolioV2, olantis, quartu (Pulse consumers to migrate to the CI pattern)

---

## CI flags for build-compare (v0.4.0, 2026-12-16)

- **`--base-url <origin>`** (`audit`): pages, APIs and UI actions fetch from this bare origin
  while results (and therefore reports and baseline keys) keep canonical config URLs. Runner
  canonicalizes `finalUrl` redirects back to the canonical origin so `expect.finalUrl` still
  works; fast path measurement is canonicalized too; API/UI results override `url` back. UI
  navigate steps and `expect.finalUrl` on the action's own origin are rewritten. `src/base-url.ts`.
- **`--require-baseline`** (`audit`): validates every resolved page/API/probe/action target has
  a comparable baseline entry BEFORE Chrome or `--start` launches; lists missing/mismatched
  targets and exits 2 with instructions. Cannot combine with `--update-baseline`. Treats
  preset/run count/Lighthouse major/action kind mismatches as unusable.
- **`--start "<cmd>"` + `--wait-for <url>`** (`audit`): `src/server.ts` spawns the shell command
  (detached process group on POSIX, tree-kill via taskkill on Windows), polls the URL (GET,
  redirects followed, 2xx, 250 ms interval, 60 s default), reports exit code + captured
  stdout/stderr tail on early exit/timeout, and stops the whole tree in an outer finally even on
  interrupt/failure. `--start` requires `--wait-for`; `--wait-for` alone supports an external
  server. Flags parsed/validated before config load/start; server starts only after
  `--require-baseline` passes.
- Docs updated: `docs/ci.md` workflows now use `--base-url` + `--start` + `--wait-for` (no
  Python config rewrite), PR job adds `--require-baseline`; README CLI section, examples README,
  budgets/roadmap links, package version 0.4.0. Tests: `test/base-url.test.ts`,
  `test/server.test.ts`, `test/flows/ci-local.test.ts` (no-Chrome API flows covering all flags
  and server stop), `test/flows/ci-base-url.e2e.test.ts` (Chrome page flow proving canonical key
  - regression caught). Verify with `npm test`, `npm run test:e2e`, lint/typecheck/format.

---

## CI pattern: build the branch, baseline from main (2026-12-16)

Downstream T3 projects copied the old README CI snippet, which audits the production URLs in
`.pulse.json` from the PR job — measuring the previous release, so branch regressions pass.
`docs/ci.md` is now the canonical consumer pattern, and the README CI section points at it:

- `pulse-baseline.yml` (push to `main`) builds merged main, serves it on pinned
  `http://127.0.0.1:4173`, rewrites config origins to that origin, runs
  `audit --update-baseline --fail-on none` (capture, not gate; audit errors still exit 2 and
  never write a partial baseline), and uploads `baseline.json` as the `pulse-baseline`
  artifact (90-day retention). It is the only baseline writer.
- `pulse-pr.yml` (pull request, `contents: read`) fails fast when no successful main baseline
  run exists, builds the PR head and serves it on the same pinned origin, downloads the
  artifact read-only, and audits WITHOUT `--update-baseline`.
- Production audits are demoted to a labelled post-deploy smoke check (absolute budgets only).
  Probes/`command` actions need no rewrite (name-keyed baselines); build the branch exe in
  both jobs and point `${PULSE_ELECTRON_BINARY}` at it, same runner OS.

The original docs-only pass described the pinned-localhost rewrite workaround; the v0.4.0 code
PR superseded it: ci.md now uses `--base-url` (origin-independent canonical keys),
`--require-baseline` and `--start`/`--wait-for`. Rollout to PortfolioV2, olantis (`master`
default branch) and quartu: each has its own migration thread to replace its Pulse CI steps
per the ci.md adoption checklist, prove one forced regression, and merge the PR into its
default branch.

---

## Code-review cleanup — deduplication and fail-closed fixes (2026-12-16)

A three-lens review (duplication, dead/untested code, concept/bug smells) produced one
correctness-first cleanup pass. No public behaviour changes beyond the named fixes.

Correctness:

- Markdown summary escapes check labels and note reasons (`markdownText`): a
  consumer-defined action budget label or probe stderr containing `|`/newlines/`#`
  previously broke out of the PR-summary table.
- Non-finite values fail closed: extraction degrades a non-numeric `transferSize` to
  0 (never NaN), `sumRequestBytes` ignores non-finite sizes, and `evaluateBudget`
  fails a NaN/Infinity recorded value with `no data` instead of passing.
- Probe/command subprocesses settle on child `close` (stdio flushed) and await the
  tree-kill, so trailing marks/metric bags cannot be lost and a retry cannot race a
  dying predecessor. A probe run that exits non-zero on its own now gets that
  diagnosis (our own kills record a null code and stay silent).
- SIGINT/SIGTERM handlers now cover the whole audit (API/probe/action phases check
  between targets), not just the page phase.
- CLI: a positional URL override no longer double-audits a matching `page` action;
  `init` refuses positional URLs combined with `--from`; `--timeout` wins over
  per-target timeouts like `--runs` does; `runCli` reports non-`Error` throws via
  `errorMessage` instead of printing `undefined`.
- Baselines: a present-but-malformed section fails loudly; `baselineEntryCount`
  counts all four sections (doctor previously omitted actions, and API/probe/action
  only baselines falsely warned "No baseline"); probe samples are validated and
  stored sparse, so absent metrics never appear as fake 0s in spreads.
- Config: root `expect` is a real schema key inherited by page targets, per-page
  `timeoutMs` is plumbed (page actions no longer drop it), every timeout validates
  against `MAX_TIMEOUT_MS`, probe `retries` is implemented (launch failures) with
  the shared `DEFAULT_RETRIES`, and a rejected lazy zod import no longer poisons
  the cached schema promise.
- Doctor's Node check now mirrors `engines` (>=22.19.0).

Deduplication (same concepts spelled once):

- New `util/subprocess.ts` (substitution, spawn-part resolution, capped capture,
  awaited tree-kill, session dirs), `util/retry.ts` (`withRetries` for
  page/API/action/probe loops), `util/metric-bag.ts`, `util/guards.ts`
  (`finiteNumber`, `assertPositiveRuns`), and `util/median.ts` gained
  `medianRepresentative`/`medianPresent`/`presentMetricKeys` — the representative
  pick keeps its deliberate upper-median semantics.
- `baseline.ts`: generic section helpers for normalize/comparable/merge/prune;
  API metric keys derive from the new `API_METRIC_KEYS` registry export.
- `compare.ts`: one violation-key traversal behind all four counters,
  `severityStatus`, `missingDataCheck`, `dataPresenceCheck`, and one
  `intendedPageFailures` shared by the page compare path and UI actions.
- `config.ts`/`config-schema.ts`: one `mergeMetricBudgets`, shared
  severity/preset/timeout/runs schema fragments, `PRESETS`/`HTTP_METHODS` as the
  single runtime lists in `types.ts`; `ActionKind` is now actually used
  (`GenericActionKind`).
- Reporters: one `spreadRowsFor` traversal and one HTML `varianceTable`/bar/URL
  label helpers; `AUDIT_METRIC_KEYS`/`isA11yImpact` have single canonical paths.

Tests: +47. New `test/api-surface.test.ts` snapshots all 163 runtime exports of
`src/index.ts` (previously nothing imported the entry point), `test/util.test.ts`
covers guards/median/retry/units/metric-bag/files/requests/text, and
`test/spread.test.ts` covers all four spread kinds directly. Targeted cases added
for probe baselines, doctor probe/action checks, Markdown injection, NaN budgets
and extraction, probe crashes, HTML/summary probe+action variance, config
timeout/expect plumbing, Chrome Linux candidates, and invalid CLI flags.

Verification: `npm run typecheck`, `npm run lint`, `npm run format:check`,
`npm test` (394 passed, 21 skipped), `npm run test:e2e` (33 passed), and
`node dist/cli.js audit -c .pulse-self.json` green.

---

## Consumer-defined actions (v0.3.0)

Consumers declare _what_ to run; Pulse owns N runs, retries, per-run timeouts, per-metric
medians, `action::<name>` baselines, budgets, reporting and exit codes. A unified `actions`
block supports `page`/`api`/`probe` aliases (resolving into the existing target lists, so
their baselines and reports are unchanged) plus two generic kinds: `ui` (declarative
Puppeteer steps — navigate/click/fill/press/waitFor/waitForText/waitForUrl/scroll/wait —
each timed under a consumer `metric`, always with a total `duration`, with page auth and
the `expect` guard) and `command` (any shell command, timed, harvesting a JSON metric bag
from `${PULSE_ACTION_METRICS_FILE}` or stdout). Programmatic consumers get
`runCustomAction({ name, runs, execute })` for drivers Pulse does not ship (Playwright
Electron, native binaries); a bare number return becomes `{ duration }`. Generic budgets
live in the same `{max, regression, severity}` shape plus optional `label`/`format`;
a budgeted metric an action never produced fails with its diagnosis instead of passing on
0, and `actionBudgets` supplies root defaults. Report schema is now v6 (`actionResults` in
terminal/Markdown/HTML/JSON, with run spread). `--fast` still only affects page targets.
Full model: `docs/actions.md`; runnable examples: `docs/examples/olantis.pulse.json`
(signed-in page + Electron probe as actions) and `docs/examples/portfolio.pulse.json`
(page + UI action + build timing). Downstream adoption threads: PortfolioV2 and Olantis;
pin `@mtlh/pulse-audit@0.3.0` there once the release workflow publishes it.

---

## Self-audit — CLI startup gate (2026-12-15)

Pulse now verifies its own CLI performance with its own `command` action. The root
`.pulse.json` dogfood config (portfolio page audit) gained a `cli-startup` action running
`scripts/cli-bench.mjs`: cold-process medians (one discarded warm-up, 7 samples) for
`--version`, `--help`, `doctor --skip-network` and a `dist/index.js` import, plus total
`dist` bytes. Measured on the Windows dev box (Node 24, warm): 121 ms / 85 ms / 321 ms /
345 ms / 21.4 MB. Budgets are ~3x those medians (600 ms / 600 ms / 2 s / 1.5 s / 30 MB,
regression 25%/10%) so shared CI runners do not flake on the absolute ceilings.

`.pulse-self.json` carries the identical action as an actions-only config for the
`cli-perf` CI job (build, then `pulse audit -c .pulse-self.json`). No baseline is
committed (`.pulse-self/` is gitignored, consistent with the dogfood baseline), so CI
enforces absolute ceilings while a local `--update-baseline` adds regression deltas;
`test/cli-perf.test.ts` fails if the two configs' actions drift apart, and
`test/flows/cli-perf.e2e.test.ts` runs the self config end to end. Proven locally: seeding
a tampered baseline (`versionMs` 121 -> 40) makes the next audit exit 1. The point of the
gate is to keep the lazy-loading win (fast paths never pull in zod, Lighthouse or
puppeteer-core) from quietly regressing.

---

## CLI/library startup perf pass (2026-12-15)

The self-audit above is now the before/after evidence for a startup pass. Same machine
(Windows dev box, Node 24), `node scripts/cli-bench.mjs` medians, before measured locally
at 93-98 ms / 96-123 ms / 306-344 ms / 289-326 ms (brief baseline: 121 / 85 / 321 / 345):

| Path                             |      Before |     After (median of repeated bench runs) |
| -------------------------------- | ----------: | ----------------------------------------: |
| `--version`                      |  ~95-121 ms |                                    ~66 ms |
| `--help`                         |  ~85-123 ms | ~90 ms (unchanged; still loads commander) |
| `doctor --skip-network`          | ~306-344 ms |                               ~240-270 ms |
| Library import (`dist/index.js`) | ~289-345 ms |                                   ~100 ms |
| dist size                        |     21.4 MB |                       21.4 MB (unchanged) |

Budgets in both `.pulse.json` and `.pulse-self.json` tightened on that evidence:
`versionMs` 600 ms -> 400 ms, `doctorMs` 2 s -> 1.5 s, `importMs` 1.5 s -> 750 ms
(several times the new medians, so shared CI runners should not flake). `helpMs` and
`distBytes` unchanged.

What changed:

- **zod is no longer imported by the library entry.** All schema construction moved from
  `config.ts` to `config-schema.ts` (`buildConfigSchema(z)` receives the zod module as a
  value; that file never imports zod at runtime). `loadConfig` (async) awaits
  `import('zod')`; the synchronous `configSchema` export is a proxy that builds the real
  schema on first access via `require('zod')` and forwards `parse`/`safeParse`/`shape`/
  prototype access to it. Zod import alone measured ~140-170 ms over an empty Node
  process, which was most of the old library-import cost. The inferred
  `z.ZodObject<...>` type of `configSchema` in `dist/index.d.ts` is unchanged (the
  builder returns the same expression), and zod stays an external runtime dependency.
  Subpath exports were considered and rejected: with the main entry lazy, they add
  public surface for no measured benefit.
- **chrome-launcher loads at launch time, not import time.** `src/chrome-launcher.ts`
  mirrors `src/lighthouse.ts`; the runner dynamically imports it inside the default
  launch, in parallel with the Lighthouse import. `chrome.ts` no longer imports
  chrome-launcher either: `findChromeBinary` uses built-in standard locations (Windows:
  the same env-prefix × Chrome/Chrome-SxS list chrome-launcher used; macOS:
  `/Applications` and `~/Applications` bundles; Linux: the existing
  `linuxChromeCandidates()` fallback). Trade-off to know: installs only discoverable via
  chrome-launcher's macOS `lsregister` scan or its Linux desktop-file/`which` probing are
  no longer found automatically — `CHROME_PATH` still wins, and internal callers can
  still inject `installations`. Puppeteer-core was verified not to be on the library
  import path (it is dynamically imported only by the warm-up/fast paths).
- **`--version`/`-V` never loads commander.** `src/cli.ts` is now a thin entry that
  answers the exact single-argument version invocation itself; everything else goes
  through `src/cli-main.ts` (the former `src/cli.ts`) unchanged, including
  `--version` with extra arguments. The audit action's lazy imports now load in
  parallel (`Promise.all`) instead of sequentially.
- **`doctor` overlaps independent sections.** The config load starts before the Chrome
  check and overlaps it; the report-directory probe and baseline inspection run in
  parallel (check order preserved). `inspectBaseline` also no longer reads the baseline
  file twice: `parseBaseline` (extracted from `readBaseline`) parses the copy doctor
  already read to distinguish missing from unreadable. Network checks were already
  parallel; that is untouched.

Verification: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`
(347 passed, 21 skipped), `PULSE_E2E=1` flow tests for cli-perf, actions, audit and init
(14 passed), `node dist/cli.js audit -c .pulse-self.json` green, and repeated
`scripts/cli-bench.mjs` runs for the medians above. No public API or audit-semantics
change; Lighthouse vendoring seams untouched.

---

## Signed-in apps + Electron probes (2026-12-15)

Pulse now audits the signed-in surface and the Electron shell, not just public landing
pages. Motivation: Olantis dogfood showed the public audit was green while the actual
product (`/dashboard` behind WorkOS, and the Electron shell loading the deployed site) was
unmeasured — and a redirect-to-login could look green.

Design, kept to the smallest coherent slice:

- **Cookie auth** (`{type:'cookie', header}` or a `cookies` list) for page and API targets,
  through the same `${ENV_VAR}` expansion and `PULSE_ENV_ALLOW` discipline as bearer/basic
  (`src/auth.ts`). Resolved by `resolveAuthHeaders`/`resolveCookieHeader`; sent as a
  `Cookie` header (Lighthouse `extraHeaders` for pages, fetch header for APIs) and never
  written to a report or baseline. Header-based rather than storage-state import: it fits
  the existing runner lanes unchanged, works for `fetch` targets, and the
  scoped-to-staging warning already documented for auth headers applies. (A signed
  Olantis demo-session cookie is only obtainable by minting one via `GET /api/demo`;
  `olantis_demo=1` is rejected by the deployed app.)
- **Intended-page guard** (`expect` on a page target): `finalUrl`, `finalPath`,
  `notFinalPath`, `status`, `textIncludes`. Final URL/status come from the LHR
  (`AuditResult.finalUrl`, `mainDocumentStatus`); `textIncludes` is checked by one pre-run
  puppeteer navigation with the same auth headers (`contentMatched`, `documentTitle`).
  Mismatches — or an unchecked content expectation — fail an `intendedPage` check in
  `compare.ts`, shown by every reporter.
- **Generic probe targets** (`probe` in config, `src/probe.ts`): launch a command `runs`
  times, poll its trace file (`jsonl` marks with optional prefix, or a flat `json`
  metrics object), map trace events to the new `PROBE_METRICS` registry
  (`windowVisible`, `viewLoading`, `domReady`, `revealed`, `loadComplete`,
  `loadingToReveal`), median them, and budget/baseline/report them like pages and APIs
  (`probe::<name>` baseline keys, report schema v5). `${PULSE_PROBE_TRACE_FILE}`,
  `${PULSE_PROBE_PROFILE_DIR}` and `${PULSE_PROBE_INDEX}` are substituted per run in
  command/args/cwd/env before normal env expansion; resolved secrets never reach a
  result. `freshProfile` gives each run a new profile directory. `ELECTRON_RUN_AS_NODE`
  is stripped from the child env unless the target sets it. Empty/no-data probes fail a
  `probeData` check with a diagnosis (single-instance-lock hint when only startup marks
  appear); budgeted-but-unmeasured metrics fail as `no data`, never pass on zero.
- **No web-vs-Electron subtraction**: Lighthouse timings are simulated, Electron
  milestones are real wall-clock; the delta is not meaningful. Budget both sides for the
  same URL and use `loadingToReveal`/`viewLoading` to isolate shell cost. Documented in
  README + `docs/budgets.md`.
- **Interaction/INP scripting is out of scope** and not half-done: no scripted clicks or
  interaction timings anywhere in this slice.

Decisions from §2 all stand: no Lighthouse rebuild, baseline deltas + median-of-N,
ratchet semantics, single self-contained HTML report, npx delivery, no composite action.
New metrics went through the registry per `docs/architecture.md` (separate
`PROBE_METRICS` list sharing `MetricDefinition`; page/API registries untouched).

### Dogfood (Olantis, 2026-12-15, this machine)

Baseline reproduced first: landing `https://olantis.vercel.app/`, 1 run mobile —
LCP 930 ms (brief said 933 ms), FCP equal, 1 a11y violation. Full example config:
`docs/examples/olantis.pulse.json` (env placeholders only; no secrets committed).
Real medians (`runs: 3`, mobile), used to derive the example budgets:

| Target                          | Metric                 | Median                                       |
| ------------------------------- | ---------------------- | -------------------------------------------- |
| Landing (web)                   | LCP / FCP              | 935 ms / 935 ms (a11y 1)                     |
| `/dashboard` (web, demo cookie) | LCP / FCP              | 1.08 s / 1.08 s (a11y 0, intended-page pass) |
| Electron shell (fresh profile)  | spawn → window visible | 309 ms                                       |
|                                 | spawn → view loading   | 268 ms                                       |
|                                 | spawn → revealed       | 680 ms                                       |
|                                 | spawn → load complete  | 792 ms                                       |
|                                 | view loading → reveal  | 399 ms                                       |

Electron launched unpackaged (`electron.exe .` in the Olantis `electron/` dir) with
`OLANTIS_STARTUP_TRACE=1` and per-run trace file + fresh profile. Paint timings were not
budgeted: Olantis bench paint rows return empty in this shell, so paint/FCP-in-Electron
remains unproven and intentionally unmeasured here.

Forced regressions proven: no/expired cookie → `intendedPage` FAIL naming the WorkOS
landing (observed live mid-debugging with a truncated token); probe that only emits
`main:module-loaded` → `probeData` FAIL with the single-instance-lock diagnosis (flow
test). Live machine notes: a running installed Olantis held the lock during dogfood (the
fresh-profile launch used a different profile/lock and was unaffected), and the shell
exports `ELECTRON_RUN_AS_NODE=1`, which the probe runner now strips.

Verification: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`
(323 passed, 18 skipped), `npm run test:e2e` (see §5). New tests: cookie auth unit tests,
probe trace/median/diagnosis unit tests, intended-page guard unit tests, and
`test/flows/signed-in.e2e.test.ts` (cookie-gated fixture dashboard pass + no-cookie fail;
fake trace-writing Electron fixture median + baseline; lock-style empty probe fail).
Fixture gained a `/dashboard` demo-cookie route and `/login` page.

Not done / follow-ups: storage-state import (skipped by design above); paint timing in
Electron; scripted interaction/INP; probe `--fast` interplay (probes are unaffected by
`--fast` and never baseline under it). Not released; `package.json` version unchanged.

---

## Shared components refactor

The metric list, labels, formats, unit parsers and `--fast` classification now live in one
registry (`src/metrics.ts`). The page and API budget schemas, comparison loop, run variance,
`init` table and fast-path lanes all derive from it. Every reporter renders through
`src/checks.ts` (`checkView`, `checkNotes`, `countChecks`), so the terminal, Markdown and HTML
output cannot disagree about a value, budget or note.

Shared runtime helpers replaced the repeated copies: `util/errors.ts` (`errorMessage`,
`isEnoent`), `util/files.ts` (text/JSON read/write with parent directories and a trailing
newline), `util/guards.ts` (`isRecord`), `util/requests.ts` (`sameOrigin`,
`sumRequestBytes`), `util/text.ts` (`padRight`, `truncate`). `docs/architecture.md` records the
module boundaries and the checklist for adding a metric. No CLI, config or report-schema
behaviour changed.

Verification: `npm run typecheck`, `npx vitest run` (264 passed, 14 skipped),
`PULSE_E2E=1 npm run test:flows` (23 passed, 1 skipped).

---

## Performance pass - Chrome reuse, concurrency, `--fast`

Measured baseline: one Lighthouse run on a trivial local page took 4.5-6.2 s; a full 3-run
audit took 17.6 s. Chrome launch + kill was about 0.67 s, and the report pipeline was already
6.5 ms, so the work was all browser lifecycle and scheduling.

Shipped:

- **Audit session.** `createAuditSession()` launches Chrome once, imports Lighthouse once and
  exposes `auditTarget(url, options)`; `auditTargets()` schedules several targets and returns
  outcomes in config order. `runAudit()` is still launch + audit + kill for library callers.
  `AuditProgressEvent` now carries `url`, so concurrent lines stay attributable.
- **One Chrome at concurrency 1.** A 4-URL fixture run with `runs: 3` went from 62.0 s
  (pre-change, four Chrome launches) to 58.7 s (one Chrome, sequential) and 30.2 s at
  `--concurrency 2`.
- **Bounded concurrency.** `--concurrency` and `config.concurrency` (default `2`, range 1-8).
  Runs for one URL stay sequential; only different URLs overlap. Report order is the config
  order, per-URL errors are isolated and a failed URL still blocks `--update-baseline`.
  Chrome permits only one tracing session per browser and Lighthouse keeps process-global
  trace-engine state, so each lane above 1 runs in a worker thread with its own Chrome. This
  was verified by a flow test with two fixture URLs.
- **Measured default.** Four URLs, `runs: 3`, medians across the URLs. Fixture: LCP 2401 ms,
  CLS 0.075, TBT 0, FCP 1801 ms, bytes 391,925, 4 requests at concurrency 1, 2 and 4. Live
  `https://mtlh.vercel.app/`: LCP 1226 -> 1229 -> 1229 ms, FCP 1002 -> 1004 -> 1010 ms,
  TTFB 20.5 -> 22.5 -> 21.0 ms, bytes 97,456 -> 97,411 -> 97,340, 8 requests; no pass/fail
  flips. Largest median drift +0.25% (LCP); TTFB moved 2 ms absolute. Wall time 64.6 -> 35.1 ->
  21.3 s. Default 2 keeps headroom for two-vCPU CI runners; 4 is opt-in.
- **`--fast`.** Opt-in local pre-check using the exact `axe-core` bundle Lighthouse depends on
  plus a CDP network profile. It only skips Lighthouse when a comparable baseline exists, the
  axe rule/node-count fingerprint matches, and every size/count budget is outside its 10%
  near-limit band and regression tolerance. Any timing, failed-request, long-task,
  third-party-main-thread or console-error budget escalates; so does a navigation error or a
  changed a11y finding. It always warns, never writes a baseline, and marks report entries with
  `method` and `enforcedBudgets`. Report schema is now v4. A flow test injects an a11y
  regression and asserts that the pre-check escalates and fails the full run.
- **`scripts/bench.mjs`.** Per-phase timings for `--url`, `--config` or `--fixture`; supports
  `--runs`, `--concurrency` and `--json`.

Verification for this pass: `npm run typecheck`, `npm test` (250 passed, 14 skipped),
`npm run test:flows` with `PULSE_E2E=1` (23 passed, 1 skipped; package flow needs
`npm run test:e2e`), and the benchmark matrix above on the same Windows box.

---

## v0.2.1 release - dependency refresh

Lighthouse 12 pulled in `@sentry/node` 9 and, through it, the deprecated
`@opentelemetry/sdk-trace-base@1.30.1`. Every Sentry 9.x resolution lands on that last 1.x
release, so neither `npm ci` nor a transitive bump could clear the warning. Lighthouse 13 uses
`@sentry/node` 11, which no longer depends on `sdk-trace-base`.

The dependency refresh itself (Lighthouse 13, Puppeteer 25, Zod 4, Commander 15, TypeScript 6,
Vitest 5, Node >= 22.19.0) was merged in PR #12, but `package.json` stayed at 0.2.0, which npm
already had, so the release workflow skipped it. This patch bumps the version so the refreshed
package can ship. There is no CLI or report-schema change; the Node floor moves to 22.19.0
because that is Lighthouse 13's minimum.

Verified with `npm run typecheck`, `npm test` (185 passed, 11 skipped), `npm run test:e2e`
(21 flow tests, including the packed install), and a live three-run dogfood audit of
`https://mtlh.vercel.app/` against `.pulse.json` budgets (LCP 1.23 s, CLS 0, TBT 0 ms,
JavaScript 1.2 KB, images 15.3 KB, 8 requests, 0 a11y violations; all budgets passed and the
LCP element resolved through the Lighthouse 13 `lcp-breakdown-insight` shape).

---

## Packaging - Lighthouse is vendored

The `perf/reduce-install-size` work moves Lighthouse into `dist/` so an install
no longer unpacks it. The published runtime dependencies are only
`puppeteer-core` and `zod`; `commander`, `picocolors`, `chrome-launcher` and
Lighthouse are bundled. A clean production install dropped from 163.1 MB / 110
packages to 47.1 MB / 24 packages, and a warm-cache install from 10.3 s to
4.3 s. The packed tarball grew from 0.1 MB to 3.3 MB because the code now lives
in the package; the total user download still fell by roughly 70%.

- `src/lighthouse.ts` is the only Lighthouse import and is loaded lazily.
  `src/lighthouse-version.ts` gives `doctor` the version without the runtime.
- `scripts/lighthouse-build.mjs` is an esbuild plugin that fills Lighthouse's
  own bundling seams (dynamic audit/gatherer map, audit lists, locales, axe and
  js-library-detector sources, report assets, bundled-environment probe). It
  fails the build if a release moves a seam. Do not hand-edit `node_modules`.
- `@sentry/node` is external and not installed: Lighthouse only imports it when
  its error-reporting flag is on, which Pulse never enables.
- `dist/THIRD_PARTY_NOTICES.txt` is generated from the esbuild metafile.
- `npm run size:report` reproduces the package, install, startup and fixture
  audit numbers. `docs/packaging.md` has the before/after table, verification
  commands, the per-platform binary rejection and the upgrade procedure.

When upgrading Lighthouse, bump it as a **devDependency**, run `npm run build`,
`npm run test:e2e` and `npm run size:report`, and compare the fixture metrics.
If the plugin reports a moved seam or the fixture numbers change, stop.

---

## v0.2.0 release - "trustworthy gate"

The v0.2 scope from `docs/roadmap.md` shipped as `0.2.0`: it was merged in PR #1 on top of
v0.1.0 and released by the main-branch workflow.

What changed:

- **Baseline v3**, keyed by `preset::url` for pages and `api::METHOD::url` for APIs. Version 1
  and 2 files are migrated automatically on read and rewritten as version 3 on the next
  `--update-baseline`; mobile, desktop and API baselines now coexist. `--update-baseline` is
  skipped when any target fails so a partial baseline cannot be saved.
- **Samples and variance.** Every measured run is stored in `AuditResult.samples`; the
  terminal, Markdown and HTML reports show the run spread next to the median gate.
- **Auth + API timings.** Page targets accept bearer or Basic auth with `${ENV_VAR}`
  substitution. A top-level `api` list measures authenticated HTTP endpoints with `fetch`
  (TTFB, duration, status, response bytes) and reports them in separate UI/API tables.
- **Config:** per-URL `preset`/`runs`/`auth`/`budgets` overrides, per-endpoint API settings,
  readable units (`"2.5s"`, `"250kb"`, `"10%"`), `strict`, `retries` and `timeoutMs`. Inert
  budget rules are rejected at load time.
- **Metrics:** FCP, TTFB, CSS, fonts, total weight and third-party bytes/requests; a11y impact
  buckets (`maxNewByImpact`) and `ignoreRules`.
- **Per-URL error isolation with retries.** One failed URL no longer discards the rest.
- **New CLI surface:** `pulse baseline show`, `pulse baseline prune [--dry-run]`,
  `pulse doctor [--skip-network]`, `--json`, `--quiet`, `--fail-on <error|warn|none>`,
  `--retries`, `--timeout`. `--summary` replaces its `pulse:start` block instead of appending
  duplicates. `--version` reads `package.json`.
- **Exit codes:** `2` for config/tool errors or any URL that could not be audited (successful
  URLs are still reported), `1` for check failures or warnings under `--fail-on warn`, `0`
  otherwise.

Breaking API changes: `runAudit(url, { preset, runs, retries, timeoutMs, auth })` and
`buildReport(inputs, apiInputs)`. The README has the migration summary.

Verified with `npm run typecheck`, `npm test` (169 passed, 9 Chrome/package flows skipped),
`npm run build` and `npm run test:e2e` (19 flow tests, including the packed install and the
authenticated API flows). The report JSON schema is now version 3; the HTML footer shows the
package version separately. WSL support adds Linux Chrome detection (including snap/Flatpak
fallbacks) and WSL-specific doctor guidance.

---

## 1. The product in one paragraph

`pulse audit` loads a URL in headless Chrome under a fixed mobile profile, takes the median of
N Lighthouse runs, and compares the result to a baseline from the default branch. It fails the
run only when a metric breaches its absolute budget **and** regresses beyond tolerance, or when
a new accessibility violation appears. Output is a terminal table, a JSON file, a Markdown
summary, and one self-contained HTML report. It is a plain CLI, so any CI runner can call it
with `npx @mtlh/pulse-audit`; a missing baseline is not fatal, and the exit code is non-zero on
failure.

The differentiator is the **workflow**, not the measurement: baseline deltas, adoption-friendly
a11y gating, and a report that diagnoses instead of scoring.

---

## 2. Do not relitigate these decisions

1. **Do not rebuild Lighthouse.** It already collects LCP, CLS, TBT, the trace, network
   requests and axe results. Pulse is the comparison + reporting layer. A custom CDP collector
   exists in the portfolio (`perf/cdp-trace.mjs`) but is not the engine here.
2. **Baseline deltas, not absolute scores.** Lighthouse scores are noisy on shared CI runners.
3. **Median of N, warm-up not measured.** Default N = 3. Allow 5. Warm-up defaults to a
   plain Chrome navigation; "full" keeps a discarded Lighthouse run and "none" starts cold.
4. **The report is a single HTML file.** No server, no account, no external assets. It must
   load offline and stay under ~100 KB.
5. **Ratchet semantics.** A page that is already over budget but improving does not fail.
   Enforce absolute compliance separately, later, behind `strict`.
6. **npm package name is `@mtlh/pulse-audit`; binary is `pulse`.** `pulse`, `pulse-ci` and
   `pagepulse` were taken unscoped, so the package ships under the `@mtlh` scope.
7. **Ship the CLI through npx; no composite action.** The owner explicitly chose the npx
   workflow as the distribution path. Do not add a Marketplace action unless asked again.

---

## 3. Current state

| Area                                | State                                          | Notes                                                                                                                   |
| ----------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `package.json` / TS / tsup / vitest | Done                                           | Node 22.19+, ESM                                                                                                        |
| Config schema + defaults            | **Verified**                                   | zod, per-URL overrides, readable units, strict mode                                                                     |
| `init` command                      | **Verified**                                   | defaults or measured budgets via `--from`                                                                               |
| Lighthouse runner                   | **Verified (session + concurrency + retries)** | Lighthouse 13.6.0; one Chrome at concurrency 1, worker lanes above it, median of N, retries, navigate/full/none warm-up |
| API runner                          | **Verified**                                   | authenticated fetch, median of N, no warm-up; TTFB/duration/status/bytes                                                |
| LHR extraction                      | **Verified**                                   | LCP element, expanded weight metrics and axe nodes checked                                                              |
| Compare / budget logic              | **Verified (live + flows)**                    | strict mode, impact buckets, `ignoreRules`; UI and API budget evaluation                                                |
| Baseline read/write + comparability | **Verified (v3 + migration)**                  | pages keyed `preset::url`, API keyed `api::METHOD::url`; v1/v2 migrate on read                                          |
| Terminal reporter                   | Done                                           | ANSI colour, run spread, ignored-rule note, UI/API split                                                                |
| JSON reporter                       | Done                                           | report schema v3 with `apiResults`                                                                                      |
| HTML reporter                       | **Verified**                                   | self-contained, no JS; variance, third-party and cross-URL sections                                                     |
| Markdown summary                    | Done                                           | for `$GITHUB_STEP_SUMMARY`; replaces its marker block                                                                   |
| GitHub Action                       | **Dropped**                                    | owner chose npx/CLI as the delivery path                                                                                |
| WSL                                 | **Verified (unit)**                            | Linux Chrome detection incl. snap/Flatpak; `doctor` guidance                                                            |
| Unit tests                          | Done                                           | 250 unit tests; scheduler/session/fast-decision coverage                                                                |
| Integration tests / fixture site    | **Verified**                                   | deterministic fixture + 23 CLI flows incl. concurrency and `--fast`; `PULSE_E2E=1`                                      |
| Docs                                | Updated                                        | budgets, roadmap, WSL, auth/API, performance/concurrency/fast, quick start, benchmarks                                  |
| npm publish                         | **Live**                                       | `@mtlh/pulse-audit@0.2.1`; release workflow publishes new versions from `main`                                          |
| Release workflow                    | **Added**                                      | main push → publish new version → tag/release                                                                           |
| PR comment                          | Not done                                       | step summary only                                                                                                       |

`npm install` has been run and `package-lock.json` is present. `npm run typecheck`,
`npm test` (250 tests; Chrome/package flows skipped) and `npm run build` all pass.
`npm run test:e2e` runs the 23 flow tests, including fixture audits, concurrency, `--fast`,
authenticated UI/API checks and a packed install. `npm run battle-test` exercises the live
portfolio through the CLI sequence; `npm run bench` reports per-phase timings.

---

## 4. Repo map

```
pulse-audit/
├── .pulse.json                    dogfood config for mtlh.vercel.app
├── docs/
│   ├── budgets.md                 pass/fail semantics
│   └── roadmap.md                 v0.2/v0.3/v1.0 scope
├── src/
│   ├── cli.ts                     init (incl. --from) + audit/baseline/doctor
│   ├── config.ts                  schema, defaults, measured budgets, per-URL/API merge
│   ├── auth.ts                    ${ENV_VAR} expansion, bearer/basic headers
│   ├── chrome.ts                  Chrome/WSL detection and fallbacks
│   ├── doctor.ts                  environment and project checks
│   ├── runner.ts                  audit session, worker lanes, chrome-launcher + lighthouse
│   ├── audit-worker.ts            one concurrency lane (own Chrome + Lighthouse module)
│   ├── scheduler.ts               bounded, order-preserving concurrency
│   ├── fast.ts                    opt-in axe/network pre-check and escalation rules
│   ├── api.ts                     authenticated fetch timing, median pick
│   ├── probe.ts                   generic external probe runner (launch, trace marks, median)
│   ├── extract.ts                 LHR -> AuditResult
│   ├── compare.ts                 pure budget evaluation
│   ├── report.ts                  ReportEntry assembly
│   ├── baseline.ts                read/write/comparable/merge
│   ├── format.ts                  ms/bytes/score/count formatting + HTML escape
│   ├── version.ts                 version read from package.json
│   ├── reporters/
│   │   ├── terminal.ts
│   │   ├── json.ts
│   │   ├── html.ts                renderHtml + writeHtmlReport
│   │   ├── summary.ts             Markdown for job summary
│   │   └── spread.ts              shared min/median/max spread rows
│   ├── util/                      units, median, variance, impact order
│   └── index.ts                   public API
├── scripts/
│   ├── bench.mjs                  per-phase benchmark (URL, config or fixture)
│   ├── run-e2e.mjs                builds, then runs test/flows
│   └── battle-test.mjs            live portfolio sequence
└── test/
    ├── api.test.ts               fetch timing, auth and API budget checks
    ├── auth.test.ts              env expansion and bearer/basic headers
    ├── baseline.test.ts
    ├── chrome.test.ts
    ├── compare.test.ts
    ├── config.test.ts
    ├── doctor.test.ts
    ├── extract.test.ts
    ├── format.test.ts
    ├── html.test.ts
    ├── median.test.ts
    ├── median-run.test.ts
    ├── report.test.ts
    ├── summary.test.ts
    ├── variance.test.ts
    └── flows/
        ├── fixture.ts             deterministic local site + protected API routes
        ├── helpers.ts             CLI runner, temp dirs, budgets
        ├── init.test.ts           no-Chrome init/error flows
        ├── api-only.test.ts       no-Chrome API-only config flow
        ├── api.e2e.test.ts        authenticated page + API timing flow
        ├── audit.e2e.test.ts      pass/fail outputs and --no-fail
        ├── concurrency.e2e.test.ts multi-URL overlap and report order
        ├── fast.e2e.test.ts       --fast pass, baseline refusal and a11y escalation
        ├── baseline.e2e.test.ts   baseline, deltas and new axe debt
        ├── init-from.e2e.test.ts  derive budgets from a measured page
        ├── json.e2e.test.ts       --json and --fail-on
        ├── desktop.e2e.test.ts    desktop preset
        └── package.e2e.test.ts    npm pack + install + audit
```

---

## 5. Setup and first verification

```powershell
cd <pulse-audit checkout>
npm install
npm run typecheck
npm test          # unit + no-Chrome flows; Chrome flows skip
npm run test:e2e  # fixture audits + packed install (~2 min)
npm run build
npm run battle-test  # live portfolio sequence (~3.5 min)
```

Then, against the live portfolio:

```powershell
node dist/cli.js init --from https://mtlh.vercel.app --force
node dist/cli.js audit --runs 1 --update-baseline
node dist/cli.js audit --runs 1
```

Expected on the first run:

- Chrome launches headless; no crash on Windows.
- Terminal table shows LCP / CLS / TBT / JS / Images / Requests / a11y.
- `.pulse/report.json`, `.pulse/report.html`, `.pulse/baseline.json` exist.
- The report opens offline and is under 100 KB.

**Verified at scaffold time (2026-11-02, one run, mobile):**

| Metric     | Value                          |
| ---------- | ------------------------------ |
| LCP        | 1.83 s                         |
| CLS        | 0.001                          |
| TBT        | 66 ms                          |
| JavaScript | 5.6 KB                         |
| Images     | 60.6 KB                        |
| Requests   | 42                             |
| A11y       | 11 nodes, all `color-contrast` |

The report was 14.9 KB. The LCP element resolved to
`body.antialiased > main#main-content > section.bg-cover`, which confirms the extractor's
nested-details path works. The 11 contrast nodes are a real finding worth checking against the
portfolio's claimed a11y work.

Latest dogfood run (2026-11-02, `--runs 3` + warm-up, `--update-baseline`): LCP 1.53 s,
CLS 0, TBT 0 ms, JavaScript 6.5 KB, Images 59.8 KB, 44 requests, 10 a11y nodes. All budgets
passed, exit 0, report 15.2 KB.

The run used `--runs 1`; the median path was later verified with `--runs 3` plus a discarded
warm-up. Extraction was checked against the raw LHR for LCP, CLS, TBT, JS bytes, image bytes
and request count on three runs: exact match on all six.

If Lighthouse fails, check in this order:

1. `chrome-launcher` finds Chrome (`CHROME_PATH`).
2. `lighthouse()` flags: `port`, `onlyCategories`, `formFactor`, `screenEmulation`,
   `throttling`, `throttlingMethod`.
3. The LHR audit IDs in `extract.ts` for the installed Lighthouse version. Run:
   `node -e "import('lighthouse').then(async m=>{const r=await m.default('https://example.com',{output:'json',onlyCategories:['performance','accessibility']});console.log(Object.keys(r.lhr.audits).filter(k=>k.includes('largest')||k.includes('layout')).join('\n'))})"`
   (this starts its own Chrome; use a scratch script if it is awkward).
4. The LCP element audit changed in Lighthouse 13: it now comes from
   `lcp-breakdown-insight` as a node item in the details list. The extractor also handles
   the Lighthouse 12 `largest-contentful-paint-element` shape.

---

## 6. Decisions still open (ask the human before large changes)

1. **Strict mode.** Implemented as `"strict": true` at the config root, default false.
2. **Multi-URL PR runs.** Current default audits every URL sequentially. Prefer one job per
   URL at scale.
3. **Desktop preset.** Implemented in the runner and keyed separately in baseline v3.
4. **History storage.** v0 uses a workflow artifact. A trend chart needs durable storage
   (`gh-pages` or a small JSON in a `pulse-history` branch). Do not add a database.
5. **PR comment.** The step summary is enough for v0. Add Octokit + a hidden marker when
   asked.

---

## 7. Build order and acceptance criteria

Work top to bottom. Each step should leave `npm run typecheck && npm test` green.

### Step 1 â€” Make the Lighthouse path real

- ~~Run one live audit.~~
- Run a second audit and confirm the median path (use `--runs 3`).
- Fix any type errors and flag shape issues.
- Confirm `extractResult` returns sensible numbers (compare against the Lighthouse JSON:
  LCP, CLS, TBT, JS bytes, request count).
- **Acceptance:** two consecutive `--runs 1` audits of the same URL produce a report without
  throwing, and LCP is within ~20% of the Lighthouse JSON value. _(Confirmed 2026-11-02:
  1.53 s and 1.53 s; runs=3 and the warm-up path also verified)_

### Step 2 â€” Verify the HTML report

- Open `.pulse/report.html` in Chrome at 390 px and 1280 px.
- Check: no horizontal scroll, status pills correct, requests bars proportional, long URLs
  ellipsized, axe selectors escaped.
- **Acceptance:** report < 100 KB, no console errors, readable at 390 px. _(Verified
  2026-11-02: 14.9 KB, zero console errors, no horizontal scroll at 390 or 1280 px. A long
  selector previously forced 602 px of scroll; fixed with `minmax(0, 1fr)` and wrapping.
  Escaping is covered by `test/html.test.ts`.)_

### Step 3 â€” Baseline flow

- `audit --update-baseline`, then edit a budget to force a failure, then `audit`.
- Confirm exit code 1 and a readable delta.
- Confirm a baseline with a different `runs` value is ignored with a warning.
- **Acceptance:** pass/fail/exit-code matrix in `docs/budgets.md` is true. _(Verified
  2026-11-02 with a temporary config: first `--update-baseline` exits 0, the next run reports
  deltas and exits 0, a lowered baseline exits 1 with `â†³ regressed +38.7% vs baseline`, an
  over-max-but-improving metric exits 0 with `â†³ over max â€¦ but not a regression`, and a
  different `--runs` count warns and ignores the baseline. Failures, warnings and ratchet
  passes now print their reason in the terminal, HTML and Markdown reports.)_

### Step 4 â€” Fixture site + integration tests

Create `test/fixtures/site/` with:

- a large hero image that is _not_ preloaded (late LCP),
- an element injected after load that shifts layout (CLS),
- an `<img>` without `alt` and a low-contrast paragraph (axe),
- a ~200 KB script (weight budget).

Serve it from a tiny Node server in the test. Run one audit and assert the report JSON.
Keep the fixture deterministic: no external requests, fixed dimensions.

- **Acceptance:** `npm test` covers extraction, compare and an end-to-end audit behind
  `PULSE_E2E=1` so CI without Chrome can skip it. _(Verified 2026-11-02. The fixture lives in
  `test/flows/fixture.ts` and generates the heavy assets in memory. Measured: LCP 2.40 s on
  `img.hero`, CLS 0.075, JS 220 KB, images 161 KB, 4 requests, 3 axe nodes. `test/flows/`
  covers init, pass/fail/`--no-fail`, baseline seeding, deltas, run-count mismatch, new axe
  debt, `init --from`, desktop and a packed install. 16 flow tests pass with
  `npm run test:e2e`; 5 no-Chrome flow tests run in `npm test`.)_

### Step 5 â€” Flakiness

- Run the same URL 10 times on CI and record variance per metric.
- Add a note to the docs for metrics that exceed 10% variance.
- Consider `runs: 5` guidance for GitHub-hosted runners.
- **Acceptance:** zero false failures across 20 consecutive runs of an unchanged page.
- **Local observations (2026-11-02):** live portfolio LCP stayed in 1.51â€“1.66 s across runs
  (about 5% spread); TBT ranged 0â€“133 ms but is already `warn`; requests, JS, images and a11y
  node count were stable. The fixture produced the expected pass/fail outcome throughout the
  15 flow tests (~20 Lighthouse runs). No unexpected pass/fail flips were observed. A real
  GitHub-hosted runner sample is still needed for the 20-run acceptance.

### Step 6 â€” GitHub Action (dropped)

The owner chose `npx @mtlh/pulse-audit` as the only delivery path. Do not ship a composite action or
Marketplace release. The old action file and its contract test were removed. CI for this repo
still runs `npm run test:e2e`; consumers call the CLI from their own runner.

### Step 7 â€” Docs and packaging

- README GIF: failing audit â†’ failing PR â†’ report.
- `npm pack --dry-run`; confirm only `dist`, `README.md` and `LICENSE` ship.
- Add `repository`, `homepage`, `bugs`, `keywords` to `package.json`.
- `npm publish --access public` (done; `0.1.0` live after npm staged-release approval).
- Tag `v0.1.0`; Marketplace release for the action.
- **Acceptance:** `npx @mtlh/pulse-audit@0.1.0 --version` works on a clean machine.

### Step 8 â€” Dogfood

- Add a PortfolioV2 CI step that runs `npx @mtlh/pulse-audit audit`.
- Baseline `main`, then open a throwaway PR that adds a large image.
- Record the before/after numbers for the portfolio case study.
- **Acceptance:** the portfolio PR fails for the right reason, and the report explains why.

---

## 8. Technical notes and traps

### Lighthouse

- Lighthouse 12 is ESM. `import lighthouse from 'lighthouse'` and `import * as chromeLauncher
from 'chrome-launcher'`.
- `lighthouse()` returns `RunnerResult | undefined`; guard it.
- Use one Chrome instance for all runs, then `chrome.kill()` in `finally`.
- `onlyCategories: ['performance', 'accessibility']` keeps runs faster; do not enable SEO/best
  practices.
- The `network-requests` audit items expose `transferSize` (compressed, what users download)
  and `resourceSize` (uncompressed). Budgets use `transferSize`.
- `throttlingMethod: 'simulate'` is the stable CI choice. Do not use `devtools` throttling for
  baselines.
- LCP element comes from `audits['lcp-breakdown-insight'].details.items` (the node item) in
  Lighthouse 13. The Lighthouse 12 `largest-contentful-paint-element` shapes (nested and
  flat) are still handled.
- Axe results are already in the accessibility category. `scoreDisplayMode` values to ignore:
  `notApplicable`, `manual`, `informative`. Count `score < 1` audits as violations.

### Comparison

- `regression` is a percentage. A metric fails on regression only if `max` is also breached
  **or** there is no baseline. See `docs/budgets.md`.
- `tbt` defaults to `warn` because CI variance is high.
- A11y delta is keyed `${ruleId}::${selector}`. Two identical selectors in different contexts
  collapse; add `failureSummary` as a third key if that becomes a real false negative.
- `maxNew` is only gated when a comparable baseline exists. Before that, existing violations
  count against `maxViolations` but not against `maxNew`, so establishing a baseline does not
  fail on inherited debt. A present-but-incomparable baseline behaves like no baseline.

### Baseline

- Store `preset`, `runs`, `lighthouseVersion` in every result.
- `comparableBaseline()` returns null on mismatch. Never compare across Lighthouse majors.
- Baseline file: `{ version: 3, results: { [preset::url]: AuditResult }, apiResults: { [api::METHOD::url]: ApiResult } }`.
  v1 and v2 files migrate on read. UI and API baselines are keyed separately.
- Do not commit `.pulse/`; it is gitignored.

### Distribution

- The package is published as `@mtlh/pulse-audit`; the binary is `pulse`. Consumers should run
  `npx @mtlh/pulse-audit@0.2.1 ...`.
- Lighthouse is a **devDependency**: it is bundled into `dist/` by `npm run build`. Do not move it
  back to runtime dependencies, and do not publish without a build. See `docs/packaging.md`.
- `.github/workflows/release.yml` publishes from `main` only when `package.json` has a version
  not already on npm, waits for registry propagation, then tags and creates a GitHub release.
  It requires the `NPM_TOKEN` repository secret (or trusted publishing configured on npm).
  If npm stages the version, approve it on npmjs.com and re-run the workflow.
- No composite action ships. Keep it that way unless the owner asks for one again.
- A missing baseline is not fatal: the first run records inherited debt and `--update-baseline`
  seeds it. Pull-request runs compare against the saved file.
- `--github-output` writes `report-path` and `failed` to `$GITHUB_OUTPUT`, which works in any
  GitHub Actions job without a custom action.

### Testing

- `npm test` builds, then runs unit tests and no-Chrome flows. Chrome/package files are skipped
  by `describe.skipIf`.
- `npm run test:e2e` sets `PULSE_E2E=1` and `PULSE_PACKAGE=1`, builds, and runs `test/flows`
  through `vitest.flows.config.ts`. Flow files are split by scenario and run in up to four
  parallel workers, so a slow audit does not block the rest of the suite.
- `test/flows/fixture.ts` serves a deterministic page entirely from memory. Missing alt text,
  low contrast, a 160 KB SVG hero and a 220 KB script give stable LCP, CLS, weight and axe
  signals with no external requests.
- Lighthouse full-page screenshots are disabled (`disableFullPageScreenshot`) because Pulse never
  reads them. That saves about a second per run and leaves metrics and axe results unchanged.
- Warm-up defaults to `navigate`: one plain Chrome page load via `puppeteer-core`, which warms
  DNS, TLS, the server and the JS compiler without a Lighthouse trace or axe pass. Use a full
  warm-up to restore the discarded Lighthouse run, or none to measure a cold browser. The
  navigation warm-up is capped at 10 s so a stalled third-party request cannot delay the
  measured runs.
- `timeoutMs` defaults to Lighthouse's own 45 s `maxWaitForLoad` (not 120 s). Every retry adds
  another full timeout, so a stalled page used to turn a three-run audit into a ten-minute job.
  The audit prints one progress line per warm-up and measured run, including its duration, so
  CI logs show where the time goes.
- Lighthouse and `puppeteer-core` are imported lazily inside `runAudit`, and the import runs in
  parallel with the Chrome launch. Non-audit commands (`doctor`, `baseline`, `--version`) and
  library imports therefore start in about 100 ms instead of 1.7 s.
- `npm run battle-test` runs `init --from`, baseline update/compare and a forced regression
  against `https://mtlh.vercel.app/`. It writes `.pulse/battle-test.md`.
- Flow tests invoke the built `dist/cli.js` in a temp working directory, so they exercise the
  same path as an installed user. `test/flows/package.e2e.test.ts` additionally runs
  `npm pack`, installs the tarball, and audits through the installed package.

### Windows

- `chrome-launcher` usually finds Chrome. If not, set `CHROME_PATH` to
  `C:\Program Files\Google\Chrome\Application\chrome.exe`.
- The CLI writes `.pulse/` relative to the current directory.

### WSL

- WSL needs a **Linux** Chrome/Chromium inside the distro. A Windows `chrome.exe` is not a
  reliable Lighthouse target because its DevTools port lives on the Windows side.
- `src/chrome.ts` detects WSL, checks `CHROME_PATH`, `chrome-launcher` installs, and
  Linux/snap/Flatpak fallbacks (`/usr/bin/google-chrome`, `/snap/bin/chromium`, etc.).
- `pulse doctor` reports the detected binary and warns when `CHROME_PATH` points at `.exe`.
- Chrome keeps its renderer sandbox unless the environment cannot start one: WSL, a
  container, or uid 0. `PULSE_CHROME_NO_SANDBOX=1` opts out explicitly, and
  `pulse doctor` reports the active mode.

### Report

- Inline everything. No CDN, no fonts, no chart library.
- Escape every value that came from the audited page (URLs, selectors, snippets). `escapeHtml`
  in `format.ts`.
- The report should pass its own budget: < 100 KB, no layout shift, system fonts.

### Naming

- The public package is `@mtlh/pulse-audit` (the unscoped `pulse-audit` was not used).
- Binary name `pulse` is fine within the package, but a global install can collide with other
  tools. Document `npx @mtlh/pulse-audit` as the primary invocation.

---

## 9. Dogfood data from the portfolio

Measured with `PortfolioV2/perf/cdp-trace.mjs` on 2026-11-02: mobile, 4x CPU throttle, 3G.

| Metric                 | Value                              | Note                                      |
| ---------------------- | ---------------------------------- | ----------------------------------------- |
| LCP                    | 1.33 s                             | hero CSS background image; late discovery |
| CLS                    | 0.0012                             | already excellent                         |
| Long task              | 190 ms at 1.68 s                   | one main-thread block remains             |
| Requests               | 81                                 | ~27 individual skill-icon SVGs            |
| Third party            | `ghchart.rshah.org` at 752 ms TTFB | on the critical path                      |
| HTML / CSS / router JS | 15.5 KB / 19.3 KB / 5.6 KB         | base is lean                              |

Use these as the starting point for `.pulse.json` (already seeded) and the case study. Likely
fixes: `<img fetchpriority="high">` + preload for the hero, sprite/inline the skill icons,
self-host the GitHub chart, then re-baseline and tighten `requests` from 90 to ~55.

---

## 10. Definition of done for the scaffold â†’ v0.1

- [x] `npm install && npm run typecheck && npm test && npm run build` all pass.
- [x] A live audit of `https://mtlh.vercel.app/` produces a report (runs=1).
- [x] A 3-run audit exercises the median path.
- [x] The fixture site proves a pass and a fail with the expected exit code.
- [x] HTML report works offline at 390 px and 1280 px, under 100 KB.
- [ ] No false failures across 20 identical CI runs.
- [x] No composite action; npx is the delivery path.
- [ ] README has a working quick start and a GIF.
- [x] `npm pack` is clean (dist, README, LICENSE only); published on npm; tagged `v0.1.0`.
- [ ] PortfolioV2 runs the action and has before/after numbers.

---

## 11. Copy-paste brief for the next agent

> You are continuing `pulse-audit` at its repository checkout. Read
> `HANDOFF.md` first. Steps 1-4 are complete and v0.1.0 is live on npm. The delivery path is
> `npx @mtlh/pulse-audit`; there is no composite action. `npm run test:e2e` runs the 16 flow tests
> (including a packed install) and `npm run battle-test` exercises the live portfolio. Your next
> jobs are Step 5 (flakiness/variance) and Step 7 (README GIF, tag maintenance). Use
> `pulse init --from <url>` as the primary adoption path: it measures the page and writes
> minimums with headroom. Keep `npm run typecheck`, `npm test` and `npm run test:e2e` green.
> Report exact commands run and any new budget defaults.
>
> The package's purpose is to be the one central place where a team defines minimum performance,
> weight and accessibility, and one command that verifies them. Prefer changes that make the
> config clearer and the pass/fail reason more obvious over new measurement features.

---

## 12. Useful commands

```powershell
npm install
npm run typecheck
npm test
npm run test:e2e
npm run battle-test
npm run build
node dist/cli.js --help
node dist/cli.js init --from https://mtlh.vercel.app --force
node dist/cli.js audit --runs 1 --update-baseline
node dist/cli.js audit --runs 3
npm pack --dry-run
npx @mtlh/pulse-audit@0.1.0 --version
```

Reference trace tooling in the portfolio:

```powershell
cd <PortfolioV2 checkout>
node perf/cdp-trace.mjs
node perf/analyze-mainthread.mjs
```
