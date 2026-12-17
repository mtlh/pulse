# CI: build the branch, compare against main's baseline

Pulse is a regression gate, and a regression gate only means something when both sides of the
comparison ran the same kind of build in the same kind of environment. That gives three rules:

1. **The PR job audits the PR branch's own build** — the web bundle served locally, or the
   packaged exe for a probe — never the deployed production site.
2. **Only a job on `main` writes a baseline.** It builds merged `main` the same way, audits it
   locally, and stores the result as a workflow artifact.
3. **The PR job downloads that baseline read-only and compares.** It never passes
   `--update-baseline`: a job that records its own baseline compares against itself and always
   passes.

Auditing production from a PR measures yesterday's deployed code. A branch that adds 500 kB of
JavaScript or a new accessibility violation looks green, because production does not contain it
yet. The only delta such a run can ever report is production changing between the baseline
capture and the PR run — deployment and third-party drift, attributed to the wrong change.

```
push to main ──► pulse-baseline.yml ──build main──► serve localhost:4173 ──► audit --update-baseline
                                                    └─► artifact: pulse-baseline (baseline.json)

pull_request ──► pulse-pr.yml ──build branch──► serve localhost:4173 ──► download pulse-baseline artifact
                                                    └─► audit --require-baseline ──► fail on regression
```

There is deliberately no composite action: Pulse ships as `npx @mtlh/pulse-audit` (see HANDOFF
§2). Each consuming repository carries the two small workflow files below and adapts the
build/preview steps to its framework. Keep the Pulse version **identical** in both files — a
baseline captured with one Pulse/Lighthouse major is ignored by another (see
[budgets.md](budgets.md#ci-variance)).

## The committed config stays canonical

Keep production URLs in `.pulse.json`. They are the canonical paths a human audits locally
(`pulse audit` on your laptop audits the live site, which is the right adoption flow), and the
CI jobs leave the file untouched.

`--base-url <origin>` swaps the origin only at fetch time; paths, query strings, presets, run
counts and budgets are unchanged, and every result keeps the **canonical configured URL**.
Because baseline entries are keyed by `preset::url` (pages) and `api::METHOD::url` (APIs), a
baseline captured while serving `main` on `127.0.0.1:4173` matches a PR audit served from a
different localhost port or a per-PR preview host. No generated config and no origin rewriting
in the workflow.

The other two flags own the local server lifecycle: `--start "<command>"` launches the
production build in a shell, `--wait-for <url>` waits until it answers 2xx (up to 60 s), the
audit runs, and the process tree is always stopped afterwards — including on failure or
SIGINT. `--wait-for` can also be used alone when the server is started by an earlier workflow
step.

## Baseline workflow (push to `main`)

```yaml
# .github/workflows/pulse-baseline.yml
name: Pulse baseline

# Records the baseline for merged main. This workflow is the only writer of
# baseline.json; pulse-pr.yml only ever reads the artifact it uploads.
on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read
  actions: read

env:
  PULSE_VERSION: '0.4.0'
  PULSE_BASE_URL: http://127.0.0.1:4173

jobs:
  baseline:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - run: npm ci

      # Build THIS branch (main) into its production bundle.
      - run: npm run build

      # Download the previous main baseline so the report and step summary show
      # the benchmark delta across merges before this run overwrites the
      # artifact. The first run has no previous artifact and seeds one.
      - name: Download previous main baseline
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          run_id=$(gh run list --workflow pulse-baseline.yml --branch main \
            --status success --limit 1 \
            --json databaseId --jq '.[0].databaseId')
          if [ -n "$run_id" ] && [ "$run_id" != "null" ]; then
            mkdir -p .pulse
            if ! gh run download "$run_id" --name pulse-baseline --dir .pulse; then
              rm -f .pulse/baseline.json
              echo "::warning::Could not download the previous main baseline; recording a fresh capture."
            fi
          else
            echo "No previous successful pulse-baseline run on main; seeding the first baseline."
          fi

      # Capture, do not gate: PRs already passed the gate before merging, so
      # this job records merged main with --fail-on none. The report still
      # shows deltas against the previous main baseline. An audit that cannot
      # run at all still fails the job (exit 2) and no partial baseline is
      # written, so the previous artifact stays in place.
      - name: Record the baseline from the main build
        run: |
          npx "@mtlh/pulse-audit@$PULSE_VERSION" audit \
            --base-url "$PULSE_BASE_URL" \
            --start "npm run preview -- --host 127.0.0.1 --port 4173" \
            --wait-for "$PULSE_BASE_URL/" \
            --update-baseline \
            --fail-on none \
            --summary "$GITHUB_STEP_SUMMARY"

      - uses: actions/upload-artifact@v4
        with:
          name: pulse-baseline
          path: .pulse/baseline.json
          if-no-files-found: error
          retention-days: 90
```

Replace the `npm run preview -- --host 127.0.0.1 --port 4173` start command with your
framework's equivalent (`next start -p 4173`, a static server over `dist/`, …). It must serve
the **production** build, not a dev server.

Two consequences to accept before adopting this:

- **A direct push to `main` rebaselines silently.** The capture job records whatever merged,
  regressed or not, because its job is recording. Protect `main` and require the PR gate;
  don't let people push around it.
- **The first run needs a successful capture before any PR can pass.** If no artifact exists,
  the PR job fails loudly (below) rather than passing on absolute budgets alone. Run
  `pulse-baseline.yml` once via `workflow_dispatch` after adding it.

## PR workflow

```yaml
# .github/workflows/pulse-pr.yml
name: Pulse

on:
  pull_request:

# The PR job only reads: the checkout, and the baseline artifact from main.
# It never writes a baseline and needs no write token.
permissions:
  contents: read
  actions: read

env:
  PULSE_VERSION: '0.4.0'
  PULSE_BASE_URL: http://127.0.0.1:4173

jobs:
  pulse:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm

      # Fail fast, before building, when main has no baseline artifact at all.
      # --require-baseline later checks that the downloaded file has a
      # comparable entry for every target in this PR's config.
      - name: Download main's baseline
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          run_id=$(gh run list --workflow pulse-baseline.yml --branch main \
            --status success --limit 1 \
            --json databaseId --jq '.[0].databaseId')
          if [ -z "$run_id" ] || [ "$run_id" = "null" ]; then
            echo "::error::No successful pulse-baseline run on main. Merge a change to main (or run the Pulse baseline workflow manually) to seed the baseline artifact."
            exit 1
          fi
          gh run download "$run_id" --name pulse-baseline --dir .pulse
          test -s .pulse/baseline.json

      - run: npm ci

      # Build THIS branch — the PR head, not main, not production.
      - run: npm run build

      # No --update-baseline: this run is compared against main's baseline and
      # exits non-zero on a regression or new accessibility debt.
      # --require-baseline fails with exit 2 before Chrome starts if any target
      # is missing from the baseline or incomparable (run count/preset changed).
      - name: Audit the PR build against main's baseline
        run: |
          npx "@mtlh/pulse-audit@$PULSE_VERSION" audit \
            --base-url "$PULSE_BASE_URL" \
            --require-baseline \
            --start "npm run preview -- --host 127.0.0.1 --port 4173" \
            --wait-for "$PULSE_BASE_URL/" \
            --summary "$GITHUB_STEP_SUMMARY" \
            --github-output

      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: pulse-report
          path: .pulse/report.html
          if-no-files-found: warn
```

Notes on the PR job:

- **Forks stay safe.** `contents: read` plus the baseline artifact come from `main`, so a
  fork PR cannot poison the baseline other PRs compare against, and it gets no secrets. If a
  signed-in local route needs a credential, mint a demo/test one scoped to the CI environment
  as a repository secret — fork PRs without it will fail the intended-page guard, which is
  correct behavior, not a reason to fall back to auditing production.
- **The report uploads even on failure** (`if: always()`), which is when you need it.
- Keep job concurrency sane if you also run the flow on every push; the audit itself is the
  slow step (median of N Lighthouse runs per page).

## Electron and other non-web targets

Pages, APIs and `ui` actions all honour `--base-url` (their results keep canonical URLs). Probes
and `command` actions are keyed by name (`probe::<name>`, `action::<name>`) and build the
branch's own executable in both jobs:

```yaml
# In both workflows, before the audit step (after npm ci):
- run: npm run package:electron # replace with your packaging command
  env:
    # The probe config launches "${PULSE_ELECTRON_BINARY}" (see
    # docs/examples/olantis.pulse.json). Point it at the artifact this
    # branch just built — on main and on the PR alike.
    PULSE_ELECTRON_BINARY: ${{ github.workspace }}/release/.../YourApp.exe
```

If the Electron shell loads a web URL, point it at the same server the audit measures. The
workflow already exports `PULSE_BASE_URL`, and config env values expand `${PULSE_*}`:

```json
"env": { "YOURAPP_URL": "${PULSE_BASE_URL}" }
```

Spawn-to-reveal timings are wall-clock, so capture and compare must also use the **same runner
OS and class**: a Windows exe baseline can never gate a Linux run or vice versa.

## Same-environment checklist

Regression percentages are only meaningful when everything except the code is held constant.
Both jobs must agree on:

| Knob                                                 | Why                                                                                                                                                 |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runner image/OS (`runs-on`)                          | CPU speed moves wall-clock and Lighthouse-simulated timings; probe/command timings especially                                                       |
| Pulse version (pinned `npx @mtlh/pulse-audit@x.y.z`) | A Lighthouse major change makes the baseline incomparable and it is ignored                                                                         |
| `runs`, `preset`, `warmup`, `concurrency`            | Baseline comparability requires equal preset, run count and Lighthouse major; concurrency shifts timings slightly (see budgets.md)                  |
| `--base-url` origin/port                             | Only the fetch origin; canonical config URLs key the baseline, so the two jobs may serve different ports/hosts. `--require-baseline` catches drift. |
| Build command                                        | Dev-server audits measure unbundled code; always audit the production build                                                                         |
| Seed data / fixtures / demo auth                     | A dashboard against empty staging data is not the same page                                                                                         |

Size, request-count and accessibility metrics are comparatively portable across environments;
timings (LCP, TTFB, probe milestones, command durations) are not. That asymmetry is why the
capture environment is part of the contract, not a detail. On GitHub-hosted runners use
`"runs": 5` and 10–20% regression tolerances (see [budgets.md](budgets.md#ci-variance)).

## Preview deployments

Because `--base-url` keeps canonical config URLs as baseline keys, ephemeral surfaces work the
same way. Serve the PR's preview deployment (or `vite preview` on any free port) and pass its
origin:

```yaml
- run: npx "@mtlh/pulse-audit@$PULSE_VERSION" audit --base-url "$PREVIEW_URL" --require-baseline
```

The preview must serve the same paths as production (a PR adding `/dashboard` is only measured
if `.pulse.json` already lists `/dashboard`). `--start`/`--wait-for` are optional when the
preview is started by the platform or another workflow step.

## Production is not part of the main flow

The pull-request gate and the main baseline both audit the local production build in the same
environment. They are the comparison that matters; auditing deployed production on `main` adds
a deployment wait, a second baseline and a different latency environment, so keep it out of
the main workflow by default.

If you still want a release check for production-only failures (environment variables, CDN,
middleware, migrations), make it a separate **post-deploy** workflow with its own production
baseline and no merge-blocking job:

- Trigger it from the successful production deployment event for the merged commit
  (`deployment_status` with `state == 'success'` and the production environment), or poll the
  GitHub Deployments API for that commit when deployment events are unavailable. Never let a
  push workflow race the deployment and audit the previous release.
- Audit the committed `.pulse.json` as-is (no `--base-url`) against a **production baseline**
  recorded from the same environment — not the local-build CI baseline. The first run seeds the
  baseline; later runs compare and advance it only after a passing check.
- A post-merge check cannot block a merge that already happened. Report it as a release check:
  the failing job alerts, or opens/updates an issue, and the response is a rollback or a
  follow-up fix.

For a one-off check, run the committed `.pulse.json` manually without `--base-url` and gate
absolute budgets only.

## Anti-patterns

| Setup                                                           | What goes wrong                                                                                    |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| PR job audits the production URL in `.pulse.json`               | Measures the previous release; branch regressions pass                                             |
| PR job runs `--update-baseline`                                 | Compares against itself; always green; fork PRs can poison later comparisons                       |
| PR job omits `--require-baseline`                               | A missing or incomparable artifact silently degrades the gate to absolute budgets only             |
| Baseline committed from a developer laptop                      | Timing drift between the laptop and CI turns into false regressions (or false passes)              |
| Baseline captured from deployed `main`, PR audited on localhost | Different origin, network path, cache headers and data — TTFB/LCP deltas are environment, not code |
| Auto-committing a fresh baseline from the PR job                | Rebaselines over the regression instead of failing it; also creates commit churn and conflicts     |
| Different `runs`/preset/Pulse version in the two jobs           | Baseline is silently incomparable; only absolute budgets remain                                    |
| Auditing a dev server (`npm run dev`)                           | Measures unbundled, unminified code that users never download                                      |
| Rewriting `.pulse.json` in CI                                   | Fights review, and is unnecessary: `--base-url` keeps the committed config canonical               |
| Production audit racing a push workflow against the deployment  | Can audit the previous release; use a deployment event or wait for that commit's deployment first  |

## First-time adoption

1. Commit `.pulse.json` and add both workflows above; adapt the build and `--start` preview
   command (and packaging, if any). Pin the same Pulse version in both files.
2. Run **Pulse baseline** manually (`workflow_dispatch`) so the first artifact exists.
3. Open a throwaway PR that adds a large asset, and confirm the Pulse job fails naming the
   regression and uploads the report. Remove the asset, confirm green.
4. Delete any pre-existing Pulse step that audits production from a PR — keeping both means
   two gates, one of them meaningless, and the meaningless one is the one people quote.

## Troubleshooting

| Symptom                                                               | Fix                                                                                                                                                                                    |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `No successful pulse-baseline run on main`                            | The capture workflow has never succeeded on `main`; run it manually, then re-run the PR job                                                                                            |
| `Missing or unusable baseline for --require-baseline`                 | The artifact lacks an entry for a target in this config, or its run count/preset/Lighthouse major differs. Re-run the baseline workflow on `main`; align the two jobs in the meantime. |
| Baseline ignored warnings (run count/preset/Lighthouse) in the PR log | The two jobs disagree on `runs`, `preset` or Pulse version — align them (PR jobs should use `--require-baseline` so this fails instead of warning)                                     |
| Every PR regresses on timings only                                    | Capture and compare environments differ (runner class, concurrency, seeded data); align per the checklist above                                                                        |
| `start command exited with code …` or `Timed out … waiting for …`     | Pulse prints the captured stdout/stderr tail. Check the preview command serves the production build on the `--wait-for` URL, then re-run                                               |
| `--start requires --wait-for <url>`                                   | Add the readiness URL your server answers 2xx on, e.g. `--wait-for http://127.0.0.1:4173/`                                                                                             |
| `--base-url must be a bare origin`                                    | Pass only scheme + host + port (`http://127.0.0.1:4173`), not a page path; paths stay in `.pulse.json`                                                                                 |
| Signed-in route fails `intendedPage`                                  | The local preview isn't receiving the demo cookie/session (see [budgets.md](budgets.md#intended-page-guard-expect)); production auditing is not the fix                                |
