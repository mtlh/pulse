# Pulse audit

**Performance, accessibility and page-weight budgets that survive CI.**

> Top-level project in the [pulse monorepo](../README.md): run commands from this `audit/` directory.

Pulse audits the build under test (in CI: the branch built and served locally), compares the
result to a baseline recorded from the merged `main` build, and fails the pull request only
when something got worse — with a report that names the element, request or axe rule
responsible. See [docs/ci.md](docs/ci.md) for the CI pattern; auditing production from a PR
cannot work, because the branch's changes are not deployed yet.

> **Status: v0.4.0 is the current release.** Install/run with
> `npx @mtlh/pulse-audit@0.4.0`. It adds CI build-compare flags: `--base-url` (fetch a
> locally built/preview origin while keeping canonical config URLs as baseline keys),
> `--require-baseline` (fail before Chrome when a target's baseline entry is missing or
> incomparable) and `--start` / `--wait-for` (own a local preview server's lifecycle). On
> top of v0.3.0's consumer-defined actions (UI step sequences, timed shell commands and
> programmatic custom drivers), baseline v3, readable config units, per-URL budgets,
> authenticated UI/API timing checks, cookie auth, the intended-page guard, Electron probes
> and WSL support. Monorepo: `github.com/mtlh/pulse` (this project lives in `audit/`).
>
> v0.4.0 requires Node >= 22.19.0, the minimum for Lighthouse 13.

## Why another performance tool

Lighthouse CI can assert budgets. Unlighthouse crawls. pa11y-ci checks accessibility. Size
Limit checks JavaScript. None of them give you one budget file, one report, and one CI check
covering speed, accessibility and page weight — compared against the branch you are about to
merge into.

Pulse is the workflow layer, not a new measurement engine. It uses Lighthouse for the audit
and focuses on:

- **Baseline deltas** instead of flaky absolute scores.
- **Median of N runs**, with a navigation warm-up and the spread reported.
- **New accessibility violations**, broken down by impact, so existing debt does not block
  adoption.
- **Authenticated pages and APIs**, with bearer tokens, Basic credentials or cookies from
  the environment and separate UI/API/probe tables. A cookie-gated signed-in app (and an
  Electron shell loading it) audits like any other target — see
  [Signed-in apps and Electron](#signed-in-apps-and-electron).
- **Consumer-defined actions** — UI step sequences, shell commands or arbitrary
  custom drivers — benchmarked with the same medians, baselines and budgets.
- **One self-contained HTML report** you can attach to a PR.
- **One config file** that defines every minimum in one place.

## Quick start

```bash
# 1. Create a config, measured from the page you care about
npx @mtlh/pulse-audit@0.4.0 init --from https://example.com

# 2. First run establishes the baseline
npx @mtlh/pulse-audit@0.4.0 audit --update-baseline

# 3. Verify and open the report
npx @mtlh/pulse-audit@0.4.0 audit
# .pulse/report.html
```

During development:

```bash
npm run dev -- init https://example.com
npm run dev -- audit
npm test
npm run lint
npm run typecheck
```

Chrome must be installed. Pulse uses `chrome-launcher`; set `CHROME_PATH` if Chrome is not in
the default location. Run `pulse doctor` to check Node, Chrome, the config, the baseline,
the report directory and URL reachability in one screen.

## WSL

Pulse runs inside the WSL distro, so it needs a **Linux** Chrome/Chromium in that distro. A
Windows `chrome.exe` is not a reliable target: its DevTools port lives on the Windows side and
WSL usually cannot reach it. Install Chrome for Linux:

```bash
wget https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
sudo apt install ./google-chrome-stable_current_amd64.deb
```

Chromium installed through snap (`/snap/bin/chromium`) or Flatpak is also detected. If the
binary lives somewhere else, point at it explicitly:

```bash
export CHROME_PATH=/usr/bin/google-chrome
pulse doctor
```

`pulse doctor` reports when it detects WSL, whether the Chrome binary is a Linux build, and
where it was found. Pulse keeps Chrome's renderer sandbox enabled by default and adds
`--no-sandbox` only where Chrome cannot start it (WSL, containers and root); `pulse doctor`
shows which mode is active, and `PULSE_CHROME_NO_SANDBOX=1` opts in anywhere else.
`--disable-dev-shm-usage` is always passed.

## Config

Every budget accepts readable units. Durations can be numbers of milliseconds or strings such
as `"2.5s"`; bytes can be numbers or `"250kb"` / `"1.5mb"` (1 KB = 1024 bytes); regressions
are percentages (`10` or `"10%"`); CLS and counts are numbers.

```json
{
  "preset": "mobile",
  "runs": 3,
  "strict": false,
  "retries": 1,
  "timeoutMs": 45000,
  "warmup": "navigate",
  "concurrency": 2,
  "urls": [
    "https://example.com/",
    {
      "url": "https://staging.example.com/app",
      "preset": "desktop",
      "runs": 5,
      "auth": { "type": "bearer", "token": "${PULSE_TOKEN}" },
      "budgets": {
        "js": { "max": "900kb" },
        "thirdPartyRequests": { "max": 10 }
      }
    }
  ],
  "api": [
    {
      "url": "https://api.example.com/v1/items",
      "method": "GET",
      "auth": { "type": "bearer", "token": "${PULSE_TOKEN}" },
      "runs": 3,
      "expectStatus": [200],
      "budgets": {
        "ttfb": { "max": "300ms", "regression": 20 },
        "duration": { "max": "800ms", "regression": 20 }
      }
    }
  ],
  "apiBudgets": {
    "ttfb": { "regression": 20, "severity": "warn" },
    "duration": { "regression": 20, "severity": "warn" }
  },
  "budgets": {
    "lcp": { "max": "2.5s", "regression": "10%" },
    "cls": { "max": 0.05, "regression": 20 },
    "tbt": { "max": "200ms", "severity": "warn" },
    "fcp": { "max": "1.8s", "regression": 15 },
    "ttfb": { "max": "800ms", "regression": 20, "severity": "warn" },
    "js": { "max": "250kb" },
    "css": { "max": "100kb", "severity": "warn" },
    "fonts": { "max": "300kb", "severity": "warn" },
    "images": { "max": "600kb" },
    "total": { "max": "1.5mb", "severity": "warn" },
    "requests": { "max": 90 },
    "failedRequests": { "max": 0, "regression": 0 },
    "thirdPartyBytes": { "max": "300kb", "severity": "warn" },
    "thirdPartyRequests": { "max": 20, "severity": "warn" },
    "a11y": {
      "maxViolations": 0,
      "maxNew": 0,
      "maxNewByImpact": { "critical": 0, "serious": 0 }
    }
  },
  "report": { "outDir": ".pulse" }
}
```

- `urls` entries may be plain strings or objects with `preset`, `runs`, `auth` and `budgets`
  overrides. Page budgets deep-merge over the global block. An API-only project can set
  `"urls": []`; every config needs at least one page URL or API endpoint.
- `api` entries are measured with Node's `fetch`, not Lighthouse. They support `method`,
  `headers`, `body`, `auth`, `runs`, `timeoutMs`, `expectStatus` and their own `budgets`.
  `apiBudgets` supplies defaults that each endpoint deep-merges over. The response body is
  streamed only to count its bytes: a body larger than 10 MiB fails that endpoint with a
  clear error instead of buffering an unbounded response in the audit job.
- `auth` is `{ "type": "bearer", "token": "..." }`,
  `{ "type": "basic", "username": "...", "password": "..." }`, or cookie auth:
  `{ "type": "cookie", "header": "session=${PULSE_COOKIE}" }` or
  `{ "type": "cookie", "cookies": [{ "name": "olantis_demo", "value": "${PULSE_DEMO_VALUE}" }] }`.
  Values support `${ENV_VAR}` expansion, so secrets stay in CI. Only names starting with
  `PULSE_` are expanded; another name has to be listed in `PULSE_ENV_ALLOW`
  (comma-separated), which the workflow sets. A repository-controlled config therefore
  cannot read unrelated CI secrets. Set it in the workflow, not in a `package.json` script
  that the repository controls. Authentication is resolved at run time and is never written
  to the report or baseline. Cookie auth works for page and API targets alike; a raw
  `header` value is sent as-is, a `cookies` list is joined as `name=value` pairs.
- Authenticated page audits send the header to every request in the Lighthouse run, including
  third-party requests. Use a token (or cookie) scoped to the staging/test environment —
  for a signed-in app, prefer a demo/test session cookie over a real user's session.
- `expect` guards that the audited page is the intended one. Without it, a gated route
  that redirects to sign-in can audit the login page and look green:

  ```json
  {
    "url": "https://app.example.com/dashboard",
    "auth": { "type": "cookie", "cookies": [{ "name": "session", "value": "${PULSE_SESSION}" }] },
    "expect": { "finalPath": "/dashboard", "notFinalPath": "/login", "textIncludes": "Workspace" }
  }
  ```

  `finalUrl` (exact), `finalPath`, `notFinalPath`, `status` (main-document HTTP status)
  and `textIncludes` (a substring of the visible body text, checked by one pre-run
  navigation in the same browser) are all verified. Any mismatch is a failing
  `intendedPage` check whose reason names the page that was actually audited.

- API runs are not warmed up: `runs` requests are executed, so POST/PUT/PATCH/DELETE targets
  repeat their side effect. Use `runs: 1` for unsafe methods when that matters.
- `strict: true` makes an absolute `max` breach fail even when the metric improved versus
  the baseline. Warnings stay warnings. Without `strict`, an `error` rule that is over `max`
  but improving passes as a ratchet; a `warn` rule still reports a warning.
- `retries` is the number of extra attempts after a failed Lighthouse or API request
  (default `1`).
- `timeoutMs` maps to Lighthouse `maxWaitForLoad` and to the API request timeout
  (default `45000`, Lighthouse's own page-load default). A page that cannot reach a quiet
  network in that window is usually waiting on a stalled third-party request; waiting longer
  only slows CI, and every retry doubles the delay.
- `warmup` controls what happens before the measured page runs. `"navigate"` (default)
  preloads the page once in a plain Chrome tab, which warms DNS, TLS, the server and the JS
  compiler without paying for a full Lighthouse audit. `"full"` keeps the old behaviour of
  running and discarding a complete Lighthouse run; `"none"` starts cold. The first measured
  run is still reported like any other, so the median is unchanged. API endpoints are not
  warmed up. The navigation warm-up is capped at 10 s, so a stalled page cannot delay the
  measured runs indefinitely.
- `audit` prints one progress line for the warm-up and for each measured run (`run 1/3 6.2s`),
  so a slow audit is visible in CI instead of looking hung between the start line and the
  report. With more than one URL each line is prefixed with the URL, so overlapping runs stay
  attributable.
- `concurrency` is the maximum number of **different URLs** audited at once (default `2`,
  range `1`–`8`). Runs for one URL always stay sequential, and the report keeps config order.
  Concurrency `1` reuses one Chrome for every URL in the invocation. Values above `1` use one
  Chrome plus one worker lane per URL because Chrome allows only one tracing session at a time;
  set `concurrency: 1` on a small CI runner or when you want the most conservative timings.
- A rule must set `max` or `regression`; an accessibility rule must set `maxViolations`,
  `maxNew` or `maxNewByImpact`. Inert rules are rejected at load time.

Metrics: LCP, CLS, TBT, FCP, TTFB, JavaScript, CSS, fonts, images, total transfer weight,
requests, failed requests, third-party bytes, third-party requests, third-party main-thread
time, long main-thread tasks, console errors, and accessibility violations. A request counts as
failed when it returns 4xx/5xx or never finishes; redirects do not count. API results add TTFB,
total duration, HTTP status and response body bytes. Each audit also stores one sample per
measured run so the report can show min/median/max spread.

### Consumer-defined actions

Beyond URLs and API endpoints, consumers can declare **actions** — what to
run — and Pulse owns the benchmarking around them (N runs, medians, baselines
keyed `action::<name>`, budgets, reports, exit code). `page`, `api` and
`probe` actions alias the pipelines above; `ui` runs declarative Puppeteer
steps (click/fill/waitFor/…) in Chrome and times each named step; `command`
times any shell command and harvests a JSON metric bag it writes; and
programmatically, a `custom` action wraps any driver (Playwright Electron,
a native binary, …) via `runCustomAction` ([docs/actions.md](docs/actions.md)):

```jsonc
{
  "urls": [],
  "actions": [
    { "name": "home", "kind": "page", "url": "https://example.com/" },
    {
      "name": "filter-products",
      "kind": "ui",
      "url": "https://example.com/products",
      "steps": [
        { "action": "click", "selector": "[data-filter='sale']", "metric": "filterClicked" },
        { "action": "waitForText", "text": "results", "metric": "resultsVisible" },
      ],
      "budgets": {
        "duration": { "max": "2s", "regression": 20 },
        "resultsVisible": { "max": "1s", "regression": 20, "label": "Results visible" },
      },
    },
  ],
}
```

Full example configs live in [docs/examples/](docs/examples/) (`olantis.pulse.json`
for signed-in pages + an Electron probe, `portfolio.pulse.json` for a page
audit + UI action + build timing).

### UI and API tables

The terminal, Markdown and HTML reports keep **UI pages** and **API timings** in separate
tables. API checks report TTFB, total duration, HTTP status and response size, and compare
against an API baseline keyed by method and URL. A status outside 2xx–3xx warns by default;
set `expectStatus` on the endpoint to make a specific code or list of codes a hard check.
API baselines are ignored when the measured run count changes, just like UI baselines.

Read [docs/budgets.md](https://github.com/mtlh/pulse/blob/main/audit/docs/budgets.md) for the
exact pass/fail semantics, impact buckets and `ignoreRules`.

## Signed-in apps and Electron

Two gaps hide the product surface from a public-page audit: the signed-in app sits behind
a cookie, and the desktop shell is not a browser page at all. Both are covered without
hardcoding any one app.

**Cookie auth + the intended-page guard** (above) audits a signed-in route: Pulse sends
the cookie, and `expect` fails the run if it lands on sign-in instead of the app.

**Probes** measure anything Pulse can launch. A probe target names a command, the
environment that turns its tracing on, and a trace file format; Pulse launches it `runs`
times, reads the milestone marks, and budgets them like page metrics (median of N,
baselines, spreads, every reporter). The motivating case is an Electron shell: launch the
app binary with its startup trace on, map its marks to probe metrics, and gate
spawn → window visible / view loading / DOM ready / revealed / load complete. A generic
command → trace-file contract keeps the runner app-agnostic: any tool that can write
JSONL marks (or a flat JSON metrics object) to a file is a probe.

```json
{
  "probe": [
    {
      "name": "electron-shell",
      "url": "https://app.example.com",
      "command": "${PULSE_ELECTRON_BINARY}",
      "args": ["."],
      "cwd": "${PULSE_APP_DIR}",
      "env": {
        "APP_STARTUP_TRACE": "1",
        "APP_STARTUP_TRACE_FILE": "${PULSE_PROBE_TRACE_FILE}",
        "APP_PROFILE": "${PULSE_PROBE_PROFILE_DIR}"
      },
      "runs": 3,
      "freshProfile": true,
      "trace": {
        "format": "jsonl",
        "prefix": "APP-TRACE ",
        "marks": {
          "windowVisible": "window:shown",
          "viewLoading": "view:did-start-loading",
          "revealed": "view:revealed",
          "loadComplete": "view:did-finish-load"
        }
      },
      "waitForMarks": ["view:revealed", "view:did-finish-load"],
      "budgets": { "revealed": { "max": "1200ms", "regression": 20 } }
    }
  ]
}
```

Per run, `${PULSE_PROBE_TRACE_FILE}`, `${PULSE_PROBE_PROFILE_DIR}` and
`${PULSE_PROBE_INDEX}` are substituted in `command`/`args`/`cwd`/`env` values before
normal `${ENV_VAR}` expansion. With `freshProfile: true` every run gets a brand-new
profile directory (first-launch numbers); otherwise one throwaway profile is reused for
the target's runs. Pulse polls the trace file, stops when every `waitForMarks` event has
been seen (or the process exits, or `timeoutMs` elapses), then terminates the process
tree. `ELECTRON_RUN_AS_NODE` is dropped from the child environment unless the target sets
it explicitly — terminals and agents commonly export it, which silently turns Electron
into plain Node.

Empty probe data **fails**, loudly: if a run produces no mapped milestones, the
`probeData` check fails with a diagnosis (including the classic Electron case — only
startup marks seen means a running installed instance likely holds the single-instance
lock and every launch quit immediately). A budgeted metric that was never measured fails
as `no data` rather than passing on a fake zero. Probe baselines are keyed
`probe::<name>` and compare only at equal run counts, like pages and APIs.

There is deliberately **no web-vs-Electron subtraction**. Lighthouse numbers are simulated
(mobile throttling applied to a trace) while Electron milestones are real wall-clock
launch time; subtracting one from the other produces a confident, meaningless delta. The
comparable numbers already exist: budget the web page and the Electron milestones
separately for the same URL, and use `loadingToReveal` (view loading → revealed, inside
the Electron launch) and the spawn → view-loading milestone when you need to isolate what
the shell itself costs before the web content even starts.

Worked example: [docs/examples/olantis.pulse.json](https://github.com/mtlh/pulse/blob/main/audit/docs/examples/olantis.pulse.json)
audits the Olantis landing page, its cookie-gated `/dashboard` (demo session), and the
Electron shell against the deployed site, with budgets derived from measured medians
(landing LCP ≈ 0.93 s; signed-in dashboard LCP ≈ 1.08 s; Electron spawn → revealed
≈ 0.6–0.7 s, spawn → load complete ≈ 0.8 s on the dogfood machine, 2026-12-15).

Interaction/INP scripting (clicking through the signed-in app) is **out of scope**: there
is no scripted-interaction target, and none of the above pretends to measure it. Page
load, signed-in bootstrap and shell launch are what Pulse gates today.

## Speed: Chrome reuse, concurrency and `--fast`

### One Chrome per audit command

`pulse audit` launches Chrome once, warms it up, and reuses it for every URL's warm-up and
measured runs. `runAudit(url, options)` still launches and kills its own browser, so library
callers see no change.

Measured on a Windows dev box (16 logical cores, Lighthouse 13.6, Node 24), **4 in-memory
fixture URLs, 3 runs each, navigate warm-up**:

| Version                     | Wall time | Chrome launches |
| --------------------------- | --------: | --------------: |
| Before (one Chrome per URL) |    62.0 s |               4 |
| After, `--concurrency 1`    |    58.7 s |               1 |
| After, `--concurrency 2`    |    30.2 s |               2 |

Reusing one Chrome saves about 0.7 s per extra URL; overlapping URLs at concurrency 2 roughly
halves wall time again. The commands used were:

```bash
node dist/cli.js audit --concurrency 1   # and --concurrency 2, and the pre-change build
npx tsx scripts/bench.mjs --fixture 4 --runs 3 --concurrency 2
```

### Concurrency drift

Lighthouse's `simulate` throttling observes real main-thread work and then simulates the
network, so parallel Chromes can inflate the observed timings. The default was chosen from
measurements, not intuition. Median of four URLs, `runs: 3`, navigate warm-up:

| Target  | Concurrency |     LCP |  CLS |  TBT |     FCP |    TTFB |   Bytes | Requests | Wall time |
| ------- | ----------: | ------: | ---: | ---: | ------: | ------: | ------: | -------: | --------: |
| Fixture |           1 | 2401 ms | .075 | 0 ms | 1801 ms |  0–1 ms | 391,925 |        4 |    58.3 s |
| Fixture |           2 | 2401 ms | .075 | 0 ms | 1801 ms |  0–1 ms | 391,925 |        4 |    31.2 s |
| Fixture |           4 | 2401 ms | .075 | 0 ms | 1801 ms |  0–1 ms | 391,925 |        4 |    18.8 s |
| Live    |           1 | 1226 ms |    0 | 0 ms | 1002 ms | 20.5 ms |  97,456 |        8 |    64.6 s |
| Live    |           2 | 1229 ms |    0 | 0 ms | 1004 ms | 22.5 ms |  97,411 |        8 |    35.1 s |
| Live    |           4 | 1229 ms |    0 | 0 ms | 1010 ms | 21.0 ms |  97,340 |        8 |    21.3 s |

The largest median drift was **+0.25% LCP** at concurrency 2 and 4 on the live page; the TTFB
change was a 2 ms absolute move on a 20 ms warning-level metric. No pass/fail check flipped at
any level. The default is **2**: it was the highest level that stays comfortably inside the 5%
bound while matching the two vCPUs most hosted runners expose. Concurrency 4 also measured
inside the bound on this 16-core box, but remains opt-in (`--concurrency 4`) because it will
over-subscribe a small runner. Keep `concurrency: 1` when the timings themselves are the
subject of the run or the machine has fewer than two free cores.

Reproduce the table:

```bash
npm run build
npx tsx scripts/bench.mjs --fixture 4 --runs 3 --concurrency 1 --json
npx tsx scripts/bench.mjs --url https://mtlh.vercel.app/ --runs 3 --concurrency 2 --json
```

`scripts/bench.mjs` prints Chrome/import startup, each warm-up and measured run, browser
shutdown and report assembly, plus the resulting metrics.

### `--fast` (opt-in local pre-check)

`pulse audit --fast` loads the page once in Chrome, measures the byte/request profile and runs
the exact axe bundle Lighthouse depends on. It skips the 5–6 s Lighthouse pipeline only when it
can prove the result is safe:

- a comparable baseline must exist, and the axe rule/node-count fingerprint must match it;
- every configured size/count budget must be comfortably inside its max (not within 10%) and
  inside its regression tolerance;
- if any timing metric (`lcp`, `cls`, `tbt`, `fcp`, `ttfb`), `failedRequests`, `longTasks`,
  `thirdPartyMainThread` or `consoleErrors` has a budget, the pre-check escalates immediately,
  because those numbers cannot be compared to a Lighthouse baseline without Lighthouse;
- any navigation error, changed a11y finding, near-limit budget or missing baseline escalates
  to a full Lighthouse run for that URL.

The command always prints a warning because performance budgets are **not fully enforced** in
this mode. `--fast` never writes a baseline (`--update-baseline` is ignored with a warning), and
fast report entries carry `method: "fast"` plus the `enforcedBudgets` list in terminal, HTML,
Markdown and JSON output. Do not use it in CI examples; it exists for local dev loops where a
clean size/a11y-only config can skip Lighthouse. `--fast` runs URLs one at a time and ignores
`--concurrency`.

### Self-audit: Pulse measures its own CLI

Pulse dogfoods itself. A `command` action in this repo's `.pulse.json` runs
`scripts/cli-bench.mjs`, which times cold-process startup of `--version`, `--help`,
`doctor --skip-network` and a library import (one discarded warm-up, median of 7), plus the
`dist` size, and budgets them like any other target. Measured on the Windows dev box
(Node 24, 2026-12-15): `--version` ~66 ms, `--help` ~90 ms, `doctor` ~260 ms, library import
~100 ms, `dist` 21.4 MB. The ceilings in config are several times those medians, so CI only
fails on a real startup regression.

`.pulse-self.json` is the same action as an actions-only config, without the live-site
audit, and the `cli-perf` CI job runs it on every pull request. No baseline is committed,
so CI enforces the absolute ceilings; a local `pulse audit -c .pulse-self.json
--update-baseline` seeds `.pulse-self/baseline.json` and adds regression deltas on top.
Run `npm run build` first: the bench measures `dist/` exactly as shipped. Adding a heavy
eager import to the CLI or library entry point shows up here immediately — historically
`--version` stays fast because command implementations load lazily, and this gate is what
keeps it that way.

## CLI

```
pulse init [urls...]        Create .pulse.json
  --from <url>              Measure this URL with the configured run count and derive budgets
  --out <path>              Config path (default .pulse.json)
  --force                   Overwrite an existing config

pulse audit [url]           Audit and compare
  -c, --config <path>       Config path (default .pulse.json)
  -r, --runs <n>            Measured runs (UI discards one warm-up; API runs exactly n)
      --preset <preset>     mobile or desktop
      --baseline <path>     Baseline file
      --out <dir>           Report output directory
      --summary <path>      Write a Markdown summary (the pulse block is replaced)
      --retries <n>         Extra attempts after a failed Lighthouse run or API request
      --timeout <ms>        Lighthouse maxWaitForLoad and API request timeout
      --warmup <mode>       Warm-up for page runs: navigate (default), full or none
      --concurrency <n>     Audit up to n page URLs at once (default 2, range 1-8)
      --base-url <origin>   Fetch page/API/UI targets from this origin; keep canonical URLs as baseline keys
      --require-baseline    Fail before auditing when any target has no comparable baseline entry
      --start <command>     Start a local server (requires --wait-for); stopped after the audit
      --wait-for <url>      Wait for this URL to answer 2xx before auditing (up to 60 s)
      --fast                Cheap local pre-check; escalates when it cannot prove a clean result
      --github-output       Write report-path and counts to $GITHUB_OUTPUT
      --update-baseline     Save this run as the baseline
      --json                Print only the report JSON to stdout
      --quiet               Suppress the table and paths
      --fail-on <level>     error (default), warn or none
      --no-fail             Alias for --fail-on none

pulse baseline show         Show preset, URL, capturedAt, runs, LCP and Lighthouse version
  --baseline <path>         Baseline file (default .pulse/baseline.json)

pulse baseline prune        Remove entries that are no longer in the config
  -c, --config <path>       Config path (default .pulse.json)
  --baseline <path>         Baseline file (defaults to the config report outDir)
  --dry-run                 Show what would be removed without writing

pulse doctor                Check Node, Chrome, config, baseline, report dir and URLs
  -c, --config <path>       Config path (default .pulse.json)
  --baseline <path>         Baseline file (defaults to the config report outDir)
  --skip-network            Skip URL reachability checks
```

`--json` keeps stdout machine-readable: the report is the only thing printed there, while
progress, paths and warnings go to stderr. `--quiet` suppresses the table, paths and warnings
but keeps errors and a failure line; JSON output still prints. The `--fast` warning is always
printed, even with `--quiet` or `--json`, because it changes what the gate enforces. The
Markdown summary escapes page-controlled text (page and request URLs, console messages,
long-task attribution), so an audited page cannot inject links, images, headings or fake
status lines into `$GITHUB_STEP_SUMMARY`.

`--fast` is deliberately excluded from the CI examples: it is a local pre-check, not a
replacement for the full Lighthouse gate.

### Exit codes

| Code | Meaning                                                                                             |
| ---- | --------------------------------------------------------------------------------------------------- |
| `0`  | Every check passed, or `--fail-on none` / `--no-fail` was used.                                     |
| `1`  | A check failed, or any check warned while `--fail-on warn` is set.                                  |
| `2`  | Config or tool error, or one or more URLs could not be audited. Successful URLs are still reported. |

A partial baseline is never written: `--update-baseline` is skipped when any URL fails to
audit.

## Breaking changes in 0.2.0

- **Baseline v3.** Page results are keyed by `preset::url`, so mobile and desktop baselines
  coexist. API results are stored separately and keyed by `api::METHOD::url`. Version 1 and 2
  files are migrated automatically on read and rewritten as version 3 on the next
  `--update-baseline`; no manual action is required.
- **`runAudit` API.** `runAudit(url, config)` became
  `runAudit(url, { preset, runs, retries, timeoutMs, auth })`.
- **`buildReport` API.** Positional arguments became `buildReport(inputs)` where each input is
  `{ result, baseline, config }` with the per-URL resolved config.
- `AuditMetrics` gained `fcp`, `ttfb`, `css`, `fonts`, `total`, `thirdPartyBytes` and
  `thirdPartyRequests`; `AuditResult` gained `samples` and `thirdPartyHeaviest`.
- **Report JSON schema v3.** `PulseReport.version` is `"3"` and adds `apiResults` for API
  endpoints. `presets`, expanded metrics and samples are retained.
- `--summary` now replaces its `<!-- pulse:start -->` block instead of appending a duplicate
  section.

## Report schema v5

`PulseReport.version` is `"5"`. v5 adds `probeResults` (external-probe entries, kept
separate like `apiResults`). Each UI report entry also carries `method` (`"lighthouse"`
or `"fast"`) and, for fast entries, `enforcedBudgets`. Page audits record `finalUrl` and
`mainDocumentStatus`; when a target declares `expect.textIncludes`, the audit also carries
`documentTitle` and `contentMatched`.

Baselines are still version 3 (now with an optional `probeResults` map); the report
version is independent of the baseline format.

## Use in CI

> **Build the branch; never audit production from a PR.** A pull-request job that audits the
> deployed site measures the previous release — the branch's regressions are not in it yet, so
> they pass. The gate that works compares two local builds on the same runner class:
> a job on `main` records the baseline from the merged `main` build, and the PR job builds the
> branch, serves it on localhost, and compares against that baseline without ever updating it.
> [docs/ci.md](docs/ci.md) is the canonical setup, with copy-paste workflows for both jobs,
> the Electron/exe variant, and the anti-patterns to avoid.

Pulse is a CLI, so it works in any runner that has Node and Chrome. The CI flags carry most
jobs:

```yaml
# main: record the baseline from the merged main build
- run: |
    npx @mtlh/pulse-audit@0.4.0 audit \
      --base-url http://127.0.0.1:4173 \
      --start "npm run preview -- --host 127.0.0.1 --port 4173" \
      --wait-for http://127.0.0.1:4173/ \
      --update-baseline --fail-on none --summary "$GITHUB_STEP_SUMMARY"

# pull requests: audit the PR build against main's baseline
- run: |
    npx @mtlh/pulse-audit@0.4.0 audit \
      --base-url http://127.0.0.1:4173 \
      --require-baseline \
      --start "npm run preview -- --host 127.0.0.1 --port 4173" \
      --wait-for http://127.0.0.1:4173/ \
      --summary "$GITHUB_STEP_SUMMARY" --github-output
```

- `--base-url` fetches the configured page/API/UI targets from the local build while keeping
  canonical config URLs as baseline keys, so `main` and PR jobs (or preview deployments) compare
  against each other regardless of host/port.
- `--require-baseline` exits 2 before Chrome or any `--start` server runs when a target has no
  comparable entry in the downloaded baseline — the PR job cannot silently degrade to absolute
  budgets only.
- `--start` / `--wait-for` start the local preview in a shell, wait up to 60 s for a 2xx, and
  always stop the process tree when the audit finishes.

`--github-output` appends `report-path`, `failed`, `failed-count`, `warned-count` and
`audit-errors` to `$GITHUB_OUTPUT`, so later steps can upload the HTML report or branch on the
result. `failed` is true when any check failed or any URL could not be audited. A value that
contains a newline (a report path comes from the config, which a pull request can edit) is
written with GitHub's delimiter syntax, so it cannot forge or replace another output.

CI does not audit deployed production: the PR gate and the main baseline compare local
production builds in the same environment, and each main run can report its delta against the
previous main baseline. If you need a deployed-site check, keep it as a separate post-deploy
release check with its own production baseline (see [docs/ci.md](docs/ci.md)); it is not the PR
gate. Use `pulse baseline prune` when a URL leaves the config.

## Releasing

Bump `version` in `package.json`, commit, and push to `main`:

```bash
npm version patch --no-git-tag-version
git commit -am "v$(node -p "require('./package.json').version")"
git push
```

`.github/workflows/release.yml` runs the checks, publishes only if that version is not already
on npm, waits for the registry, then creates the matching Git tag and GitHub release. The
workflow needs an `NPM_TOKEN` repository secret with publish rights to `@mtlh`. If npm stages
the version for review, approve it on npmjs.com and re-run the workflow.

## Testing

```bash
npm run lint      # strict type-aware ESLint rules
npm run format:check
npm run typecheck
npm test          # unit tests + no-Chrome user flows
npm run test:e2e  # fixture audits, baseline flow, packed install
npm run battle-test  # live portfolio sequence
npm run bench -- --fixture 4 --runs 3 --concurrency 2  # per-phase timings
```

`eslint.config.js` enables `typescript-eslint`'s strict type-aware presets plus explicit
correctness rules: no floating promises, no explicit `any` anywhere (tests included), exhaustive
switches, import cycles, atomic async updates and promise-rejection errors. `npm run lint` also
runs `jscpd` over `src`, `scripts` and `test` and fails on duplicated blocks (6+ lines / 80+
tokens), while Prettier (`npm run format:check`) keeps formatting uniform. CI runs the same
`npm run lint` and format gates as the build and test jobs.

`npm run typecheck` runs TypeScript 7's native `tsc` from `@typescript/native` directly. The
`typescript` name stays on the 6.x compatibility release because `typescript-eslint` and
tsup's declaration build still import the compiler API, which TypeScript 7.0 does not ship.
The explicit binary path keeps the check on 7 even when the 6.x API package also exposes a
`tsc` bin.

The E2E suite uses a deterministic local fixture (`test/flows/fixture.ts`) with a slow hero
image, injected layout shift, missing alt text and a 220 KB script. Chrome is required;
`npm test` skips those flows when `PULSE_E2E` is not set. `npm run test:e2e` also covers
multi-URL concurrency and the `--fast` escalation path. `npm run battle-test` writes
`.pulse/battle-test.md` with the derived minimums, verified metrics and forced-regression
result. Benchmark the local fixture with `npx tsx scripts/bench.mjs --fixture 4` or point it at
a URL/config with `--url` / `--config`.

## Security

Pulse executes the pages it audits, so treat the audited URL and a pull request's config and
baseline as untrusted. [SECURITY.md](SECURITY.md) explains how to report a vulnerability, and
[docs/security.md](docs/security.md) records the threat model, the November 2026 review and the
residual risks. `pulse doctor` reports whether Chrome's renderer sandbox is active.

## Architecture

The metric list, budget schema, labels, formatting and fast-path classification all derive
from one registry (`src/metrics.ts`), and every reporter renders through the shared
`CheckView` (`src/checks.ts`). See [docs/architecture.md](docs/architecture.md) for the
module boundaries and the checklist for adding a metric.

## Layout

```
src/
  cli.ts            command wiring
  doctor.ts         environment and project checks
  chrome.ts         Chrome/WSL detection and fallbacks
  version.ts        version read from package.json
  metrics.ts        metric registry: keys, labels, formats, parsers, fast lanes
  checks.ts         check presentation shared by every reporter
  config.ts         zod schema, units, defaults and per-URL resolution
  auth.ts           ${ENV_VAR} expansion, bearer/basic headers
  runner.ts         chrome-launcher + Lighthouse, audit session, worker lanes, median of N
  audit-worker.ts   one concurrency lane: its own Chrome and Lighthouse module
  scheduler.ts      bounded, order-preserving concurrency
  fast.ts           opt-in axe/network pre-check and escalation rules
  api.ts            authenticated fetch timing, median of N
  probe.ts          external command probes (for example Electron launches) via trace files
  actions.ts        consumer-defined ui/command/custom actions, median of N metric bags
  extract.ts        LHR → the metrics Pulse cares about
  compare.ts        budget + baseline evaluation for UI, API, probes and actions
  report.ts         report assembly
  baseline.ts       baseline read/write/migration, comparability
  format.ts         value formatting and HTML escaping
  reporters/        terminal, JSON, Markdown, self-contained HTML, shared spread
  util/             files, errors, guards, requests, text, units, median, variance, a11y
test/               unit tests + CLI/user flows
```

## License

MIT
