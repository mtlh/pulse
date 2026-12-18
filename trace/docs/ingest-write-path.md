# Ingest write path: synchronous Turso transaction decision

Status: accepted for the current Free-tier Worker (December 2026).

## Context

`POST /v1/traces` parses and normalises an OTLP/HTTP JSON batch, then awaits one
Turso Hrana `/v2/pipeline` request that runs `BEGIN`, one
`INSERT ... ON CONFLICT(trace_id) DO UPDATE` per trace, and `COMMIT` (or
`ROLLBACK` on failure). Only after Turso acknowledges the batch does the Worker
return OTLP `200` (or `200 partialSuccess` when spans were rejected/capped).
If Turso is unreachable the current contract returns `500`, so exporters retry
the same trace ids; the upsert makes those retries idempotent.

Measured on local `workerd` with a mocked Turso endpoint:

| Request | Mocked DB RTT 0 ms | Added 100 ms DB RTT |
| --- | ---: | ---: |
| Fixture (3 traces / 22 spans) | ~21 ms | ~127 ms |
| 256-span batch | ~31 ms | ~148 ms |
| 2000-span / 1000-trace batch | ~89 ms | ~222 ms |

Turso unreachable currently maps to `500`. The Turso wait is wall-clock I/O,
not Workers CPU, but it is the dominant latency term when the database is remote
and it consumes one of the 50 subrequests per invocation. Parsing is the CPU
cost (roughly 10-12 ms at 256 spans, 15-20 ms at 512, and 31-40 ms for a 1 MB /
2000-span batch on local `workerd`), which is why this PR adds an operator-
configurable span cap and keeps the default guardrail below the old 2000-span
ceiling.

## Options considered

### 1. Keep synchronous writes (chosen default)

- **Contract:** OTLP success means the trace rows are committed in Turso.
  Storing failures are visible as `500` and are safely retried by OTLP
  exporters; `partialSuccess` is unaffected.
- **Cost:** no additional Cloudflare product or binding; one subrequest and one
  Turso HTTPS round trip per request.
- **Limitation:** per-request latency includes the Turso RTT, and a Turso outage
  turns ingest into `500`s until it recovers.
- **Mitigations in this PR:** bounded short-TTL project-record cache removes a
  second sequential KV read on warm isolates (key/auth records are still read
  fresh every request), and `PULSE_TRACE_MAX_SPANS_PER_REQUEST` (default 512,
  clamped to 2000) limits CPU and pipeline body size.

### 2. In-isolate buffering / `ctx.waitUntil` flush (rejected as default)

Returning `200` before a durable write violates the OTLP contract: an isolate
can be evicted, restarted, or fail while a buffer is pending, losing the batch
and leaving the exporter to believe it succeeded. `waitUntil` extends the
working lifetime of an invocation but is not a durable queue and offers no
delivery acknowledgement, retry budget, or backpressure. It also adds memory
pressure on the 128 MB Free isolate and makes failure reporting impossible
after the HTTP response has been sent. Not introduced.

### 3. Cloudflare Queues producer + consumer (possible opt-in later)

The request path could enqueue the normalised batch to a Queue and return `200`
only after the enqueue is durable; a consumer would write to Turso with
bounded concurrency and retries/DLQ. This decouples OTLP latency from Turso
RTT and absorbs short Turso outages.

Trade-offs:

- Adds a Queue binding/producer/consumer and a second Worker or consumer
  handler; reliability depends on queue retention, retry policy, and a DLQ or
  alerting path.
- Changes semantics from "stored before `200`" to "durably queued before
  `200`"; readers may briefly miss traces that were accepted. This must be an
  explicit, documented opt-in (for example an env-gated mode), not a silent
  default.
- Preserve idempotency: at-least-once delivery can duplicate batches, so the
  existing `ON CONFLICT(trace_id)` upsert must remain the only write shape.
  Retry network/5xx/429 failures with backoff; do not retry malformed payloads
  or permanent SQL/schema errors.
- Check current Cloudflare Queues pricing/free allowances before enabling; do
  not make a paid-only dependency mandatory for self-hosters/free deployments.
- `partialSuccess` still has to be returned on the request path (it depends on
  parsing, not the DB write), so any async mode must be careful not to lose the
  rejection accounting.

### 4. Durable Object per project batching (not recommended now)

A Durable Object per project could coalesce multiple ingest requests into one
Turso transaction and use alarms for flushes. It reduces TLS/RTT overhead under
high concurrency, but adds another network hop, per-project object lifecycle
and storage/alarm complexity, and still needs durable-enqueue and error/retry
semantics equivalent to option 3. With the one-row-per-trace schema and the
current traffic profile it does not justify the operational cost.

### 5. Turso/libSQL server-side batching or replicas (out of scope)

The Worker only has the project's HTTPS Hrana endpoint and DB token from KV.
Embedded replicas/streaming protocols would require a different binding or
runtime and change the self-hosted CLI/registry format. The current single
pipeline batch already minimises Turso row writes to one statement per trace.

## Decision

Keep the synchronous one-transaction write as the default and only ingest mode
for now. It is the only option that preserves exact OTLP acknowledgement and
failure semantics with no extra cost or bindings. The PR improves what can be
improved safely inside that contract:

- per-isolate 30-second bounded cache for `project:<slug>` records (never key
  records, so key revocation is still checked per request);
- `PULSE_TRACE_MAX_SPANS_PER_REQUEST` guardrail (default 512, clamped to 2000)
  and README guidance (64-128 spans is the realistic Workers Free sweet spot)
  to keep parse CPU and pipeline request bodies bounded;
- this decision record for a future env-gated Queue/Durable Object design if
  Turso latency or availability becomes the bottleneck.

## Follow-up triggers

Revisit an env-gated Cloudflare Queues mode if any of these become true:
p95 ingest latency is dominated by Turso RTT after exporter batching is tuned;
Turso outage windows cause unacceptable `500` bursts; or trace volume grows
enough that reducing per-request latency matters more than read-after-write
immediacy. Any follow-up must keep synchronous mode as the default and add
integration tests for retry, duplicate delivery, and DLQ behaviour.
