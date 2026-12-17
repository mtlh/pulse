import type { SpanKind, SpanRow, SpanStatus, TraceRow } from './types';

// ---------------------------------------------------------------------------
// Percentiles
// ---------------------------------------------------------------------------

/**
 * Nearest-rank percentile: the smallest value with at least p% of observations
 * at or below it. Returns null for an empty sample. Deterministic and cheap,
 * which is all a personal trace viewer needs.
 */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index];
}

function round(value: number, decimals = 3): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

// ---------------------------------------------------------------------------
// Single-trace hotspot ranking
// ---------------------------------------------------------------------------

export interface TraceHotspot {
  key: string;
  service_name: string;
  name: string;
  kind: SpanKind;
  count: number;
  errorCount: number;
  totalSelfMs: number;
  totalDurationMs: number;
  maxSelfMs: number;
  maxDurationMs: number;
  /** Sum of self time as a percentage of trace wall duration (may exceed 100% for async work). */
  pctSelf: number;
  /** Sum of span duration as a percentage of trace wall duration. */
  pctTotal: number;
  representativeSpanId: string;
}

export type HotspotSort = 'self' | 'total';

/**
 * Group spans by (service, name, kind) and rank them by total self time (or
 * total duration). This is the "what is hot" list for one trace, so duplicate
 * spans with the same name aggregate into one row with a count.
 */
export function rankTraceHotspots(spans: SpanRow[], traceDurationMs: number, sortBy: HotspotSort = 'self'): TraceHotspot[] {
  const denom = traceDurationMs > 0 ? traceDurationMs : 1;
  const groups = new Map<string, TraceHotspot>();

  for (const span of spans) {
    const key = `${span.service_name}\u0000${span.name}\u0000${span.kind}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        service_name: span.service_name,
        name: span.name,
        kind: span.kind,
        count: 0,
        errorCount: 0,
        totalSelfMs: 0,
        totalDurationMs: 0,
        maxSelfMs: 0,
        maxDurationMs: 0,
        pctSelf: 0,
        pctTotal: 0,
        representativeSpanId: span.span_id,
      };
      groups.set(key, group);
    }
    group.count += 1;
    if (span.status === 'error') group.errorCount += 1;
    group.totalSelfMs += span.self_time_ms;
    group.totalDurationMs += span.duration_ms;
    if (span.self_time_ms > group.maxSelfMs) {
      group.maxSelfMs = span.self_time_ms;
      group.representativeSpanId = span.span_id;
    }
    if (span.duration_ms > group.maxDurationMs) group.maxDurationMs = span.duration_ms;
  }

  const ranked = [...groups.values()].map((group) => ({
    ...group,
    totalSelfMs: round(group.totalSelfMs),
    totalDurationMs: round(group.totalDurationMs),
    maxSelfMs: round(group.maxSelfMs),
    maxDurationMs: round(group.maxDurationMs),
    pctSelf: round((group.totalSelfMs / denom) * 100, 2),
    pctTotal: round((group.totalDurationMs / denom) * 100, 2),
  }));

  ranked.sort((a, b) => {
    const primary = sortBy === 'self' ? b.totalSelfMs - a.totalSelfMs : b.totalDurationMs - a.totalDurationMs;
    if (primary !== 0) return primary;
    const secondary = sortBy === 'self' ? b.totalDurationMs - a.totalDurationMs : b.totalSelfMs - a.totalSelfMs;
    if (secondary !== 0) return secondary;
    return a.name.localeCompare(b.name) || a.service_name.localeCompare(b.service_name);
  });
  return ranked;
}

// ---------------------------------------------------------------------------
// Waterfall layout (parent/child depth, tolerant of skew, orphans and cycles)
// ---------------------------------------------------------------------------

export interface WaterfallNode {
  span: SpanRow;
  depth: number;
  /** Bar offset from the start of the trace, in percent of the trace window (0-100). */
  leftPct: number;
  /** Bar width in percent of the trace window (0-100). */
  widthPct: number;
}

export interface WaterfallLayout {
  nodes: WaterfallNode[];
  traceStartMs: number;
  traceDurationMs: number;
  /** Spans whose parentSpanId is missing from the trace (rendered at depth 0). */
  orphanCount: number;
}

/**
 * Build the waterfall row order via depth-first traversal. Rules:
 * - Children are indented under their parent (depth + 1) even if a child's
 *   start time is before its parent's (clock skew); bars are placed by absolute
 *   time relative to the earliest span so they never go negative.
 * - Orphans (parent not present) and cycles (every span's parent exists but no
 *   span has an empty parent) are promoted to depth 0 in start-time order.
 */
export function buildWaterfall(spans: SpanRow[]): WaterfallLayout {
  if (spans.length === 0) return { nodes: [], traceStartMs: 0, traceDurationMs: 0, orphanCount: 0 };

  let traceStartMs = Number.POSITIVE_INFINITY;
  let traceEndMs = Number.NEGATIVE_INFINITY;
  let orphanCount = 0;
  for (const span of spans) {
    if (span.start_time_ms < traceStartMs) traceStartMs = span.start_time_ms;
    const end = span.start_time_ms + span.duration_ms;
    if (end > traceEndMs) traceEndMs = end;
  }
  const traceDurationMs = Math.max(0.001, traceEndMs - traceStartMs);

  const byId = new Map(spans.map((s) => [s.span_id, s]));
  const children = new Map<string, SpanRow[]>();
  const topLevel: SpanRow[] = [];

  for (const span of spans) {
    const parentId = span.parent_span_id;
    if (parentId && parentId !== span.span_id && byId.has(parentId)) {
      const list = children.get(parentId) ?? [];
      list.push(span);
      children.set(parentId, list);
    } else {
      topLevel.push(span);
      if (parentId && !byId.has(parentId)) orphanCount += 1;
    }
  }

  const byStart = (a: SpanRow, b: SpanRow) =>
    a.start_time_ms - b.start_time_ms || a.duration_ms - b.duration_ms || a.span_id.localeCompare(b.span_id);
  topLevel.sort(byStart);
  for (const list of children.values()) list.sort(byStart);

  const visited = new Set<string>();
  const nodes: WaterfallNode[] = [];
  const visit = (span: SpanRow, depth: number) => {
    if (visited.has(span.span_id)) return;
    visited.add(span.span_id);
    const leftPct = round(Math.min(100, Math.max(0, ((span.start_time_ms - traceStartMs) / traceDurationMs) * 100)), 2);
    const widthPct = round(Math.min(100 - leftPct, Math.max(0, (span.duration_ms / traceDurationMs) * 100)), 2);
    nodes.push({ span, depth, leftPct, widthPct });
    for (const child of children.get(span.span_id) ?? []) visit(child, depth + 1);
  };

  for (const span of topLevel) visit(span, 0);
  // Any span not reached from a top-level node belongs to a parent cycle; promote it.
  const unreached = spans.filter((s) => !visited.has(s.span_id)).sort(byStart);
  for (const span of unreached) visit(span, 0);

  return { nodes, traceStartMs, traceDurationMs, orphanCount };
}

// ---------------------------------------------------------------------------
// Cross-trace aggregation
// ---------------------------------------------------------------------------

export interface HotspotSpanRow {
  trace_id: string;
  service_name: string;
  name: string;
  kind: SpanKind;
  duration_ms: number;
  self_time_ms: number;
  status: SpanStatus | null;
}

export interface OperationHotspot {
  key: string;
  service_name: string;
  name: string;
  kind: SpanKind;
  count: number;
  traceCount: number;
  totalSelfMs: number;
  totalDurationMs: number;
  avgSelfMs: number;
  avgDurationMs: number;
  p50DurationMs: number;
  p95DurationMs: number;
  p50SelfMs: number;
  p95SelfMs: number;
  errorCount: number;
  errorRate: number;
}

/** Aggregate spans into per-(service, operation, kind) hotspots, hottest by total self time first. */
export function aggregateOperations(rows: HotspotSpanRow[]): OperationHotspot[] {
  interface Bucket {
    key: string;
    service_name: string;
    name: string;
    kind: SpanKind;
    traceIds: Set<string>;
    durations: number[];
    selfTimes: number[];
    errorCount: number;
  }
  const buckets = new Map<string, Bucket>();
  for (const row of rows) {
    const key = `${row.service_name}\u0000${row.name}\u0000${row.kind}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        key,
        service_name: row.service_name,
        name: row.name,
        kind: row.kind,
        traceIds: new Set<string>(),
        durations: [],
        selfTimes: [],
        errorCount: 0,
      };
      buckets.set(key, bucket);
    }
    bucket.traceIds.add(row.trace_id);
    bucket.durations.push(row.duration_ms);
    bucket.selfTimes.push(row.self_time_ms);
    if (row.status === 'error') bucket.errorCount += 1;
  }

  const result: OperationHotspot[] = [];
  for (const bucket of buckets.values()) {
    const count = bucket.durations.length;
    const totalDurationMs = round(bucket.durations.reduce((a, b) => a + b, 0));
    const totalSelfMs = round(bucket.selfTimes.reduce((a, b) => a + b, 0));
    result.push({
      key: bucket.key,
      service_name: bucket.service_name,
      name: bucket.name,
      kind: bucket.kind,
      count,
      traceCount: bucket.traceIds.size,
      totalSelfMs,
      totalDurationMs,
      avgSelfMs: round(totalSelfMs / count),
      avgDurationMs: round(totalDurationMs / count),
      p50DurationMs: round(percentile(bucket.durations, 50) ?? 0),
      p95DurationMs: round(percentile(bucket.durations, 95) ?? 0),
      p50SelfMs: round(percentile(bucket.selfTimes, 50) ?? 0),
      p95SelfMs: round(percentile(bucket.selfTimes, 95) ?? 0),
      errorCount: bucket.errorCount,
      errorRate: count > 0 ? bucket.errorCount / count : 0,
    });
  }

  result.sort((a, b) => {
    if (b.totalSelfMs !== a.totalSelfMs) return b.totalSelfMs - a.totalSelfMs;
    if (b.totalDurationMs !== a.totalDurationMs) return b.totalDurationMs - a.totalDurationMs;
    return a.name.localeCompare(b.name) || a.service_name.localeCompare(b.service_name);
  });
  return result;
}

export const UNROUTED_LABEL = '(unrouted)';

export interface RouteHotspot {
  route: string;
  traceCount: number;
  errorCount: number;
  errorRate: number;
  p50DurationMs: number | null;
  p95DurationMs: number | null;
  totalDurationMs: number;
}

/** Group traces by http.route (fallback "(unrouted)") with error rate and duration percentiles. */
export function aggregateRoutes(traces: TraceRow[]): RouteHotspot[] {
  const buckets = new Map<string, { durations: number[]; errors: number }>();
  for (const trace of traces) {
    const route = trace.http_route && trace.http_route.length > 0 ? trace.http_route : UNROUTED_LABEL;
    let bucket = buckets.get(route);
    if (!bucket) {
      bucket = { durations: [], errors: 0 };
      buckets.set(route, bucket);
    }
    bucket.durations.push(trace.duration_ms);
    if (trace.error_count > 0) bucket.errors += 1;
  }
  const result: RouteHotspot[] = [];
  for (const [route, bucket] of buckets) {
    const traceCount = bucket.durations.length;
    result.push({
      route,
      traceCount,
      errorCount: bucket.errors,
      errorRate: traceCount > 0 ? bucket.errors / traceCount : 0,
      p50DurationMs: round(percentile(bucket.durations, 50) ?? 0),
      p95DurationMs: round(percentile(bucket.durations, 95) ?? 0),
      totalDurationMs: round(bucket.durations.reduce((a, b) => a + b, 0)),
    });
  }
  result.sort((a, b) => b.traceCount - a.traceCount || (b.p95DurationMs ?? 0) - (a.p95DurationMs ?? 0) || a.route.localeCompare(b.route));
  return result;
}

export interface TraceWindowSummary {
  traceCount: number;
  errorCount: number;
  errorRate: number | null;
  p50DurationMs: number | null;
  p95DurationMs: number | null;
}

export function summarizeTraces(traces: TraceRow[]): TraceWindowSummary {
  if (traces.length === 0) {
    return { traceCount: 0, errorCount: 0, errorRate: null, p50DurationMs: null, p95DurationMs: null };
  }
  const durations = traces.map((t) => t.duration_ms);
  const errorCount = traces.filter((t) => t.error_count > 0).length;
  return {
    traceCount: traces.length,
    errorCount,
    errorRate: errorCount / traces.length,
    p50DurationMs: round(percentile(durations, 50) ?? 0),
    p95DurationMs: round(percentile(durations, 95) ?? 0),
  };
}
