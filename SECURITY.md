# Security policy

Report suspected vulnerabilities privately through
[GitHub security advisories](https://github.com/mtlh/pulse-audit/security/advisories/new).
Please do not open a public issue.

Include:

- the Pulse version (`pulse --version`), Node version and OS;
- the smallest config, command or report that reproduces the issue;
- what an attacker controls and what they gain.

The latest published `0.2.x` release is supported; older versions do not receive backports.

The threat model, the November 2026 review and the accepted residual risks are documented in
[docs/security.md](docs/security.md). The short version: Pulse executes the pages it audits, so
audit only trusted URLs with credentials scoped to a test environment, and treat configuration
and baseline files from a pull request as untrusted.
