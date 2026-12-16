# CI: build the branch, compare against main's baseline

Pulse is a regression gate, and a regression gate only means something when both sides of the
comparison ran the same kind of build in the same kind of environment. That gives three rules:

1. **The PR job audits the PR branch's own build** — the web bundle served on localhost, or the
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
                                                    └─► audit (no --update-baseline) ──► fail on regression
```

There is deliberately no composite action: Pulse ships as `npx @mtlh/pulse-audit` (see HANDOFF
§2). Each consuming repository carries the two small workflow files below and adapts the
build/preview steps to its framework. Keep the Pulse version **identical** in both files — a
baseline captured with one Pulse/Lighthouse major is ignored by another (see
[budgets.md](budgets.md#ci-variance)).

## The committed config stays canonical

Keep production URLs in `.pulse.json`. They are the canonical paths a human audits locally
(`pulse audit` on your laptop audits the live site, which is the right adoption flow), and the
CI jobs rewrite only the origin to the local preview server. Paths, presets, run counts and
budgets are identical in both jobs, because baseline entries are keyed by `preset::url`
(pages) and `api::METHOD::url` (APIs): if the rewritten URL differed between the main capture
and the PR audit, the baseline lookup would miss and regression gating would silently degrade
to absolute budgets only. That is why both jobs pin the **same** localhost origin,
`http://127.0.0.1:4173`.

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

env:
  PULSE_VERSION: '0.3.0'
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

      # Build THIS branch (main) and serve its production build locally.
      # Replace the preview command with your framework's equivalent
      # (`vite preview`, `next start -p 4173`, a static server over dist/, …).
      - run: npm run build
      - name: Start the production preview
        run: |
          nohup npm run preview -- --host 127.0.0.1 --port 4173 >preview.log 2>&1 &
          for attempt in $(seq 1 30); do
            if curl -fsS "$PULSE_BASE_URL/" >/dev/null 2>&1; then exit 0; fi
            sleep 2
          done
          cat preview.log
          exit 1

      # Rewrite every target origin in the committed config to the preview
      # server, keeping paths. The committed .pulse.json is not modified.
      - name: Point the config at the local preview
        run: |
          python3 - <<'PY'
          import json, os
          from urllib.parse import urlsplit

          base = os.environ["PULSE_BASE_URL"].rstrip("/")

          def rewrite(value):
              if not isinstance(value, str) or "${" in value:
                  return value
              if value.startswith(("http://", "https://")):
                  parts = urlsplit(value)
                  query = ("?" + parts.query) if parts.query else ""
                  return base + (parts.path or "/") + query
              return value

          def walk(node):
              if isinstance(node, dict):
                  return {k: (rewrite(v) if k == "url" else walk(v)) for k, v in node.items()}
              if isinstance(node, list):
                  return [rewrite(v) if isinstance(v, str) else walk(v) for v in node]
              return node

          with open(".pulse.json") as f:
              config = walk(json.load(f))
          with open(".pulse-ci.json", "w") as f:
              json.dump(config, f, indent=2)
          PY

      # Capture, do not gate: PRs already passed the gate before merging, so
      # this job records merged main with --fail-on none. An audit that cannot
      # run at all still fails the job (exit 2) and no partial baseline is
      # written, so the previous artifact stays in place.
      - name: Record the baseline from the main build
        run: |
          npx "@mtlh/pulse-audit@$PULSE_VERSION" audit \
            -c .pulse-ci.json \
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

Two consequences to accept before adopting this:

- **A direct push to `main` rebaselines silently.** The capture job records whatever merged,
  regressed or not, because its job is recording. Protect `main` and require the PR gate;
  don't let people push around it.
- **The first run needs a successful capture before any PR can pass.** If no artifact exists,
  the PR job fails loudly (below) rather than passing on absolute budgets alone. Run
  `pulse-baseline.yml` once via `workflow_dispatch` after adding it.

## The PR job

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
  PULSE_VERSION: '0.3.0'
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

      # Fail fast, before building, when main has no usable baseline. A PR
      # run without one would degrade to absolute budgets only and could
      # pass while regressing — silently is the one unacceptable outcome.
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
          python3 - <<'PY'
          import json, sys
          with open(".pulse/baseline.json") as f:
              baseline = json.load(f)
          sections = ("results", "apiResults", "probeResults", "actionResults")
          if not any(baseline.get(s) for s in sections):
              sys.exit("::error::Downloaded baseline has no entries; the config targets may have changed. Re-run the Pulse baseline workflow on main.")
          PY

      - run: npm ci

      # Build THIS branch — the PR head, not main, not production — and serve
      # its production build on the same pinned origin the baseline used.
      # Replace the preview command with your framework's equivalent.
      - run: npm run build
      - name: Start the production preview
        run: |
          nohup npm run preview -- --host 127.0.0.1 --port 4173 >preview.log 2>&1 &
          for attempt in $(seq 1 30); do
            if curl -fsS "$PULSE_BASE_URL/" >/dev/null 2>&1; then exit 0; fi
            sleep 2
          done
          cat preview.log
          exit 1

      # Same origin rewrite as the baseline job. The identical snippet in
      # both files is what makes the baseline keys line up.
      - name: Point the config at the local preview
        run: |
          python3 - <<'PY'
          import json, os
          from urllib.parse import urlsplit

          base = os.environ["PULSE_BASE_URL"].rstrip("/")

          def rewrite(value):
              if not isinstance(value, str) or "${" in value:
                  return value
              if value.startswith(("http://", "https://")):
                  parts = urlsplit(value)
                  query = ("?" + parts.query) if parts.query else ""
                  return base + (parts.path or "/") + query
              return value

          def walk(node):
              if isinstance(node, dict):
                  return {k: (rewrite(v) if k == "url" else walk(v)) for k, v in node.items()}
              if isinstance(node, list):
                  return [rewrite(v) if isinstance(v, str) else walk(v) for v in node]
              return node

          with open(".pulse.json") as f:
              config = walk(json.load(f))
          with open(".pulse-ci.json", "w") as f:
              json.dump(config, f, indent=2)
          PY

      # No --update-baseline: this run is compared against main's baseline
      # and exits non-zero on a regression or new accessibility debt.
      - name: Audit the PR build against main's baseline
        run: |
          npx "@mtlh/pulse-audit@$PULSE_VERSION" audit \
            -c .pulse-ci.json \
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

Probes and `command` actions need no origin rewrite — their baselines are keyed by name
(`probe::<name>`, `action::<name>`), and their commands already support `${ENV}` expansion.
The CI obligation is the same: build the exe from the branch in both jobs, identically.

```yaml
# In both workflows, before the audit step (after npm ci):
- run: npm run package:electron # replace with your packaging command
  env:
    # The probe config launches "${PULSE_ELECTRON_BINARY}" (see
    # docs/examples/olantis.pulse.json). Point it at the artifact this
    # branch just built — on main and on the PR alike.
    PULSE_ELECTRON_BINARY: ${{ github.workspace }}/release/.../YourApp.exe
```

If the shell loads a web URL, set that load URL to the same pinned preview origin in both
jobs (e.g. `YourApp_ELECTRON_URL=http://127.0.0.1:4173` in the probe's `env` block via a
`${PULSE_BASE_URL}`-style variable your app reads, or a CI-generated config). Spawn-to-reveal
timings are wall-clock, so capture and compare must also use the **same runner OS and class**:
a Windows exe baseline can never gate a Linux run or vice versa.

## Same-environment checklist

Regression percentages are only meaningful when everything except the code is held constant.
Both jobs must agree on:

| Knob                                                 | Why                                                                                                                                |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Runner image/OS (`runs-on`)                          | CPU speed moves wall-clock and Lighthouse-simulated timings; probe/command timings especially                                      |
| Pulse version (pinned `npx @mtlh/pulse-audit@x.y.z`) | A Lighthouse major change makes the baseline incomparable and it is ignored                                                        |
| `runs`, `preset`, `warmup`, `concurrency`            | Baseline comparability requires equal preset, run count and Lighthouse major; concurrency shifts timings slightly (see budgets.md) |
| Preview origin **and port**                          | Baseline keys contain the full audited URL                                                                                         |
| Build command                                        | Dev-server audits measure unbundled code; always audit the production build                                                        |
| Seed data / fixtures / demo auth                     | A dashboard against empty staging data is not the same page                                                                        |

Size, request-count and accessibility metrics are comparatively portable across environments;
timings (LCP, TTFB, probe milestones, command durations) are not. That asymmetry is why the
capture environment is part of the contract, not a detail. On GitHub-hosted runners use
`"runs": 5` and 10–20% regression tolerances (see [budgets.md](budgets.md#ci-variance)).

## Known limitation: per-run preview URLs

The origin-rewrite snippet works because both jobs audit the **same** `127.0.0.1:4173` URL.
It does not work for ephemeral per-PR preview deployments (a unique hostname per run): the
main capture and the PR audit would key their baselines under different URLs and never meet.
Until Pulse gains origin-independent baseline keys (a `--base-url` mode is the planned fix),
use the pinned localhost preview for the gate. A preview deployment is still useful as a
human-review link; it just isn't the measured surface yet.

## Production is a smoke check, not the gate

After a deployment succeeds you may still audit the live site — as a smoke check that the
right release went out and signed-in routes still resolve (`expect` guards the latter). Run
the committed `.pulse.json` as-is, gate on absolute `max` budgets only, and label the job
"smoke". Do not compare it against the CI baseline file: production latency (CDN, real data,
real users) is a different environment, and conflating the two reintroduces every false
positive the local-build gate exists to avoid.

## Anti-patterns

| Setup                                                           | What goes wrong                                                                                    |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| PR job audits the production URL in `.pulse.json`               | Measures the previous release; branch regressions pass                                             |
| PR job runs `--update-baseline`                                 | Compares against itself; always green; fork PRs can poison later comparisons                       |
| Baseline committed from a developer laptop                      | Timing drift between the laptop and CI turns into false regressions (or false passes)              |
| Baseline captured from deployed `main`, PR audited on localhost | Different origin, network path, cache headers and data — TTFB/LCP deltas are environment, not code |
| Auto-committing a fresh baseline from the PR job                | Rebaselines over the regression instead of failing it; also creates commit churn and conflicts     |
| Different `runs`/preset/Pulse version in the two jobs           | Baseline is silently incomparable; only absolute budgets remain                                    |
| Auditing a dev server (`npm run dev`)                           | Measures unbundled, unminified code that users never download                                      |

## First-time adoption

1. Commit `.pulse.json` and add both workflows above; adapt the build/preview (and packaging,
   if any) steps. Pin the same Pulse version in both files.
2. Run **Pulse baseline** manually (`workflow_dispatch`) so the first artifact exists.
3. Open a throwaway PR that adds a large asset, and confirm the Pulse job fails naming the
   regression and uploads the report. Remove the asset, confirm green.
4. Delete any pre-existing Pulse step that audits production from a PR — keeping both means
   two gates, one of them meaningless, and the meaningless one is the one people quote.

## Troubleshooting

| Symptom                                                               | Fix                                                                                                                                                     |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `No successful pulse-baseline run on main`                            | The capture workflow has never succeeded on `main`; run it manually, then re-run the PR job                                                             |
| `Downloaded baseline has no entries`                                  | Target paths/presets changed after capture; re-run the baseline workflow on `main`                                                                      |
| Baseline ignored warnings (run count/preset/Lighthouse) in the PR log | The two jobs disagree on `runs`, `preset` or Pulse version — align them                                                                                 |
| Every PR regresses on timings only                                    | Capture and compare environments differ (runner class, concurrency, seeded data); align per the checklist above                                         |
| Preview never becomes ready                                           | Read `preview.log` in the failed step; the preview command must serve the production build on `127.0.0.1:4173`                                          |
| Signed-in route fails `intendedPage`                                  | The local preview isn't receiving the demo cookie/session (see [budgets.md](budgets.md#intended-page-guard-expect)); production auditing is not the fix |
