# Budgets

Pulse compares every audit to three things:

1. **The absolute ceiling** (`max`).
2. **The baseline** captured on the same preset, run count and Lighthouse major.
3. **The tolerable change** (`regression`, a percentage).

Every metric rule needs at least one of `max` or `regression`. A rule with neither is
rejected when the config loads, so a typo cannot silently disable a gate.

## Units

Budgets are stored in normalized numbers, but the config accepts readable values:

| Kind        | Accepted                                 | Examples                   |
| ----------- | ---------------------------------------- | -------------------------- |
| Duration    | ms number, `"2500ms"`, `"2.5s"`, `"1m"`  | `"2.5s"` becomes `2500`    |
| Bytes       | number, `"250000"`, `"250kb"`, `"1.5mb"` | `"250kb"` becomes `256000` |
| Regression  | number or `"10%"`                        | `"10%"` becomes `10`       |
| CLS / count | number or numeric string                 | `0.05`, `90`, `"90"`       |

`kb`/`kib` and `mb`/`mib` both use powers of 1024. `pulse init` serializes normalized numbers
so the config stays valid JSON for editors and review.

## Metrics and defaults

| Key                    | Measures                         | Default severity in generated config |
| ---------------------- | -------------------------------- | ------------------------------------ |
| `lcp`                  | Largest Contentful Paint, ms     | error                                |
| `cls`                  | Cumulative Layout Shift, score   | error                                |
| `tbt`                  | Total Blocking Time, ms          | warn                                 |
| `fcp`                  | First Contentful Paint, ms       | error                                |
| `ttfb`                 | Server response time, ms         | warn                                 |
| `js`                   | JavaScript transfer bytes        | error                                |
| `css`                  | Stylesheet transfer bytes        | warn                                 |
| `fonts`                | Font transfer bytes              | warn                                 |
| `images`               | Image transfer bytes             | warn                                 |
| `total`                | All transfer bytes               | warn                                 |
| `requests`             | Request count                    | error                                |
| `failedRequests`       | Failed subresource requests      | error                                |
| `thirdPartyBytes`      | Third-party transfer bytes       | warn                                 |
| `thirdPartyRequests`   | Third-party request count        | warn                                 |
| `longTasks`            | Main-thread tasks ≥ 50 ms        | warn                                 |
| `thirdPartyMainThread` | Third-party main-thread time, ms | warn                                 |
| `consoleErrors`        | Unique browser console errors    | error                                |
| `a11y`                 | Accessibility violation nodes    | error                                |

`max` is compared against the median of the measured runs. The first run is a warm-up and is
never reported or compared.

`failedRequests` counts subresource requests that returned a 4xx/5xx status or never finished
(`finished: false`). Redirects (3xx) are not failures. It is a correctness gate rather than a
performance warning, so it defaults to `error`.

## Per-URL overrides

A URL entry can be a string or an object. Page-level `preset`, `runs` and `budgets` override
the global values; budget rules deep-merge, so a page can tighten one metric without
restating the rest.

```json
{
  "urls": [
    "https://example.com/",
    {
      "url": "https://example.com/app",
      "preset": "desktop",
      "runs": 5,
      "budgets": {
        "js": { "max": "900kb" },
        "thirdPartyRequests": { "max": 10 }
      }
    }
  ]
}
```

Baselines are keyed by `preset::url`, so the same URL can have independent mobile and desktop
baselines without one overwriting the other.

## Authenticated pages

A page target can carry an `auth` block. Bearer tokens, Basic credentials and cookies are
resolved from the environment at run time and applied to every request in the Lighthouse
run (API targets resolve the same block into their fetch headers):

```json
{
  "urls": [
    {
      "url": "https://staging.example.com/app",
      "auth": { "type": "bearer", "token": "${PULSE_TOKEN}" }
    },
    {
      "url": "https://staging.example.com/admin",
      "auth": { "type": "basic", "username": "${PULSE_USER}", "password": "${PULSE_PASS}" }
    },
    {
      "url": "https://staging.example.com/app",
      "auth": { "type": "cookie", "cookies": [{ "name": "session", "value": "${PULSE_SESSION}" }] }
    }
  ]
}
```

Cookie auth accepts a raw `Cookie` header value (`{ "type": "cookie", "header": "..." }`)
or a `cookies` list of `{ name, value }` pairs, joined as `name=value; …`. It is the right
shape for signed-in surfaces that authenticate with a cookie (a session cookie, or a
demo-mode cookie minted for testing). Prefer a demo/test session scoped to staging over a
real user's session cookie, and rotate it like any other credential: it is sent on every
request in the run.

A missing or empty environment variable fails before Chrome launches, and the secret is never
written to the report or baseline. Only `PULSE_*` names are expanded by default; to use an
existing name such as `API_TOKEN`, list it in `PULSE_ENV_ALLOW` (`API_TOKEN,OTHER_SECRET`) from
the workflow. That keeps a repository-controlled config from reading unrelated CI secrets.
The allowlist only helps when the workflow sets it: a step that runs Pulse through a
repository-controlled script (`npm run audit`) hands that script the environment, and the
script can set `PULSE_ENV_ALLOW` itself. Invoke `pulse` directly from the workflow step when
the repository is not fully trusted.
Because Lighthouse applies the header to every request in the run, use a token scoped to the
staging environment rather than production.

## API endpoints and budgets

`api` entries are measured with a direct HTTP request instead of Lighthouse. They are reported
in a separate **API timings** table and store their own baseline keyed by method and URL. A
config may set `"urls": []` to run API checks only; at least one page URL or API endpoint is
required.

```json
{
  "api": [
    {
      "url": "https://api.example.com/v1/items",
      "method": "GET",
      "auth": { "type": "bearer", "token": "${PULSE_TOKEN}" },
      "runs": 3,
      "timeoutMs": 5000,
      "expectStatus": [200],
      "budgets": {
        "ttfb": { "max": "300ms", "regression": 20 },
        "duration": { "max": "800ms", "regression": 20 },
        "bytes": { "regression": 25, "severity": "warn" }
      }
    }
  ],
  "apiBudgets": {
    "ttfb": { "regression": 20, "severity": "warn" },
    "duration": { "regression": 20, "severity": "warn" }
  }
}
```

| Key        | Measures                              | Default in `apiBudgets` |
| ---------- | ------------------------------------- | ----------------------- |
| `ttfb`     | Time until response headers, ms       | regression 20%, warn    |
| `duration` | Time until the body has been read, ms | regression 20%, warn    |
| `bytes`    | Response body size                    | not gated               |

Per-endpoint budgets deep-merge over `apiBudgets`. Unlike pages, API runs are **not warmed up**:
`runs` requests are executed, so POST/PUT/PATCH/DELETE targets repeat their side effect. Use
`runs: 1` for unsafe methods when that matters. An API baseline is ignored when the measured
run count changes.

HTTP status is always reported. By default 2xx–3xx passes; anything else warns. Set
`expectStatus` to one code or a list of codes to make a mismatch fail instead.

## Intended-page guard (`expect`)

Authentication makes a wrong-page audit worse, not better: if the cookie is missing or
expired, a gated route redirects to sign-in, and the login page can pass every budget.
`expect` on a page target fails loudly in that case:

```json
{
  "url": "https://app.example.com/dashboard",
  "auth": { "type": "cookie", "cookies": [{ "name": "session", "value": "${PULSE_SESSION}" }] },
  "expect": {
    "finalPath": "/dashboard",
    "notFinalPath": "/login",
    "textIncludes": "Signed-in workspace",
    "status": 200
  }
}
```

| Key            | Checked against                                    |
| -------------- | -------------------------------------------------- |
| `finalUrl`     | Exact URL after redirects (Lighthouse-reported)    |
| `finalPath`    | Exact pathname after redirects                     |
| `notFinalPath` | Must not be the final pathname                     |
| `textIncludes` | Substring of the visible body text (pre-run probe) |
| `status`       | Main-document HTTP status (code or list)           |

Any mismatch produces a failing `intendedPage` check naming what was actually audited.
A `textIncludes` expectation that could not be checked (no probe result) also fails —
the guard never silently passes. Set at least one expectation per `expect` block.

## Probes (Electron shells and other external commands)

A `probe` target launches an external command `runs` times and budgets the milestone
timings it writes to a trace file. Electron is the motivating case — spawn, window
visible, view loading, DOM ready, revealed, load complete — but the contract is generic:
command + environment + trace format + mark mapping. See the README's
[Signed-in apps and Electron](../README.md#signed-in-apps-and-electron) section for the
shape, and `docs/examples/olantis.pulse.json` for a complete worked config.

| Key               | Measures                                 | Default severity |
| ----------------- | ---------------------------------------- | ---------------- |
| `windowVisible`   | Spawn → window visible, ms               | warn             |
| `viewLoading`     | Spawn → embedded view starts loading, ms | warn             |
| `domReady`        | Spawn → view DOM ready, ms               | warn             |
| `revealed`        | Spawn → app content revealed, ms         | error            |
| `loadComplete`    | Spawn → load complete, ms                | warn             |
| `loadingToReveal` | View loading → revealed, ms (derived)    | warn             |

`probeBudgets` supplies defaults that each target deep-merges over (regression-only
warnings for `revealed`/`loadComplete`/`loadingToReveal` by default). Probe baselines are
keyed `probe::<name>` and are ignored when the run count changes. Metrics are medians of
the values present across runs; samples and spreads are reported like page runs.

**Missing data fails.** If a probe produces no mapped milestones, the `probeData` check
fails with a diagnosis instead of passing on zeros — including the Electron
single-instance case (only startup marks seen ⇒ a running installed instance holds the
lock and launches quit immediately). A budgeted metric that was never measured fails as
`no data`.

**No web-vs-Electron subtraction.** Lighthouse timings are simulated under throttling;
Electron milestones are real launch wall-clock. Their difference is not a meaningful
"shell overhead". Budget each side for the same URL and use `loadingToReveal` /
`viewLoading` inside the launch to isolate shell cost.

## Generic action budgets (`ui` / `command` / `custom`)

Consumer-defined actions produce a free-form metric bag, so their budgets are
free-form too: metric name → the usual rule, plus optional `label` and
`format` (`ms` by default). See [actions.md](actions.md) for the full model.

```jsonc
"actions": [
  {
    "name": "filter-products",
    "kind": "ui",
    "url": "https://example.com/products",
    "steps": [{ "action": "waitForText", "text": "results", "metric": "resultsVisible" }],
    "budgets": {
      "duration": { "max": "2s", "regression": 20 },
      "resultsVisible": { "max": "1s", "regression": 20, "label": "Results visible" },
      "payloadBytes": { "max": "250kb", "format": "bytes", "severity": "warn" }
    }
  }
]
```

Semantics match page budgets exactly (absolute `max`, baseline `regression`,
severity, strict mode, the ratchet). Two differences: a budgeted metric the
action never produced fails with the action's diagnosis instead of passing on
`0`, and an action with no metrics at all always fails. Action baselines are
keyed `action::<name>` and are comparable only for the same name, kind and
run count. `actionBudgets` at the config root supplies defaults (a
warning-level `duration` regression).

## Why both `max` and `regression`

A pure absolute budget fails on a permanently slow page even when a PR improves it. A pure
regression budget lets a page drift upward forever. Pulse combines them:

| Situation                                         | Result                                       |
| ------------------------------------------------- | -------------------------------------------- |
| Under `max`, small change                         | pass                                         |
| Over `max`, no baseline                           | fail (or warn for a `warn` rule)             |
| Over `max`, but improved versus baseline          | pass, with the overshoot shown in the report |
| Under `max`, but regressed more than `regression` | fail                                         |
| Over `max` and regressed                          | fail                                         |
| Over `max` while improving, with `"strict": true` | fail                                         |

The "over max but improved" case is the ratchet: the tool is a regression gate, not a
compliance auditor. It applies to `error` rules; a `warn` rule that is over `max` but improving
still reports a warning. When a rule has only `max`, there is no tolerance to excuse an
increase, so the metric must stay flat or improve for the ratchet to apply. Set
`"strict": true` (top level, default `false`) when absolute compliance should be enforced now.
In strict mode, absolute breaches on `error` rules fail even when the page improved; warnings
stay warnings.

## Severity

`lcp`, `cls`, `fcp`, `js`, `requests`, `failedRequests`, `consoleErrors` and accessibility
default to `error`. `tbt`, `ttfb`, `css`, `fonts`, `images`, `total`, `longTasks` and the
third-party metrics default to `warn` in the generated config. A failing `warn` check is
reported but does not set a non-zero exit code unless you run with `--fail-on warn`. Override
per rule:

```json
{ "tbt": { "max": "200ms", "severity": "warn" } }
```

## CI variance

For the workflows themselves — building the branch in the PR job, recording the baseline from
merged `main`, and keeping both sides in the same environment — see [ci.md](ci.md). The short
version: a baseline only compares when capture and audit run the same build kind, runner,
preset, run count and Pulse version; timings from different environments are not a regression
signal.

Shared runners are noisier than a laptop. Every measured run is stored in
`AuditResult.samples`, and the terminal, Markdown and HTML reports show a run-spread line
when more than one sample exists.

- Use `"runs": 5` on GitHub-hosted runners; keep `regression` tolerances at 10–20%.
- Prefer leaving `tbt`, `ttfb`, `css`, `fonts`, `total` and third-party metrics as `warn`.
- If a metric swings by more than 10% between identical runs, widen its budget instead of
  disabling the check; a flaky gate teaches people to ignore it.
- Use the spread line to tell a real regression from noise before tightening a budget.
- `--concurrency` only overlaps different URLs; runs for one URL stay sequential and the report
  keeps config order. The default is 2 based on measured drift; use 1 on a small or busy runner.
- A `--fast` report entry has `method: "fast"` and lists its `enforcedBudgets`. Only those
  budgets ran; any timing/console/failed-request/long-task budget escalates to Lighthouse, and a
  fast entry is never written to a baseline.

## Accessibility

`maxViolations` caps the total number of violation nodes. `maxNew` caps nodes that were not
in the baseline; `maxNewByImpact` does the same per axe impact level (`critical`, `serious`,
`moderate`, `minor`). Keys include the rule id, selector and failure summary, so selector
churn does not create fake new debt.

A config generated by `pulse init --from` sets `maxViolations` to the page's current debt and
gates new debt only:

```json
{
  "a11y": {
    "maxViolations": 12,
    "maxNew": 0,
    "maxNewByImpact": { "critical": 0, "serious": 0 }
  }
}
```

The static default config uses `maxViolations: 0`, so a fresh project also has a total ceiling.

A11y rules must set at least one of `maxViolations`, `maxNew` or `maxNewByImpact`. Without a
baseline, nothing counts as new: existing violations are recorded against `maxViolations` but
the first run can seed a baseline without failing on inherited debt. A present but
incomparable baseline behaves like no baseline.

### `ignoreRules`

`ignoreRules` is a list of axe rule ids that are removed from both the audit and the baseline
before comparison. Use it for findings you have explicitly accepted, not to hide a regression:

```json
{ "a11y": { "maxNewByImpact": { "critical": 0 }, "ignoreRules": ["color-contrast"] } }
```

Ignored rules also disappear from the displayed violation count, so the report and the gate
cannot disagree.

## Choosing numbers

`pulse init --from https://example.com` measures the page with the configured run count and
applies headroom, so you start from a definition the page can actually hit. Review and
tighten it once fixes land.

| Metric                  | Headroom applied by `init --from`                                                         |
| ----------------------- | ----------------------------------------------------------------------------------------- |
| LCP                     | current + 500 ms (minimum 1000 ms)                                                        |
| CLS                     | 0.05 (or current + 0.02)                                                                  |
| TBT                     | current + 100 ms (minimum 200 ms), warning                                                |
| FCP                     | current + 500 ms (minimum 1800 ms)                                                        |
| TTFB                    | current + 200 ms (minimum 800 ms), warning                                                |
| JavaScript              | current + 20%, minimum 50 KB                                                              |
| CSS                     | current + 20%, minimum 100 KB, warning                                                    |
| Fonts                   | current + 20%, minimum 300 KB, warning                                                    |
| Images                  | current + 20%, minimum 100 KB                                                             |
| Total                   | current + 20%, minimum 1.5 MB, warning                                                    |
| Requests                | current + 10 (minimum 20)                                                                 |
| Failed requests         | today's count as `max` with `regression: 0`, so inherited failures pass and new ones fail |
| Third-party bytes       | current + 20%, minimum 300 KB, warning                                                    |
| Third-party requests    | current + 10, minimum 20, warning                                                         |
| Long tasks              | current + 2 (minimum 10), regression 20%, warning                                         |
| Third-party main thread | current + 20% rounded up to 50 ms, minimum 200 ms, warning                                |
| Console errors          | today's unique count, with `regression: 0` so any new error fails                         |
| A11y                    | `maxNew: 0`, critical/serious buckets at 0, `maxViolations` equal to today's count        |

Tighten after the first fixes land. A budget you cannot hit is a budget people disable.
