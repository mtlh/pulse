# Security

Pulse loads pages and APIs it does not control, reads configuration and baseline files from the
repository, and runs in CI next to deployment credentials. This document describes what that
means for the people running it, how to report a problem, and the security review that shaped
the current release.

## Reporting a vulnerability

Open a private advisory at
[github.com/mtlh/pulse-audit/security/advisories/new](https://github.com/mtlh/pulse-audit/security/advisories/new).
Please do not open a public issue for a suspected vulnerability.

Include the Pulse version (`pulse --version`), Node and OS versions, the smallest config or
command that reproduces it, and what an attacker gains. Reports are acknowledged on a best-effort
basis; this is a single-maintainer project without an SLA.

Supported versions: the latest published `0.2.x` release. Older versions do not receive
backports; upgrade before reporting.

## Threat model

Pulse is a local CLI, so the interesting boundaries are:

| Boundary                                                  | Who controls it                                           | What can go wrong                                                                               |
| --------------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| The audited page and its subresources                     | Whoever serves the URL, including a PR preview deployment | Script in the audit browser, hostile console output, huge responses, requests to internal hosts |
| `.pulse.json`, `.pulse/baseline.json`, `--summary` target | The repository, including a pull request                  | Reading CI secrets, disabling a gate, forging CI outputs or PR-summary content                  |
| The CI job around Pulse                                   | The workflow                                              | Exposing secrets or a writable token to repository-controlled code                              |
| npm dependencies (Lighthouse, Chrome, Puppeteer, tsup)    | Upstream projects                                         | A compromised release running at install or audit time                                          |

Pulse is not a sandbox or a scanner. Auditing a page means executing it in Chrome, and the
`auth` block intentionally sends credentials to that page.

## Review, November 2026

Scope: the `src/` runtime, the config/baseline/report files it reads and writes, and the two
GitHub Actions workflows, on `main` after the 0.2.1 release. Method: manual review of every file
that parses external data or writes output, `npm audit` (no findings at review time), and
targeted tests for each fix.

| ID            | Severity | Finding                                                                                                                                                                | Fix                                                                                                                                             |
| ------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| PULSE-2026-01 | High     | Chrome's renderer sandbox was disabled for every audit (`--no-sandbox`), so a hostile page or browser bug had the host's environment, files and CI token within reach. | [#25](https://github.com/mtlh/pulse-audit/pull/25) keeps the sandbox unless Chrome cannot start it (root, container, WSL) or the user opts out. |
| PULSE-2026-02 | Medium   | API checks buffered the whole response with `arrayBuffer()` only to count bytes, so one endpoint could exhaust the job's memory.                                       | [#26](https://github.com/mtlh/pulse-audit/pull/26) streams and counts the body against a 10 MiB cap.                                            |
| PULSE-2026-03 | Medium   | `--github-output` wrote `report-path` as a plain line; a newline in the config-controlled `outDir` could forge or replace outputs such as `failed=false`.              | [#28](https://github.com/mtlh/pulse-audit/pull/28) uses GitHub's delimiter syntax for multi-line values and strips control characters.          |
| PULSE-2026-04 | Medium   | Baseline entries were cast from JSON without validation. A string or negative metric silently changed what the gate enforced; `null` violations crashed the audit.     | [#29](https://github.com/mtlh/pulse-audit/pull/29) validates the fields that feed comparisons and fails with the file, entry and field.         |
| PULSE-2026-05 | Medium   | The Markdown summary interpolated page text raw inside `$GITHUB_STEP_SUMMARY`, where Markdown renders images and links and honours headings.                           | [#30](https://github.com/mtlh/pulse-audit/pull/30) escapes page-controlled text and collapses it to one truncated line.                         |
| PULSE-2026-06 | Medium   | `${ENV_VAR}` expansion read any environment variable, so a config in a PR could send a CI secret to a URL the same config chose.                                       | [#31](https://github.com/mtlh/pulse-audit/pull/31) expands only `PULSE_*` names; others need `PULSE_ENV_ALLOW` from the workflow.               |
| PULSE-2026-07 | Low      | The CI workflow inherited the repository's default token permissions and persisted the token in `.git/config`.                                                         | [#32](https://github.com/mtlh/pulse-audit/pull/32) sets `contents: read` and `persist-credentials: false`.                                      |

## Residual risks

These are accepted or deferred, with the mitigation a user should apply.

1. **Credentials go to every origin.** Lighthouse's `extraHeaders` and Puppeteer's
   `setExtraHTTPHeaders` apply to all requests in a page run, including third-party origins. A
   hostile page can exfiltrate an `auth` token by loading `https://attacker.example/pixel`.
   Lighthouse offers no per-origin header scoping, and request interception would change the
   timings Pulse exists to measure. Use a token scoped to the staging environment, or audit
   without `auth` where possible.
2. **Config-chosen targets can be internal.** `urls` and `api` may point at loopback,
   link-local or private addresses, which is sometimes the point (localhost fixtures, intranet
   staging). In CI, treat a PR-edited config as untrusted: run the audit in a job without cloud
   credentials and with an egress policy, or require review for config changes.
3. **The baseline is trusted repository data.** Pulse validates its shape, but a pull request
   can still lower a baseline to relax a gate. Keep baseline updates on the default branch and
   review baseline diffs like code.
4. **The HTML report is untrusted content.** Page-derived strings are escaped, but the report
   is a static file served from the report directory. Do not serve it from an origin that also
   holds cookies or credentials, and treat attachments from third-party PRs as untrusted.
5. **Action tags are not pinned.** `actions/checkout@v4` and `actions/setup-node@v4` are mutable
   major tags. Pin them to commit SHAs, or rely on Dependabot, if your threat model includes a
   compromised action release.
6. **Releases use a stored npm token.** `.github/workflows/release.yml` authenticates with
   `NPM_TOKEN`. The workflow already requests `id-token: write`, so it can move to npm trusted
   publishing (OIDC) and drop the long-lived secret.
7. **Third-party code runs in CI.** `npm ci` executes dependency lifecycle scripts, and the
   audit executes Lighthouse and Chrome. The workflow token is read-only, but a compromised
   dependency still sees the environment of the job. Do not put unrelated secrets in the audit
   job.

## Hardening checklist for a Pulse workflow

- Give the audit job only the secrets it needs, named `PULSE_*`. Set `PULSE_ENV_ALLOW` in the
  workflow, not in a `package.json` script.
- Invoke `pulse` directly from the workflow step, or from a script you trust.
- Keep `permissions: contents: read` on test/audit jobs.
- Run `pulse doctor` first; it reports the Chrome sandbox mode and whether a baseline is
  comparable.
- Compare PR runs against a baseline produced on the default branch, and never let a PR update
  the baseline file it is compared against.
- Use a staging token and a staging URL for authenticated audits.
