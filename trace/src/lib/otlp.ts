import { INGEST_LIMITS } from './limits';
import {
  capAttributeValue,
  isSensitiveKey,
  isUrlLikeKey,
  redactUrlValue,
  truncateString,
  type AttributeValue,
} from './redact';
import { nanoDeltaToMs, nanoToEpochMs, parseUnixNano, roundMs } from './time';
import type { SpanKind, SpanStatus } from './types';

/** Thrown when the request body is valid JSON but not an OTLP trace payload. */
export class OtlpPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OtlpPayloadError';
  }
}

export interface ParsedSpan {
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  service_name: string;
  service_version: string | null;
  environment: string | null;
  name: string;
  kind: SpanKind;
  start_time_ms: number;
  duration_ms: number;
  self_time_ms: number;
  status: SpanStatus;
  status_message: string | null;
  attributes: Record<string, AttributeValue>;
  attributes_json: string;
}

export interface ParsedTrace {
  trace_id: string;
  service_name: string;
  root_name: string;
  http_method: string | null;
  http_route: string | null;
  status_code: number | null;
  environment: string | null;
  start_time_ms: number;
  duration_ms: number;
  span_count: number;
  error_count: number;
  spans: ParsedSpan[];
}

export interface OtlpParseResult {
  traces: ParsedTrace[];
  acceptedSpans: number;
  rejectedSpans: number;
  /** Present only when at least one span was rejected. */
  errorMessage: string | null;
  /** Human-readable notes about truncation / redaction / tolerance; for server logs. */
  notes: string[];
}

export interface OtlpParseOptions {
  maxSpansPerRequest?: number;
}

type RawRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RawRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const ZERO_TRACE_ID = '0'.repeat(32);
const ZERO_SPAN_ID = '0'.repeat(16);

// ---------------------------------------------------------------------------
// Attribute decoding
// ---------------------------------------------------------------------------

function decodeAnyValue(value: unknown, depth = 0): AttributeValue | undefined {
  if (!isRecord(value)) return undefined;
  if ('stringValue' in value) {
    const v = value.stringValue;
    if (typeof v === 'string') return v;
    return v == null ? '' : String(v);
  }
  if ('boolValue' in value) return Boolean(value.boolValue);
  if ('intValue' in value) {
    const n = Number(value.intValue);
    return Number.isFinite(n) ? n : String(value.intValue ?? '');
  }
  if ('doubleValue' in value) {
    const n = Number(value.doubleValue);
    return Number.isFinite(n) ? n : String(value.doubleValue ?? '');
  }
  if ('bytesValue' in value) {
    // Arbitrary binary blobs are not useful in a trace viewer and may hold sensitive data.
    return '[bytes omitted]';
  }
  if ('arrayValue' in value) {
    if (depth >= 2) return '[array]';
    const arrayValue = value.arrayValue;
    const values = isRecord(arrayValue) && Array.isArray(arrayValue.values) ? arrayValue.values : [];
    return values
      .slice(0, 16)
      .map((item) => decodeAnyValue(item, depth + 1))
      .filter((item): item is AttributeValue => item !== undefined);
  }
  if ('kvlistValue' in value) {
    if (depth >= 2) return '[kvlist]';
    const kvlistValue = value.kvlistValue;
    const values = isRecord(kvlistValue) && Array.isArray(kvlistValue.values) ? kvlistValue.values : [];
    const out: Record<string, AttributeValue> = {};
    for (const entry of values.slice(0, 16)) {
      if (!isRecord(entry) || typeof entry.key !== 'string') continue;
      if (isSensitiveKey(entry.key)) continue;
      const decoded = decodeAnyValue(entry.value, depth + 1);
      if (decoded !== undefined) out[entry.key] = decoded;
    }
    return out;
  }
  return undefined;
}

function attributeEntries(raw: unknown): Array<{ key: string; value: unknown }> | null {
  if (Array.isArray(raw)) {
    const out: Array<{ key: string; value: unknown }> = [];
    for (const entry of raw) {
      if (isRecord(entry) && typeof entry.key === 'string') {
        out.push({ key: entry.key, value: entry.value });
      }
    }
    return out;
  }
  if (isRecord(raw)) {
    return Object.entries(raw).map(([key, value]) => ({ key, value }));
  }
  return null;
}

interface AttributeStats {
  sensitiveDropped: number;
  overCapDropped: number;
  valuesTruncated: number;
}

function sanitizeSpanAttributes(raw: unknown, stats: AttributeStats): Record<string, AttributeValue> {
  const entries = attributeEntries(raw);
  if (!entries) return {};
  const out: Record<string, AttributeValue> = {};
  let kept = 0;

  for (const { key, value } of entries) {
    if (isSensitiveKey(key)) {
      stats.sensitiveDropped += 1;
      continue;
    }
    if (kept >= INGEST_LIMITS.maxAttributesPerSpan) {
      stats.overCapDropped += 1;
      continue;
    }
    const decoded = decodeAnyValue(value);
    if (decoded === undefined) continue;

    let candidate: AttributeValue = decoded;
    if (isUrlLikeKey(key) && typeof decoded === 'string') {
      candidate = redactUrlValue(decoded);
    }
    const capped = capAttributeValue(candidate);
    if (capped.truncated) stats.valuesTruncated += 1;
    const keyCapped = truncateString(key, INGEST_LIMITS.maxAttributeKeyChars);
    if (keyCapped.truncated) stats.valuesTruncated += 1;

    if (!(keyCapped.value in out)) kept += 1;
    out[keyCapped.value] = capped.value;
  }
  return out;
}

function decodeResourceAttributes(rawResource: unknown): Record<string, AttributeValue> {
  if (!isRecord(rawResource)) return {};
  const entries = attributeEntries(rawResource.attributes);
  const out: Record<string, AttributeValue> = {};
  if (!entries) return out;
  for (const { key, value } of entries.slice(0, 256)) {
    const decoded = decodeAnyValue(value);
    if (decoded !== undefined) out[key] = decoded;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Enum normalisation
// ---------------------------------------------------------------------------

const KIND_BY_NUMBER: Record<number, SpanKind> = {
  0: 'unspecified',
  1: 'internal',
  2: 'server',
  3: 'client',
  4: 'producer',
  5: 'consumer',
};

export function normalizeKind(raw: unknown): SpanKind {
  if (typeof raw === 'number') return KIND_BY_NUMBER[raw] ?? 'internal';
  if (typeof raw === 'string') {
    const token = raw.toUpperCase().replace(/^SPAN_KIND_/, '');
    switch (token) {
      case 'INTERNAL':
        return 'internal';
      case 'SERVER':
        return 'server';
      case 'CLIENT':
        return 'client';
      case 'PRODUCER':
        return 'producer';
      case 'CONSUMER':
        return 'consumer';
      case 'UNSPECIFIED':
      case '':
        return 'unspecified';
      default:
        return 'internal';
    }
  }
  return 'internal';
}

export function normalizeStatus(raw: unknown): { status: SpanStatus; message: string | null } {
  if (!isRecord(raw)) return { status: 'unset', message: null };
  const code = raw.code;
  let status: SpanStatus = 'unset';
  if (code === 1 || (typeof code === 'string' && code.toUpperCase().replace(/^STATUS_CODE_/, '') === 'OK')) {
    status = 'ok';
  } else if (
    code === 2 ||
    (typeof code === 'string' && code.toUpperCase().replace(/^STATUS_CODE_/, '') === 'ERROR')
  ) {
    status = 'error';
  }
  const rawMessage = asString(raw.message);
  const message = rawMessage && rawMessage.length > 0 ? truncateString(rawMessage, INGEST_LIMITS.maxStatusMessageChars).value : null;
  return { status, message };
}

// ---------------------------------------------------------------------------
// HTTP semantic-convention helpers
// ---------------------------------------------------------------------------

function attrString(attributes: Record<string, AttributeValue>, keys: string[]): string | null {
  for (const key of keys) {
    const v = attributes[key];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return null;
}

function attrInt(attributes: Record<string, AttributeValue>, keys: string[]): number | null {
  for (const key of keys) {
    const v = attributes[key];
    if (typeof v === 'number' && Number.isInteger(v)) return v;
    if (typeof v === 'string' && /^\d{1,4}$/.test(v)) return Number(v);
  }
  return null;
}

function httpMethodOf(span: ParsedSpan): string | null {
  const method = attrString(span.attributes, ['http.request.method', 'http.method']);
  return method ? method.toUpperCase().slice(0, 16) : null;
}

function httpRouteOf(span: ParsedSpan): string | null {
  const route = attrString(span.attributes, ['http.route']);
  return route ? truncateString(route, INGEST_LIMITS.maxRouteChars).value : null;
}

function httpStatusOf(span: ParsedSpan): number | null {
  const code = attrInt(span.attributes, ['http.response.status_code', 'http.status_code']);
  return code !== null && code >= 100 && code <= 599 ? code : null;
}

// ---------------------------------------------------------------------------
// Span / trace normalisation
// ---------------------------------------------------------------------------

type MutableSpan = ParsedSpan;

interface Rejections {
  invalid: number;
  duplicate: number;
  overCap: number;
}

function reasonSummary(rejections: Rejections, maxSpans: number): string | null {
  const total = rejections.invalid + rejections.duplicate + rejections.overCap;
  if (total === 0) return null;
  const parts: string[] = [];
  if (rejections.overCap > 0) parts.push(`${rejections.overCap} over the ${maxSpans}-span request cap`);
  if (rejections.invalid > 0) parts.push(`${rejections.invalid} malformed`);
  if (rejections.duplicate > 0) parts.push(`${rejections.duplicate} duplicate span id`);
  return `Rejected ${total} span${total === 1 ? '' : 's'}: ${parts.join(', ')}.`;
}

function pickRootSpan(spans: MutableSpan[]): MutableSpan {
  const byId = new Map(spans.map((s) => [s.span_id, s]));
  const noParent = spans.filter((s) => s.parent_span_id === null);
  let candidates: MutableSpan[];
  if (noParent.length > 0) {
    candidates = noParent;
  } else {
    // Root was dropped: fall back to spans whose parent is missing from this export.
    const orphans = spans.filter((s) => s.parent_span_id !== null && !byId.has(s.parent_span_id));
    candidates = orphans.length > 0 ? orphans : spans;
  }
  const byStart = (a: MutableSpan, b: MutableSpan) =>
    a.start_time_ms - b.start_time_ms || a.duration_ms - b.duration_ms || a.span_id.localeCompare(b.span_id);
  const serverCandidates = candidates.filter((s) => s.kind === 'server');
  const pool = serverCandidates.length > 0 ? serverCandidates : candidates;
  return [...pool].sort(byStart)[0];
}

function buildTrace(traceId: string, spans: MutableSpan[]): ParsedTrace {
  const byId = new Map(spans.map((s) => [s.span_id, s]));

  // Self time = span duration minus the summed duration of its direct children, clamped at >= 0.
  const childDurationSum = new Map<string, number>();
  for (const child of spans) {
    const parentId = child.parent_span_id;
    if (!parentId || parentId === child.span_id) continue;
    if (!byId.has(parentId)) continue;
    childDurationSum.set(parentId, (childDurationSum.get(parentId) ?? 0) + child.duration_ms);
  }
  for (const span of spans) {
    const sum = childDurationSum.get(span.span_id) ?? 0;
    span.self_time_ms = roundMs(Math.max(0, span.duration_ms - sum));
  }

  const root = pickRootSpan(spans);

  // Prefer root's HTTP metadata, then the earliest server span that carries it, then any span.
  const ordered = [...spans].sort(
    (a, b) => a.start_time_ms - b.start_time_ms || a.duration_ms - b.duration_ms || a.span_id.localeCompare(b.span_id),
  );
  const serverFirst = [...ordered.filter((s) => s.kind === 'server'), ...ordered.filter((s) => s.kind !== 'server')];
  const metaOrder = [root, ...serverFirst.filter((s) => s.span_id !== root.span_id)];
  const firstValue = <T>(fn: (span: ParsedSpan) => T | null): T | null => {
    for (const span of metaOrder) {
      const value = fn(span);
      if (value !== null) return value;
    }
    return null;
  };

  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = Number.NEGATIVE_INFINITY;
  let errorCount = 0;
  for (const span of spans) {
    if (span.start_time_ms < minStart) minStart = span.start_time_ms;
    const end = span.start_time_ms + span.duration_ms;
    if (end > maxEnd) maxEnd = end;
    if (span.status === 'error') errorCount += 1;
  }
  const environment = root.environment ?? spans.find((s) => s.environment !== null)?.environment ?? null;

  return {
    trace_id: traceId,
    service_name: root.service_name,
    root_name: root.name,
    http_method: firstValue(httpMethodOf),
    http_route: firstValue(httpRouteOf),
    status_code: firstValue(httpStatusOf),
    environment,
    start_time_ms: minStart,
    duration_ms: roundMs(Math.max(0, maxEnd - minStart)),
    span_count: spans.length,
    error_count: errorCount,
    spans,
  };
}

/**
 * Parse and normalise an OTLP/HTTP JSON trace export.
 *
 * Throws OtlpPayloadError when the top-level shape is not an OTLP trace payload.
 * Individual malformed spans, duplicates and spans beyond the request cap are
 * counted in `rejectedSpans` and reported through OTLP partialSuccess.
 */
export function parseOtlpRequest(payload: unknown, options: OtlpParseOptions = {}): OtlpParseResult {
  const maxSpans = options.maxSpansPerRequest ?? INGEST_LIMITS.maxSpansPerRequest;
  if (!isRecord(payload)) {
    throw new OtlpPayloadError('Expected a JSON object with a "resourceSpans" array.');
  }
  const resourceSpans = payload.resourceSpans;
  if (!Array.isArray(resourceSpans)) {
    throw new OtlpPayloadError('Expected "resourceSpans" to be an array (OTLP/HTTP JSON trace payload).');
  }

  const rejections: Rejections = { invalid: 0, duplicate: 0, overCap: 0 };
  const attrStats: AttributeStats = { sensitiveDropped: 0, overCapDropped: 0, valuesTruncated: 0 };
  const seenSpanKeys = new Set<string>();
  const spansByTrace = new Map<string, MutableSpan[]>();
  let accepted = 0;

  for (const resourceSpan of resourceSpans) {
    if (!isRecord(resourceSpan)) continue;
    const resourceAttrs = decodeResourceAttributes(resourceSpan.resource);
    const resourceService = attrString(resourceAttrs, ['service.name'])?.trim();
    const serviceName = truncateString(resourceService || 'unknown_service', INGEST_LIMITS.maxNameChars).value;
    const rawServiceVersion = attrString(resourceAttrs, ['service.version'])?.trim();
    const serviceVersion = rawServiceVersion ? truncateString(rawServiceVersion, 64).value : null;
    const rawEnvironment = attrString(resourceAttrs, ['deployment.environment', 'deployment.environment.name'])?.trim();
    const environment = rawEnvironment ? truncateString(rawEnvironment, INGEST_LIMITS.maxNameChars).value : null;

    const scopeSpans = Array.isArray(resourceSpan.scopeSpans)
      ? resourceSpan.scopeSpans
      : Array.isArray(resourceSpan.instrumentationLibrarySpans)
        ? resourceSpan.instrumentationLibrarySpans
        : [];

    for (const scopeSpan of scopeSpans) {
      if (!isRecord(scopeSpan) || !Array.isArray(scopeSpan.spans)) continue;

      for (const rawSpan of scopeSpan.spans) {
        if (accepted >= maxSpans) {
          rejections.overCap += 1;
          continue;
        }
        if (!isRecord(rawSpan)) {
          rejections.invalid += 1;
          continue;
        }

        const traceId = asString(rawSpan.traceId)?.toLowerCase() ?? '';
        const spanId = asString(rawSpan.spanId)?.toLowerCase() ?? '';
        if (!TRACE_ID_RE.test(traceId) || traceId === ZERO_TRACE_ID || !SPAN_ID_RE.test(spanId) || spanId === ZERO_SPAN_ID) {
          rejections.invalid += 1;
          continue;
        }

        let parentSpanId: string | null = null;
        const rawParent = asString(rawSpan.parentSpanId)?.toLowerCase() ?? '';
        if (rawParent && rawParent !== ZERO_SPAN_ID) {
          parentSpanId = SPAN_ID_RE.test(rawParent) ? rawParent : null;
        }

        const startNs = parseUnixNano(rawSpan.startTimeUnixNano);
        const endNs = parseUnixNano(rawSpan.endTimeUnixNano);
        if (startNs === null || endNs === null) {
          rejections.invalid += 1;
          continue;
        }

        const duplicateKey = `${traceId}|${spanId}`;
        if (seenSpanKeys.has(duplicateKey)) {
          rejections.duplicate += 1;
          continue;
        }
        seenSpanKeys.add(duplicateKey);

        const rawName = asString(rawSpan.name) ?? '';
        const name = rawName.length > 0 ? truncateString(rawName, INGEST_LIMITS.maxNameChars).value : '(unnamed)';
        const { status, message } = normalizeStatus(rawSpan.status);
        const attributes = sanitizeSpanAttributes(rawSpan.attributes, attrStats);

        const span: MutableSpan = {
          trace_id: traceId,
          span_id: spanId,
          parent_span_id: parentSpanId,
          service_name: serviceName,
          service_version: serviceVersion,
          environment,
          name,
          kind: normalizeKind(rawSpan.kind),
          start_time_ms: nanoToEpochMs(startNs),
          duration_ms: nanoDeltaToMs(startNs, endNs),
          self_time_ms: 0,
          status,
          status_message: message,
          attributes,
          attributes_json: JSON.stringify(attributes),
        };
        let list = spansByTrace.get(traceId);
        if (!list) {
          list = [];
          spansByTrace.set(traceId, list);
        }
        list.push(span);
        accepted += 1;
      }
    }
  }

  const traces: ParsedTrace[] = [];
  for (const [traceId, spans] of spansByTrace) {
    traces.push(buildTrace(traceId, spans));
  }
  traces.sort((a, b) => a.start_time_ms - b.start_time_ms || a.trace_id.localeCompare(b.trace_id));

  const notes: string[] = [];
  if (rejections.invalid > 0) notes.push(`rejected ${rejections.invalid} malformed span(s)`);
  if (rejections.duplicate > 0) notes.push(`rejected ${rejections.duplicate} span(s) with duplicate span ids`);
  if (rejections.overCap > 0) notes.push(`rejected ${rejections.overCap} span(s) over the ${maxSpans}-span request cap`);
  if (attrStats.sensitiveDropped > 0) notes.push(`dropped ${attrStats.sensitiveDropped} sensitive attribute(s)`);
  if (attrStats.overCapDropped > 0) {
    notes.push(`dropped ${attrStats.overCapDropped} attribute(s) over the ${INGEST_LIMITS.maxAttributesPerSpan}-attribute cap`);
  }
  if (attrStats.valuesTruncated > 0) notes.push(`truncated ${attrStats.valuesTruncated} attribute value(s)`);

  return {
    traces,
    acceptedSpans: accepted,
    rejectedSpans: rejections.invalid + rejections.duplicate + rejections.overCap,
    errorMessage: reasonSummary(rejections, maxSpans),
    notes,
  };
}
