import type { Client } from '@libsql/client';
import { readConfig } from './config';
import { extractBearerToken, jsonResponse } from './http';
import { hashIngestKey } from './keys';
import { INGEST_LIMITS } from './limits';
import { OtlpPayloadError, parseOtlpRequest, type OtlpParseResult, type ParsedTrace } from './otlp';
import { FixedWindowRateLimiter } from './rate-limit';

type BatchStatement = Parameters<Client['batch']>[0][number];

export interface IngestHandlerDeps {
  client: Client;
  rateLimiter?: FixedWindowRateLimiter;
  now?: () => number;
  maxBodyBytes?: number;
  maxSpansPerRequest?: number;
  /** Optional structured log sink; defaults to console.warn for notable events. */
  log?: (level: 'info' | 'warn' | 'error', message: string, details?: Record<string, unknown>) => void;
}

const globalForLimiter = globalThis as unknown as { __pulseTraceIngestLimiter?: FixedWindowRateLimiter };

/** Per-instance limiter shared by all requests handled by this process. */
export function getIngestRateLimiter(): FixedWindowRateLimiter {
  if (!globalForLimiter.__pulseTraceIngestLimiter) {
    globalForLimiter.__pulseTraceIngestLimiter = new FixedWindowRateLimiter(readConfig().rateLimitPerMinute);
  }
  return globalForLimiter.__pulseTraceIngestLimiter;
}

/** Test helper: drop the process-wide limiter so a new limit takes effect. */
export function resetIngestRateLimiter(): void {
  globalForLimiter.__pulseTraceIngestLimiter = undefined;
}

type BodyReadResult =
  | { ok: true; text: string }
  | { ok: false; reason: 'too_large' | 'invalid_encoding' };

async function readBodyLimited(req: Request, maxBytes: number): Promise<BodyReadResult> {
  const lengthHeader = req.headers.get('content-length');
  if (lengthHeader && /^\d+$/.test(lengthHeader.trim()) && Number(lengthHeader) > maxBytes) {
    return { ok: false, reason: 'too_large' };
  }
  const body = req.body;
  if (!body) return { ok: true, text: '' };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // The stream may already be closed; nothing else to do.
      }
      return { ok: false, reason: 'too_large' };
    }
    chunks.push(value);
  }
  const buffer = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(buffer) };
  } catch {
    return { ok: false, reason: 'invalid_encoding' };
  }
}

function buildPersistenceStatements(
  projectId: string,
  keyId: string,
  traces: ParsedTrace[],
  now: number,
): BatchStatement[] {
  const statements: BatchStatement[] = [];
  for (const trace of traces) {
    // Idempotent per (project_id, trace_id): exporters retry on timeouts/5xx,
    // and a re-export replaces the previous copy of that trace in one batch.
    statements.push({
      sql: 'DELETE FROM spans WHERE project_id = ? AND trace_id = ?',
      args: [projectId, trace.trace_id],
    });
    statements.push({
      sql: `INSERT INTO traces (
              project_id, trace_id, service_name, root_name, http_method, http_route,
              status_code, environment, start_time_ms, duration_ms, span_count, error_count, received_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(project_id, trace_id) DO UPDATE SET
              service_name = excluded.service_name,
              root_name = excluded.root_name,
              http_method = excluded.http_method,
              http_route = excluded.http_route,
              status_code = excluded.status_code,
              environment = excluded.environment,
              start_time_ms = excluded.start_time_ms,
              duration_ms = excluded.duration_ms,
              span_count = excluded.span_count,
              error_count = excluded.error_count,
              received_at = excluded.received_at`,
      args: [
        projectId,
        trace.trace_id,
        trace.service_name,
        trace.root_name,
        trace.http_method,
        trace.http_route,
        trace.status_code,
        trace.environment,
        trace.start_time_ms,
        trace.duration_ms,
        trace.span_count,
        trace.error_count,
        now,
      ],
    });
    for (const span of trace.spans) {
      statements.push({
        sql: `INSERT INTO spans (
                project_id, trace_id, span_id, parent_span_id, service_name, service_version, name, kind,
                start_time_ms, duration_ms, self_time_ms, status, status_message, attributes_json
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          projectId,
          trace.trace_id,
          span.span_id,
          span.parent_span_id,
          span.service_name,
          span.service_version,
          span.name,
          span.kind,
          span.start_time_ms,
          span.duration_ms,
          span.self_time_ms,
          span.status,
          span.status_message,
          span.attributes_json,
        ],
      });
    }
  }
  // Record key usage in the same write batch; the key is known to exist at this point.
  statements.push({
    sql: 'UPDATE project_keys SET last_used_at = ? WHERE id = ?',
    args: [now, keyId],
  });
  return statements;
}

function unsupportedContentTypeResponse(contentType: string | null): Response {
  const shown = contentType ?? '(missing)';
  const isBinary =
    !contentType ||
    /protobuf|grpc|octet-stream|application\/x-protobuf/i.test(contentType);
  const hint = isBinary
    ? ' gRPC and protobuf exporters are not supported: set OTEL_EXPORTER_OTLP_PROTOCOL=http/json and use the OTLP/HTTP traces endpoint (https://<host>/v1/traces).'
    : ' Only OTLP/HTTP JSON is accepted.';
  return jsonResponse(
    { error: `Unsupported Content-Type "${shown}". pulse-trace accepts OTLP/HTTP JSON only (Content-Type: application/json).${hint}` },
    415,
  );
}

/**
 * Handle `POST /v1/traces` (OTLP/HTTP JSON).
 *
 * Error status codes follow the plan: 401 bad/revoked key, 415 unsupported
 * content type, 429 rate limited, 413 over the 1 MiB body cap, 400 malformed
 * JSON / non-OTLP payload, 500 storage failure (exporters retry 5xx).
 */
export async function handleIngest(req: Request, deps: IngestHandlerDeps): Promise<Response> {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((level, message, details) => {
    if (level === 'error') console.error(`[pulse-trace ingest] ${message}`, details ?? {});
    else if (level === 'warn') console.warn(`[pulse-trace ingest] ${message}`, details ?? {});
  });

  // 1. Authenticate the project from the bearer key only; never from the payload.
  const token = extractBearerToken(req.headers.get('authorization'));
  if (!token) {
    return jsonResponse(
      { error: 'Missing ingest key. Send "Authorization: Bearer <project-ingest-key>".' },
      401,
      { 'www-authenticate': 'Bearer realm="pulse-trace"' },
    );
  }

  let keyRow: { key_id: string; project_id: string; revoked_at: number | null; slug: string } | null = null;
  try {
    const keyResult = await deps.client.execute({
      sql: `SELECT k.id AS key_id, k.project_id AS project_id, k.revoked_at AS revoked_at, p.slug AS slug
            FROM project_keys k JOIN projects p ON p.id = k.project_id
            WHERE k.key_hash = ? LIMIT 1`,
      args: [hashIngestKey(token)],
    });
    const row = keyResult.rows[0];
    if (row) {
      keyRow = {
        key_id: String(row.key_id),
        project_id: String(row.project_id),
        revoked_at: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
        slug: String(row.slug),
      };
    }
  } catch (error) {
    log('error', 'ingest key lookup failed', { error: error instanceof Error ? error.message : String(error) });
    return jsonResponse({ error: 'Storage temporarily unavailable.' }, 500);
  }

  if (!keyRow) {
    return jsonResponse({ error: 'Invalid ingest key.' }, 401, { 'www-authenticate': 'Bearer realm="pulse-trace"' });
  }
  if (keyRow.revoked_at !== null) {
    return jsonResponse({ error: 'Ingest key has been revoked.' }, 401, { 'www-authenticate': 'Bearer realm="pulse-trace"' });
  }

  // 2. OTLP/HTTP JSON only.
  const contentType = req.headers.get('content-type');
  const mediaType = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mediaType !== 'application/json') {
    return unsupportedContentTypeResponse(contentType);
  }

  // 3. Best-effort rate limit per key.
  const rateLimiter = deps.rateLimiter;
  if (rateLimiter) {
    const decision = rateLimiter.check(`${keyRow.project_id}:${keyRow.key_id}`, now());
    if (!decision.allowed) {
      log('warn', 'rate limited', { project: keyRow.slug });
      return jsonResponse(
        { error: `Rate limit exceeded (${decision.limit} requests/minute). Retry after ${decision.retryAfterSeconds}s.` },
        429,
        {
          'retry-after': String(decision.retryAfterSeconds),
          'x-ratelimit-limit': String(decision.limit),
          'x-ratelimit-remaining': '0',
        },
      );
    }
  }

  // 4. Body cap (pre-check Content-Length, then stream with a hard byte count).
  const maxBodyBytes = deps.maxBodyBytes ?? INGEST_LIMITS.maxBodyBytes;
  const body = await readBodyLimited(req, maxBodyBytes);
  if (!body.ok) {
    if (body.reason === 'too_large') {
      return jsonResponse(
        { error: `Request body exceeds the ${maxBodyBytes}-byte limit (1 MiB cap). Reduce the batch size (e.g. BatchSpanProcessor maxExportBatchSize).` },
        413,
      );
    }
    return jsonResponse({ error: 'Request body is not valid UTF-8.' }, 400);
  }

  // 5. Parse JSON, then normalise/cap/redact spans.
  let payload: unknown;
  try {
    payload = JSON.parse(body.text);
  } catch (error) {
    return jsonResponse(
      { error: `Malformed JSON body: ${error instanceof Error ? error.message : 'parse error'}` },
      400,
    );
  }

  let parsed: OtlpParseResult;
  try {
    parsed = parseOtlpRequest(payload, { maxSpansPerRequest: deps.maxSpansPerRequest });
  } catch (error) {
    if (error instanceof OtlpPayloadError) return jsonResponse({ error: `Invalid OTLP payload: ${error.message}` }, 400);
    throw error;
  }

  // 6. Store idempotently in a single write batch.
  const receivedAt = now();
  try {
    const statements = buildPersistenceStatements(keyRow.project_id, keyRow.key_id, parsed.traces, receivedAt);
    await deps.client.batch(statements, 'write');
  } catch (error) {
    log('error', 'failed to store traces', { project: keyRow.slug, error: error instanceof Error ? error.message : String(error) });
    return jsonResponse({ error: 'Failed to store traces. Retry later.' }, 500);
  }

  if (parsed.notes.length > 0 || parsed.rejectedSpans > 0) {
    log('warn', 'ingest normalised payload', {
      project: keyRow.slug,
      traces: parsed.traces.length,
      acceptedSpans: parsed.acceptedSpans,
      rejectedSpans: parsed.rejectedSpans,
      notes: parsed.notes,
    });
  }

  if (parsed.rejectedSpans > 0) {
    return jsonResponse(
      {
        partialSuccess: {
          rejectedSpans: parsed.rejectedSpans,
          errorMessage: parsed.errorMessage ?? 'Some spans were rejected.',
        },
      },
      200,
    );
  }
  return jsonResponse({}, 200);
}
