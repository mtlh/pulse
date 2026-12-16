# Example configs

- `portfolio.pulse.json` — a page audit plus a UI action and a production-build timing
  (`command`) action.
- `olantis.pulse.json` — a landing page, a cookie-gated signed-in dashboard, and an Electron
  shell probe for the same app.

## Production URLs are smoke-check configs, not PR gates

Both files name deployed production URLs, because that is what you audit locally when adopting
Pulse and what an optional post-deploy release check would audit (see [../ci.md](../ci.md#production-is-not-part-of-the-main-flow)).

Do **not** wire either file into a pull-request job as-is. A PR gate must audit the branch's
own build: build the branch, start the production preview, and run `pulse audit` with
`--base-url` pointing at the local server while the committed config keeps its canonical URLs.
`--require-baseline` fails the job if `main`'s baseline artifact has no comparable entry for a
target. [../ci.md](../ci.md) has the two workflows (`pulse-baseline.yml` on `main`,
`pulse-pr.yml` on pull requests) that do this.

Target-kind notes:

- **Page/UI/API targets** honour `--base-url`: the origin used for the audit moves to the local
  server, while baseline keys and reports keep the canonical config URLs. The base URL must be a
  bare origin (`http://127.0.0.1:4173`), not a page path.
- **Probes and `command` actions** (the Electron probe, the build timing) are keyed by name: in
  CI, build the branch's exe/artifact in both jobs and point env vars such as
  `PULSE_ELECTRON_BINARY` at it. If the shell loads a web URL, point that at the same preview
  origin in both jobs (for example `"env": { "OLANTIS_ELECTRON_URL": "${PULSE_BASE_URL}" }`
  when the workflow exports `PULSE_BASE_URL`).
