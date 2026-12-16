# Example configs

- `portfolio.pulse.json` — a page audit plus a UI action and a production-build timing
  (`command`) action.
- `olantis.pulse.json` — a landing page, a cookie-gated signed-in dashboard, and an Electron
  shell probe for the same app.

## Production URLs are smoke-check configs, not PR gates

Both files name deployed production URLs, because that is what you audit locally when adopting
Pulse and what a post-deploy smoke check audits (see [../ci.md](../ci.md#production-is-a-smoke-check-not-the-gate)).

Do **not** wire either file into a pull-request job as-is. A PR gate must audit the branch's
own build: build the branch, serve it on a pinned localhost origin, rewrite the config origins
to that origin, and compare against a baseline captured from the merged `main` build the same
way. [../ci.md](../ci.md) has the two workflows (`pulse-baseline.yml` on `main`,
`pulse-pr.yml` on pull requests) and the origin-rewrite snippet both jobs share.

Target-kind notes:

- **Page/UI/API targets** are keyed by full URL in the baseline, so the rewritten origin must
  be identical in the capture and compare jobs.
- **Probes and `command` actions** (the Electron probe, the build timing) are keyed by name:
  in CI, build the branch's exe/artifact in both jobs and point env vars such as
  `PULSE_ELECTRON_BINARY` at it. If the shell loads a web URL, point that at the same pinned
  localhost origin in both jobs.
