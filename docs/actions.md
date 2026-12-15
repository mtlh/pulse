# Consumer-defined actions

Pulse measures five things natively — Lighthouse page loads, API timings and
external probes (for example an Electron launch). **Actions** generalise that:
the consumer declares _what to run_, and Pulse owns everything around it:

- N sequential runs with retries and a per-run timeout
- per-metric medians and min/median/max spread
- a baseline keyed `action::<name>` (comparable only for the same name, kind
  and run count), with the same `max`/`regression`/`severity` semantics and the
  same ratchet as page budgets
- terminal, Markdown, HTML and JSON reporting, and the `pulse audit` exit code

```jsonc
"actions": [
  { "name": "home",        "kind": "page",  "url": "https://example.com/" },
  { "name": "search-api",  "kind": "api",   "url": "https://api.example.com/search" },
  { "name": "electron",    "kind": "probe", "command": "…", "trace": { … } },
  { "name": "filter-list", "kind": "ui",    "url": "…", "steps": [ … ] },
  { "name": "build",       "kind": "command", "command": "npm", "args": ["run", "build"] }
]
```

Action names are required, unique, and are the baseline identity — rename an
action and its baseline no longer applies (the next run re-seeds it).

## Kinds

| Kind      | Runs                                           | Metrics                                              | Budgets               |
| --------- | ---------------------------------------------- | ---------------------------------------------------- | --------------------- |
| `page`    | Lighthouse, exactly like a `urls` entry        | the full page registry (LCP, CLS, weight, a11y, …)   | `BudgetSet`           |
| `api`     | `fetch`, exactly like an `api` entry           | `ttfb`, `duration`, `bytes`, `status`                | `ApiBudgetSet`        |
| `probe`   | external command + trace file, like `probe`    | the probe milestone registry                         | `ProbeBudgetSet`      |
| `ui`      | declarative Puppeteer steps in headless Chrome | `duration` plus one entry per named step             | free-form (see below) |
| `command` | a shell command, timed                         | `duration` plus any JSON metrics the command reports | free-form             |
| `custom`  | consumer code (programmatic API only)          | whatever the executor returns                        | free-form             |

`page`/`api`/`probe` actions are aliases: they resolve into the existing
`urls`/`api`/`probe` lists, so their baselines (`preset::url`,
`api::METHOD::url`, `probe::<name>`), reports and exit codes are unchanged.
Only `ui`, `command` and `custom` use the generic action pipeline
(`action::<name>` baselines, an **Actions** section in every report).

A config may consist of actions alone (`"urls": []` with a non-empty
`actions` list is valid).

## UI actions

Declarative steps run in a fresh page per run (one browser per action).
Unless the first step is a `navigate`, an implicit navigation to the action
`url` runs first. Auth headers and the `expect` guard work as they do for
page targets. Each step is timed and recorded under its `metric` name
(defaults shown); the whole run is always recorded as `duration`.

| Step          | Fields                                                                | Default metric |
| ------------- | --------------------------------------------------------------------- | -------------- |
| `navigate`    | `url?`, `waitUntil?` (`load` \| `domcontentloaded` \| `networkidle0`) | `navigation`   |
| `click`       | `selector`                                                            | `click`        |
| `fill`        | `selector`, `value` (supports `${ENV_VAR}`)                           | `fill`         |
| `press`       | `key`                                                                 | `press`        |
| `waitFor`     | `selector`, `timeoutMs?`                                              | `waitFor`      |
| `waitForText` | `text`, `timeoutMs?`                                                  | `waitForText`  |
| `waitForUrl`  | `includes`, `timeoutMs?`                                              | `waitForUrl`   |
| `scroll`      | `selector` or `y`                                                     | `scroll`       |
| `wait`        | `ms`                                                                  | `wait`         |

```jsonc
{
  "name": "filter-products",
  "label": "Filter products",
  "kind": "ui",
  "url": "https://shop.example.com/products",
  "steps": [
    { "action": "click", "selector": "[data-filter='sale']", "metric": "filterClicked" },
    { "action": "waitForText", "text": "results", "metric": "resultsVisible" },
  ],
  "budgets": {
    "duration": { "max": "2s", "regression": 20 },
    "filterClicked": { "max": "300ms", "severity": "warn" },
    "resultsVisible": { "max": "1s", "regression": 20, "label": "Results visible" },
  },
}
```

UI actions measure _interaction timings in an unthrottled Chrome_ — they are
not Lighthouse audits. For LCP/CLS/weight/a11y of a route, use a `page`
action (optionally both: the page action gates the load, the UI action gates
the interaction).

## Command actions

Anything executable can be benchmarked:

```jsonc
{
  "name": "build",
  "kind": "command",
  "command": "npm",
  "args": ["run", "build"],
  "runs": 3,
  "budgets": { "duration": { "max": "2m", "regression": 25, "severity": "warn" } },
}
```

`duration` (wall-clock per run) is always recorded. For richer numbers the
command can write a JSON metric bag to `${PULSE_ACTION_METRICS_FILE}` (also
exported in the environment, with `${PULSE_ACTION_INDEX}` per run):

```json
{ "coldStart": 412, "windowVisible": 300 }
```

or `{ "metrics": { … } }`, or print such an object on stdout. A non-zero exit
is an audit error (exit code 2), never a fast fake sample.

## Generic budgets

`ui`/`command`/`custom` budgets are free-form: metric name → rule, where a
rule is the usual `{ max, regression, severity }` plus optional `label` and
`format` (`ms` default, or `bytes`/`count`/`score`). `max` accepts readable
units (`"2.5s"`, `"250kb"`). A budgeted metric the action never produced
fails with the action's diagnosis instead of passing on `0`; an action that
produced no metrics at all always fails. `actionBudgets` at the config root
supplies defaults (a warning-level `duration` regression) that per-action
budgets merge over.

## Custom actions (programmatic)

For drivers Pulse does not ship — Playwright's Electron launcher, a native
benchmark binary, a mobile simulator — define the action in TypeScript. The
consumer owns the driver; Pulse owns runs, medians, baselines, budgets,
reports and the exit code:

```ts
import { _electron as electron } from 'playwright';
import { buildReport, compareActionResult, runCustomAction, writeHtmlReport } from '@mtlh/pulse-audit';

const result = await runCustomAction({
  name: 'electron-cold-start',
  label: 'Electron cold start',
  runs: 5,
  timeoutMs: 30_000,
  retries: 1,
  execute: async () => {
    const started = performance.now();
    const app = await electron.launch({ args: ['.'] });
    const windowVisible = performance.now() - started;
    const page = await app.firstWindow();
    await page.waitForSelector('[data-ready]', { timeout: 20_000 });
    const revealed = performance.now() - started;
    await app.close();
    return { duration: revealed, windowVisible }; // or just `revealed` for { duration }
  },
});

const checks = compareActionResult(result, baselineFromFile, {
  budgets: {
    duration: { max: '3s', regression: 20, label: 'Cold start' },
    windowVisible: { max: '1s', severity: 'warn' },
  },
});
```

`runCustomAction` returns the same `ActionResult` the CLI reporters render;
pair it with `buildReport([], [], [], [{ result, baseline, budgets }])` and
the HTML/Markdown/terminal reporters exactly as the CLI does.

## Notes and limits

- Generic actions run **sequentially** (after pages, APIs and probes), in
  config order. One failing action never discards the others; any action
  error blocks `--update-baseline` and exits 2.
- `--runs` overrides every target kind, including actions; `--fast` only
  affects page targets and does not skip actions.
- Secrets: `auth`/fill values support the same `${ENV_VAR}` allowlist
  discipline as page auth and are never written to reports or baselines.
  Command `env` values are resolved at run time and likewise never reported.
- `runs` replays side effects for `api`/`ui`/`command` actions exactly as it
  does for API targets — use `runs: 1` for non-idempotent actions.
