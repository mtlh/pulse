#!/usr/bin/env bash
# POST the sample OTLP/HTTP JSON fixture with curl.
#
# Usage:
#   scripts/post-fixture.sh <project-ingest-key> [base-url]
#
# Environment fallbacks: PULSE_TRACE_INGEST_KEY and PULSE_TRACE_URL
# (base-url defaults to http://localhost:3000).
#
# The fixture's timestamps are pinned to 2026-12-17T20:30:00Z. It is always
# visible in the trace list ("All time" range); for the 24h hotspot window,
# use `npm run post-fixture -- --key <key>` instead, which shifts timestamps
# to "now" before posting.
set -euo pipefail

KEY="${1:-${PULSE_TRACE_INGEST_KEY:-}}"
URL="${2:-${PULSE_TRACE_URL:-http://localhost:3000}}"

if [ -z "${KEY}" ]; then
  echo "usage: $0 <project-ingest-key> [base-url]" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FIXTURE="${SCRIPT_DIR}/../fixtures/sample-otlp.json"

curl -sS -i -X POST "${URL%/}/v1/traces" \
  -H "Authorization: Bearer ${KEY}" \
  -H "Content-Type: application/json" \
  --data-binary "@${FIXTURE}"
echo
