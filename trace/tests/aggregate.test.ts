import { describe, expect, it } from 'vitest';
import {
  UNROUTED_LABEL,
  aggregateOperations,
  aggregateRoutes,
  buildWaterfall,
  percentile,
  rankTraceHotspots,
  summarizeTraces,
  type HotspotSpanRow,
} from '@/lib/aggregate';
import type { SpanRow, TraceRow } from '@/lib/types';

function span(overrides: Partial<SpanRow> & { span_id: string }): SpanRow {
  return {
    project_id: 'prj_1',
    trace_id: 't1',
    parent_span_id: null,
    service_name: 'web',
    service_version: null,
    name: 'span',
    kind: 'internal',
    start_time_ms: 0,
    duration_ms: 10,
    self_time_ms: 10,
    status: 'unset',
    status_message: null,
    attributes_json: '{}',
    ...overrides,
  };
}

function trace(overrides: Partial<TraceRow> & { trace_id: string }): TraceRow {
  return {
    project_id: 'prj_1',
    service_name: 'web',
    root_name: 'root',
    http_method: 'GET',
    http_route: '/api/items',
    status_code: 200,
    environment: 'production',
    start_time_ms: 0,
    duration_ms: 100,
    span_count: 1,
    error_count: 0,
    received_at: 0,
    ...overrides,
  };
}

describe('percentile', () => {
  it('returns null for an empty sample and the single value otherwise', () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([42], 95)).toBe(42);
  });

  it('uses nearest-rank without mutating the input', () => {
    const values = [30, 10, 20];
    expect(percentile(values, 50)).toBe(20);
    expect(percentile(values, 95)).toBe(30);
    expect(percentile(values, 0)).toBe(10);
    expect(values).toEqual([30, 10, 20]);
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(hundred, 50)).toBe(50);
    expect(percentile(hundred, 95)).toBe(95);
    expect(percentile(hundred, 99)).toBe(99);
    expect(percentile([10, 20, 30, 40], 50)).toBe(20);
    expect(percentile([10, 20, 30, 40], 95)).toBe(40);
  });
});

describe('rankTraceHotspots', () => {
  const spans: SpanRow[] = [
    span({ span_id: 'a', name: 'db.query', kind: 'client', duration_ms: 40, self_time_ms: 40, start_time_ms: 10 }),
    span({ span_id: 'b', name: 'db.query', kind: 'client', duration_ms: 60, self_time_ms: 50, start_time_ms: 60, status: 'error' }),
    span({ span_id: 'c', name: 'upstream.fetch', kind: 'client', duration_ms: 80, self_time_ms: 70, start_time_ms: 0 }),
    span({ span_id: 'd', name: 'db.query', kind: 'client', service_name: 'worker', duration_ms: 30, self_time_ms: 25, start_time_ms: 5 }),
    span({ span_id: 'e', name: 'GET /api/items', kind: 'server', duration_ms: 200, self_time_ms: 100, start_time_ms: 0 }),
  ];

  it('groups by service + name + kind and sorts by total self time by default', () => {
    const ranked = rankTraceHotspots(spans, 200, 'self');
    expect(ranked.map((h) => [h.service_name, h.name, h.kind, h.count, h.totalSelfMs])).toEqual([
      ['web', 'GET /api/items', 'server', 1, 100],
      ['web', 'db.query', 'client', 2, 90],
      ['web', 'upstream.fetch', 'client', 1, 70],
      ['worker', 'db.query', 'client', 1, 25],
    ]);
    const webDb = ranked.find((h) => h.service_name === 'web' && h.name === 'db.query')!;
    expect(webDb).toMatchObject({ key: 'web\u0000db.query\u0000client', count: 2, errorCount: 1, totalSelfMs: 90, totalDurationMs: 100 });
  });

  it('computes percentages relative to trace duration and picks the slowest span as representative', () => {
    const ranked = rankTraceHotspots(spans, 200, 'self');
    const db = ranked.find((h) => h.service_name === 'web' && h.name === 'db.query')!;
    expect(db.pctSelf).toBe(45);
    expect(db.pctTotal).toBe(50);
    expect(db.representativeSpanId).toBe('b');
    expect(db.maxSelfMs).toBe(50);
    expect(db.maxDurationMs).toBe(60);
    const root = ranked.find((h) => h.name === 'GET /api/items')!;
    expect(root.pctSelf).toBe(50);
    expect(root.pctTotal).toBe(100);
  });

  it('sorts by total duration when asked', () => {
    const ranked = rankTraceHotspots(spans, 200, 'total');
    expect(ranked.map((h) => h.name)).toEqual(['GET /api/items', 'db.query', 'upstream.fetch', 'db.query']);
    expect(ranked[0].totalDurationMs).toBe(200);
    // Ties on total duration fall back to self time.
    const tie = rankTraceHotspots(
      [
        span({ span_id: 'x', name: 'low-self', duration_ms: 50, self_time_ms: 10 }),
        span({ span_id: 'y', name: 'high-self', duration_ms: 50, self_time_ms: 40 }),
      ],
      100,
      'total',
    );
    expect(tie.map((h) => h.name)).toEqual(['high-self', 'low-self']);
  });

  it('handles zero-duration traces without NaN percentages', () => {
    const ranked = rankTraceHotspots([span({ span_id: 'z', self_time_ms: 0, duration_ms: 0 })], 0);
    expect(ranked[0].pctSelf).toBe(0);
    expect(ranked[0].pctTotal).toBe(0);
  });
});

describe('buildWaterfall', () => {
  it('returns an empty layout for no spans', () => {
    expect(buildWaterfall([])).toEqual({ nodes: [], traceStartMs: 0, traceDurationMs: 0, orphanCount: 0 });
  });

  it('orders by depth-first traversal, positions bars from trace start and flags orphans', () => {
    const spans: SpanRow[] = [
      span({ span_id: 'root', name: 'root', start_time_ms: 100, duration_ms: 100, kind: 'server' }),
      span({ span_id: 'childB', parent_span_id: 'root', name: 'childB', start_time_ms: 150, duration_ms: 40 }),
      span({ span_id: 'childA', parent_span_id: 'root', name: 'childA', start_time_ms: 110, duration_ms: 30 }),
      span({ span_id: 'grand', parent_span_id: 'childA', name: 'grand', start_time_ms: 115, duration_ms: 10 }),
      span({ span_id: 'orphan', parent_span_id: 'missing', name: 'orphan', start_time_ms: 90, duration_ms: 20 }),
    ];
    const layout = buildWaterfall(spans);
    // trace window: 90 .. 200 => 110ms.
    expect(layout.traceStartMs).toBe(90);
    expect(layout.traceDurationMs).toBe(110);
    expect(layout.orphanCount).toBe(1);
    expect(layout.nodes.map((n) => [n.span.span_id, n.depth])).toEqual([
      ['orphan', 0],
      ['root', 0],
      ['childA', 1],
      ['grand', 2],
      ['childB', 1],
    ]);
    const byId = new Map(layout.nodes.map((n) => [n.span.span_id, n]));
    expect(byId.get('orphan')).toMatchObject({ leftPct: 0, widthPct: 18.18 });
    expect(byId.get('root')).toMatchObject({ leftPct: 9.09, widthPct: 90.91 });
    expect(byId.get('childA')).toMatchObject({ leftPct: 18.18, widthPct: 27.27 });
    expect(byId.get('grand')).toMatchObject({ leftPct: 22.73, widthPct: 9.09 });
    expect(byId.get('childB')).toMatchObject({ leftPct: 54.55, widthPct: 36.36 });
    for (const node of layout.nodes) {
      expect(node.leftPct).toBeGreaterThanOrEqual(0);
      expect(node.widthPct).toBeGreaterThanOrEqual(0);
      expect(node.leftPct + node.widthPct).toBeLessThanOrEqual(100.01);
    }
  });

  it('tolerates a child starting before its parent (clock skew) with non-negative offsets', () => {
    const layout = buildWaterfall([
      span({ span_id: 'parent', start_time_ms: 100, duration_ms: 50 }),
      span({ span_id: 'child', parent_span_id: 'parent', start_time_ms: 80, duration_ms: 40 }),
    ]);
    expect(layout.traceStartMs).toBe(80);
    expect(layout.traceDurationMs).toBe(70);
    expect(layout.orphanCount).toBe(0);
    expect(layout.nodes.map((n) => [n.span.span_id, n.depth])).toEqual([
      ['parent', 0],
      ['child', 1],
    ]);
    const child = layout.nodes[1];
    expect(child.leftPct).toBe(0);
    expect(child.widthPct).toBe(57.14);
    const parent = layout.nodes[0];
    expect(parent.leftPct).toBe(28.57);
    expect(parent.widthPct).toBe(71.43);
  });

  it('promotes parent cycles and self-parented spans to depth 0 without dropping or duplicating spans', () => {
    const layout = buildWaterfall([
      span({ span_id: 'root', start_time_ms: 0, duration_ms: 100 }),
      span({ span_id: 'a', parent_span_id: 'b', start_time_ms: 10, duration_ms: 20 }),
      span({ span_id: 'b', parent_span_id: 'a', start_time_ms: 15, duration_ms: 20 }),
      span({ span_id: 'self', parent_span_id: 'self', start_time_ms: 20, duration_ms: 5 }),
      span({ span_id: 'leaf', parent_span_id: 'root', start_time_ms: 30, duration_ms: 10 }),
    ]);
    expect(layout.nodes).toHaveLength(5);
    expect(new Set(layout.nodes.map((n) => n.span.span_id)).size).toBe(5);
    const depth = new Map(layout.nodes.map((n) => [n.span.span_id, n.depth]));
    expect(depth.get('root')).toBe(0);
    expect(depth.get('leaf')).toBe(1);
    // The a<->b cycle is unreachable from real roots, so the earlier span (a) is
    // promoted to depth 0 and b is then rendered beneath it as a normal child.
    expect(depth.get('a')).toBe(0);
    expect(depth.get('b')).toBe(1);
    expect(depth.get('self')).toBe(0);
  });

  it('does not divide by zero for zero-duration traces', () => {
    const layout = buildWaterfall([span({ span_id: 'only', start_time_ms: 500, duration_ms: 0 })]);
    expect(layout.traceDurationMs).toBe(0.001);
    expect(layout.nodes[0]).toMatchObject({ leftPct: 0, widthPct: 0 });
  });
});

describe('aggregateOperations', () => {
  const rows: HotspotSpanRow[] = [
    { trace_id: 't1', service_name: 'web', name: 'db.query', kind: 'client', duration_ms: 100, self_time_ms: 90, status: 'ok' },
    { trace_id: 't2', service_name: 'web', name: 'db.query', kind: 'client', duration_ms: 300, self_time_ms: 250, status: 'error' },
    { trace_id: 't2', service_name: 'web', name: 'db.query', kind: 'client', duration_ms: 200, self_time_ms: 150, status: 'ok' },
    { trace_id: 't1', service_name: 'web', name: 'GET /api/items', kind: 'server', duration_ms: 500, self_time_ms: 40, status: 'ok' },
    { trace_id: 't2', service_name: 'web', name: 'GET /api/items', kind: 'server', duration_ms: 700, self_time_ms: 60, status: 'error' },
    { trace_id: 't3', service_name: 'worker', name: 'db.query', kind: 'client', duration_ms: 80, self_time_ms: 80, status: 'unset' },
    { trace_id: 't4', service_name: 'web', name: 'db.query', kind: 'internal', duration_ms: 50, self_time_ms: 500, status: 'ok' },
  ];

  it('groups by service + name + kind with totals, averages, percentiles and error rates', () => {
    const ops = aggregateOperations(rows);
    expect(ops.map((o) => o.key)).toEqual([
      'web\u0000db.query\u0000internal',
      'web\u0000db.query\u0000client',
      'web\u0000GET /api/items\u0000server',
      'worker\u0000db.query\u0000client',
    ]);
    const webDb = ops.find((o) => o.key === 'web\u0000db.query\u0000client')!;
    expect(webDb).toMatchObject({
      count: 3,
      traceCount: 2,
      totalDurationMs: 600,
      totalSelfMs: 490,
      avgDurationMs: 200,
      avgSelfMs: 163.333,
      p50DurationMs: 200,
      p95DurationMs: 300,
      p50SelfMs: 150,
      p95SelfMs: 250,
      errorCount: 1,
    });
    expect(webDb.errorRate).toBeCloseTo(1 / 3, 6);
    const server = ops.find((o) => o.name === 'GET /api/items')!;
    expect(server).toMatchObject({ count: 2, traceCount: 2, p50DurationMs: 500, p95DurationMs: 700, errorRate: 0.5 });
    const worker = ops.find((o) => o.service_name === 'worker')!;
    expect(worker).toMatchObject({ count: 1, traceCount: 1, errorCount: 0, errorRate: 0 });
    // The same span name with a different kind is a separate operation.
    expect(ops.some((o) => o.key === 'web\u0000db.query\u0000internal' && o.totalSelfMs === 500)).toBe(true);
  });

  it('returns an empty list for no rows', () => {
    expect(aggregateOperations([])).toEqual([]);
  });
});

describe('aggregateRoutes and summarizeTraces', () => {
  const traces: TraceRow[] = [
    trace({ trace_id: 't1', http_route: '/api/items', duration_ms: 100 }),
    trace({ trace_id: 't2', http_route: '/api/items', duration_ms: 300, error_count: 1 }),
    trace({ trace_id: 't3', http_route: '/api/items', duration_ms: 200 }),
    trace({ trace_id: 't4', http_route: '/api/orders', duration_ms: 500 }),
    trace({ trace_id: 't5', http_route: null, duration_ms: 50 }),
    trace({ trace_id: 't6', http_route: null, duration_ms: 150, error_count: 2 }),
  ];

  it('groups traces by route, using (unrouted) for null routes', () => {
    const routes = aggregateRoutes(traces);
    expect(routes.map((r) => r.route)).toEqual(['/api/items', UNROUTED_LABEL, '/api/orders']);
    expect(routes[0]).toMatchObject({
      traceCount: 3,
      errorCount: 1,
      p50DurationMs: 200,
      p95DurationMs: 300,
      totalDurationMs: 600,
    });
    expect(routes[0].errorRate).toBeCloseTo(1 / 3, 6);
    expect(routes[1]).toMatchObject({ traceCount: 2, errorCount: 1, errorRate: 0.5, p50DurationMs: 50, p95DurationMs: 150 });
    expect(routes[2]).toMatchObject({ traceCount: 1, errorRate: 0 });
  });

  it('summarizes a window of traces', () => {
    expect(summarizeTraces([])).toEqual({ traceCount: 0, errorCount: 0, errorRate: null, p50DurationMs: null, p95DurationMs: null });
    const summary = summarizeTraces(traces);
    expect(summary.traceCount).toBe(6);
    expect(summary.errorCount).toBe(2);
    expect(summary.errorRate).toBeCloseTo(1 / 3, 6);
    // durations sorted: 50,100,150,200,300,500 -> p50 rank 3 -> 150; p95 rank 6 -> 500.
    expect(summary.p50DurationMs).toBe(150);
    expect(summary.p95DurationMs).toBe(500);
  });
});
