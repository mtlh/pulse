import { beforeEach, describe, expect, it } from 'vitest';
import type { Client } from '@libsql/client';
import {
  getHotspotData,
  getTraceDetail,
  getTraceFilterOptions,
  listProjectsWithStats,
  listTraces,
} from '@/lib/queries';
import { aggregateOperations, aggregateRoutes, summarizeTraces } from '@/lib/aggregate';
import { MS_PER_DAY } from '@/lib/time';
import {
  createTestDb,
  int,
  loadFixture,
  otlpPayload,
  postTraces,
  rawSpan,
  seedProject,
  spanHex,
  str,
  T0,
  traceHex,
} from './helpers';

const FIXTURE_BASE_MS = Date.UTC(2026, 11, 17, 20, 30, 0);

interface IngestSpec {
  trace: number;
  service?: string;
  env?: string;
  route: string | null;
  method?: string;
  startOffsetMs: number;
  durationMs: number;
  error?: boolean;
  children?: Array<{ service: string; name: string; startOffsetMs: number; durationMs: number; error?: boolean }>;
  nowOffsetMs?: number;
}

async function ingestTrace(db: Client, key: string, spec: IngestSpec): Promise<void> {
  const traceId = traceHex(spec.trace);
  const rootAttrs: Record<string, unknown> = { 'http.request.method': str(spec.method ?? 'GET') };
  if (spec.route) rootAttrs['http.route'] = str(spec.route);
  if (spec.error) rootAttrs['http.response.status_code'] = int(500);

  // Group spans by service so each service is its own OTLP resource (and the
  // `service` filter can be tested against non-root spans).
  const byService = new Map<string, Record<string, unknown>[]>();
  const addSpan = (service: string, span: Record<string, unknown>) => {
    const list = byService.get(service) ?? [];
    list.push(span);
    byService.set(service, list);
  };

  addSpan(
    spec.service ?? 'web',
    rawSpan({
      trace: traceId,
      id: spanHex(1),
      name: `${spec.method ?? 'GET'} ${spec.route ?? 'job'}`,
      kind: 2,
      startMs: spec.startOffsetMs,
      durationMs: spec.durationMs,
      attributes: Object.entries(rootAttrs).map(([k, v]) => ({ key: k, value: v })),
      status: spec.error ? { code: 2, message: 'root error' } : { code: 0 },
    }),
  );
  let i = 2;
  for (const child of spec.children ?? []) {
    addSpan(
      child.service,
      rawSpan({
        trace: traceId,
        id: spanHex(i),
        parent: spanHex(1),
        name: child.name,
        kind: 3,
        startMs: spec.startOffsetMs + child.startOffsetMs,
        durationMs: child.durationMs,
        status: child.error ? { code: 2, message: 'child error' } : { code: 0 },
      }),
    );
    i += 1;
  }

  const resources = [...byService.entries()].map(([service, spans]) => ({
    service,
    env: spec.env ?? 'production',
    spans,
  }));
  const response = await postTraces(db, otlpPayload(resources), {
    key,
    nowMs: T0 + (spec.nowOffsetMs ?? spec.startOffsetMs),
  });
  expect(response.status).toBe(200);
}

describe('viewer queries', () => {
  let db: Client;
  let olantisKey: string;
  let olantisId: string;
  let otherKey: string;
  let otherId: string;

  beforeEach(async () => {
    db = await createTestDb();
    const olantis = await seedProject(db, 'olantis', 'Olantis');
    const other = await seedProject(db, 'portfolio-v2', 'PortfolioV2');
    const empty = await seedProject(db, 'empty', 'Empty');
    olantisKey = olantis.key.key;
    olantisId = olantis.project.id;
    otherKey = other.key.key;
    otherId = other.project.id;
    expect(empty.project.slug).toBe('empty');

    await ingestTrace(db, olantisKey, {
      trace: 1,
      route: '/api/items',
      startOffsetMs: 1000,
      durationMs: 100,
      children: [{ service: 'database', name: 'db.query items', startOffsetMs: 10, durationMs: 60 }],
    });
    await ingestTrace(db, olantisKey, {
      trace: 2,
      route: '/api/items',
      method: 'POST',
      startOffsetMs: 2000,
      durationMs: 300,
      error: true,
      children: [
        { service: 'web', name: 'db.query items', startOffsetMs: 10, durationMs: 60, error: true },
        { service: 'database', name: 'db.query items', startOffsetMs: 80, durationMs: 40 },
      ],
    });
    await ingestTrace(db, olantisKey, {
      trace: 3,
      route: '/api/orders',
      method: 'POST',
      startOffsetMs: 3000,
      durationMs: 50,
      children: [{ service: 'database', name: 'db.insert order', startOffsetMs: 5, durationMs: 20 }],
    });
    await ingestTrace(db, olantisKey, {
      trace: 4,
      route: '/api/items',
      env: 'preview',
      startOffsetMs: 4000,
      durationMs: 500,
    });
    await ingestTrace(db, olantisKey, {
      trace: 5,
      route: '/api/health',
      env: 'staging',
      startOffsetMs: -2 * MS_PER_DAY,
      durationMs: 10,
      nowOffsetMs: -2 * MS_PER_DAY,
    });
    await ingestTrace(db, otherKey, {
      trace: 99,
      service: 'portfolio',
      route: '/api/items',
      startOffsetMs: 1500,
      durationMs: 999,
    });
  });

  describe('listProjectsWithStats', () => {
    it('computes 24h counts, error rate and p95 per project, bounded by a sample limit', async () => {
      const now = T0 + 5000;
      const stats = await listProjectsWithStats(db, { nowMs: now });
      const bySlug = new Map(stats.map((s) => [s.project.slug, s]));
      expect(bySlug.get('olantis')).toMatchObject({
        traceCount: 4,
        errorCount: 1,
        p95DurationMs: 500,
        sampled: false,
      });
      expect(bySlug.get('olantis')?.errorRate).toBeCloseTo(0.25, 6);
      expect(bySlug.get('portfolio-v2')).toMatchObject({ traceCount: 1, errorCount: 0, p95DurationMs: 999, errorRate: 0 });
      expect(bySlug.get('empty')).toMatchObject({ traceCount: 0, errorCount: 0, errorRate: null, p95DurationMs: null });
      expect(stats.map((s) => s.project.slug)).toEqual(['empty', 'olantis', 'portfolio-v2']);

      const sampled = await listProjectsWithStats(db, { nowMs: now, sampleLimit: 3 });
      const sampledOlantis = sampled.find((s) => s.project.slug === 'olantis')!;
      expect(sampledOlantis).toMatchObject({ traceCount: 3, errorCount: 1, sampled: true, sampleLimit: 3, p95DurationMs: 500 });
      expect(sampledOlantis.errorRate).toBeCloseTo(1 / 3, 6);
    });

    it('only counts traces that started inside the window', async () => {
      const stats = await listProjectsWithStats(db, { nowMs: T0 + 5000, windowMs: 1000 });
      const olantis = stats.find((s) => s.project.slug === 'olantis')!;
      // Traces starting at T0+4000 and T0+3000? Window [T0+4000, T0+5000] includes only trace 4.
      expect(olantis.traceCount).toBe(1);
      const wide = await listProjectsWithStats(db, { nowMs: T0 + 5000, windowMs: 3 * MS_PER_DAY });
      expect(wide.find((s) => s.project.slug === 'olantis')?.traceCount).toBe(5);
    });
  });

  describe('listTraces', () => {
    it('returns newest first, scoped to the project', async () => {
      const result = await listTraces(db, olantisId);
      expect(result.traces.map((t) => t.trace_id)).toEqual([4, 3, 2, 1, 5].map(traceHex));
      expect(result.hasMore).toBe(false);
      expect(result.page).toBe(1);
      expect(result.pageSize).toBe(50);
    });

    it('filters by route, environment, status, duration and time range', async () => {
      const byRoute = await listTraces(db, olantisId, { route: '/api/items' });
      expect(byRoute.traces.map((t) => t.trace_id)).toEqual([4, 2, 1].map(traceHex));

      const byEnv = await listTraces(db, olantisId, { environment: 'production' });
      expect(byEnv.traces.map((t) => t.trace_id)).toEqual([3, 2, 1].map(traceHex));

      const errors = await listTraces(db, olantisId, { status: 'error' });
      expect(errors.traces.map((t) => t.trace_id)).toEqual([traceHex(2)]);
      const ok = await listTraces(db, olantisId, { status: 'ok' });
      expect(ok.traces.map((t) => t.trace_id)).toEqual([4, 3, 1, 5].map(traceHex));

      const slow = await listTraces(db, olantisId, { minDurationMs: 100 });
      expect(slow.traces.map((t) => t.trace_id)).toEqual([4, 2, 1].map(traceHex));

      const ranged = await listTraces(db, olantisId, { sinceMs: T0 + 1500, untilMs: T0 + 3500 });
      expect(ranged.traces.map((t) => t.trace_id)).toEqual([3, 2].map(traceHex));

      const combined = await listTraces(db, olantisId, { route: '/api/items', status: 'error', minDurationMs: 250 });
      expect(combined.traces.map((t) => t.trace_id)).toEqual([traceHex(2)]);
    });

    it('filters by service across any span in the trace, not only the root', async () => {
      const database = await listTraces(db, olantisId, { service: 'database' });
      expect(database.traces.map((t) => t.trace_id)).toEqual([3, 2, 1].map(traceHex));
      const web = await listTraces(db, olantisId, { service: 'web' });
      expect(web.traces.map((t) => t.trace_id)).toEqual([4, 3, 2, 1, 5].map(traceHex));
      // 'portfolio' only exists in the other project.
      const none = await listTraces(db, olantisId, { service: 'portfolio' });
      expect(none.traces).toEqual([]);
    });

    it('paginates with hasMore and clamps the page size', async () => {
      const page1 = await listTraces(db, olantisId, { pageSize: 2, page: 1 });
      expect(page1.traces.map((t) => t.trace_id)).toEqual([traceHex(4), traceHex(3)]);
      expect(page1.hasMore).toBe(true);
      const page2 = await listTraces(db, olantisId, { pageSize: 2, page: 2 });
      expect(page2.traces.map((t) => t.trace_id)).toEqual([traceHex(2), traceHex(1)]);
      expect(page2.hasMore).toBe(true);
      const page3 = await listTraces(db, olantisId, { pageSize: 2, page: 3 });
      expect(page3.traces.map((t) => t.trace_id)).toEqual([traceHex(5)]);
      expect(page3.hasMore).toBe(false);
      const page4 = await listTraces(db, olantisId, { pageSize: 2, page: 4 });
      expect(page4.traces).toEqual([]);
      const clamped = await listTraces(db, olantisId, { pageSize: 10_000, page: 0 });
      expect(clamped.pageSize).toBe(200);
      expect(clamped.page).toBe(1);
    });

    it('returns the distinct filter options from bounded recent samples', async () => {
      const options = await getTraceFilterOptions(db, olantisId, 0);
      expect(options.routes).toEqual(['/api/health', '/api/items', '/api/orders']);
      expect(options.environments).toEqual(['preview', 'production', 'staging']);
      expect(options.services).toEqual(['database', 'web']);
    });
  });

  describe('getTraceDetail', () => {
    it('returns spans sorted by start time and null for unknown or cross-project ids', async () => {
      const detail = await getTraceDetail(db, olantisId, traceHex(1));
      expect(detail?.trace.root_name).toBe('GET /api/items');
      expect(detail?.spans.map((s) => s.name)).toEqual(['GET /api/items', 'db.query items']);
      expect(detail?.spans[0].self_time_ms).toBe(40);
      expect(detail?.spans[1].self_time_ms).toBe(60);

      expect(await getTraceDetail(db, olantisId, traceHex(99))).toBeNull();
      expect(await getTraceDetail(db, olantisId, 'f'.repeat(32))).toBeNull();
      expect(await getTraceDetail(db, otherId, traceHex(99))).not.toBeNull();
    });
  });

  describe('getHotspotData', () => {
    it('returns bounded traces and spans in the window', async () => {
      const data = await getHotspotData(db, olantisId, { sinceMs: T0, untilMs: T0 + 5000 });
      expect(data.tracesCapped).toBe(false);
      expect(data.spansCapped).toBe(false);
      expect(data.traces.map((t) => t.trace_id)).toEqual([4, 3, 2, 1].map(traceHex));
      // Spans: root 4 (1) + root 3 + child (2) + root 2 + 2 children (3) + root 1 + child (2) = 8,
      // ordered newest trace first.
      expect(data.spans).toHaveLength(8);
      expect(data.spans[0]).toMatchObject({ trace_id: traceHex(4), name: 'GET /api/items' });
      expect(data.traceSummary).toMatchObject({ traceCount: 4, errorCount: 1 });
      expect(data.spanLimit).toBe(10_000);
      expect(data.traceLimit).toBe(10_000);
    });

    it('flags capped samples when limits are smaller than the window contents', async () => {
      const data = await getHotspotData(db, olantisId, { sinceMs: T0, untilMs: T0 + 5000, traceLimit: 2, spanLimit: 3 });
      expect(data.tracesCapped).toBe(true);
      expect(data.spansCapped).toBe(true);
      expect(data.traces.map((t) => t.trace_id)).toEqual([traceHex(4), traceHex(3)]);
      expect(data.spans).toHaveLength(3);
      expect(data.traceSummary.traceCount).toBe(2);
      // Summary is computed from the returned trace sample: trace 4 + trace 3, no errors.
      expect(data.traceSummary.errorCount).toBe(0);
    });

    it('applies route, environment and service filters consistently', async () => {
      const byRoute = await getHotspotData(db, olantisId, { sinceMs: T0, untilMs: T0 + 5000, route: '/api/orders' });
      expect(byRoute.traces.map((t) => t.trace_id)).toEqual([traceHex(3)]);
      expect(byRoute.spans.map((s) => s.name)).toEqual(['POST /api/orders', 'db.insert order']);

      const byEnv = await getHotspotData(db, olantisId, { sinceMs: T0, untilMs: T0 + 5000, environment: 'preview' });
      expect(byEnv.traces.map((t) => t.trace_id)).toEqual([traceHex(4)]);
      expect(byEnv.spans.map((s) => s.name)).toEqual(['GET /api/items']);

      const byService = await getHotspotData(db, olantisId, { sinceMs: T0, untilMs: T0 + 5000, service: 'database' });
      expect(byService.traces.map((t) => t.trace_id)).toEqual([traceHex(3), traceHex(2), traceHex(1)]);
      expect(byService.spans.every((s) => s.service_name === 'database')).toBe(true);
      expect(byService.spans.map((s) => s.name)).toEqual(['db.insert order', 'db.query items', 'db.query items']);
    });

    it('excludes traces outside the window and from other projects', async () => {
      const data = await getHotspotData(db, olantisId, { sinceMs: T0 + 1000, untilMs: T0 + 4000 });
      expect(data.traces.map((t) => t.trace_id)).toEqual([4, 3, 2, 1].map(traceHex));
      const early = await getHotspotData(db, olantisId, { sinceMs: T0 - 3 * MS_PER_DAY, untilMs: T0 - MS_PER_DAY });
      expect(early.traces.map((t) => t.trace_id)).toEqual([traceHex(5)]);
    });
  });
});

describe('fixture hotspot aggregation', () => {
  it('aggregates fixture traces into operations, routes and slowest traces', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db, 'olantis', 'Olantis');
    const response = await postTraces(db, loadFixture(), { key: seeded.key.key, nowMs: FIXTURE_BASE_MS + 5000 });
    expect(response.status).toBe(200);

    const data = await getHotspotData(db, seeded.project.id, {
      sinceMs: FIXTURE_BASE_MS,
      untilMs: FIXTURE_BASE_MS + 10_000,
    });
    expect(data.traces).toHaveLength(3);
    expect(data.spans).toHaveLength(22);
    expect(data.spansCapped).toBe(false);
    expect(data.tracesCapped).toBe(false);

    const operations = aggregateOperations(data.spans);
    // db.query items (118.6) > upstream.charge self (96.3 - 30.0 retry.backoff = 66.3) > db.insert orders (31.4) ...
    expect(operations[0]).toMatchObject({
      service_name: 'olantis',
      name: 'db.query items',
      count: 1,
      traceCount: 1,
      totalSelfMs: 118.6,
      p95SelfMs: 118.6,
      errorCount: 0,
    });
    const charge = operations.find((o) => o.name === 'upstream.charge')!;
    expect(charge).toMatchObject({ totalDurationMs: 96.3, totalSelfMs: 66.3, errorCount: 1, errorRate: 1 });
    const worker = operations.find((o) => o.name === 'orders.process')!;
    expect(worker).toMatchObject({ service_name: 'orders-worker', kind: 'consumer', totalSelfMs: 22.1, traceCount: 1 });
    // The two 'serialize.json' spans (olantis + portfolio-v2) stay separate by service.
    expect(operations.filter((o) => o.name === 'serialize.json').map((o) => o.service_name).sort()).toEqual(['olantis', 'portfolio-v2']);
    // Ordered by total self time descending.
    for (let i = 1; i < operations.length; i += 1) {
      expect(operations[i - 1].totalSelfMs).toBeGreaterThanOrEqual(operations[i].totalSelfMs);
    }

    const routes = aggregateRoutes(data.traces);
    expect(routes.map((r) => [r.route, r.traceCount, r.errorCount])).toEqual([
      ['/api/items', 1, 0],
      ['/api/orders', 1, 1],
      ['/api/projects', 1, 0],
    ]);
    const slowest = [...data.traces].sort((a, b) => b.duration_ms - a.duration_ms).map((t) => [t.http_route, t.duration_ms]);
    expect(slowest).toEqual([
      ['/api/items', 218.4],
      ['/api/orders', 142],
      ['/api/projects', 48.5],
    ]);

    const summary = summarizeTraces(data.traces);
    expect(summary.traceCount).toBe(3);
    expect(summary.errorCount).toBe(1);
    expect(summary.p95DurationMs).toBe(218.4);

    // Route-filtered hotspot data only covers /api/orders.
    const orders = await getHotspotData(db, seeded.project.id, {
      sinceMs: FIXTURE_BASE_MS,
      untilMs: FIXTURE_BASE_MS + 10_000,
      route: '/api/orders',
    });
    expect(orders.traces).toHaveLength(1);
    expect(orders.spans).toHaveLength(9);
    expect(aggregateOperations(orders.spans)[0]).toMatchObject({ name: 'upstream.charge', totalSelfMs: 66.3 });
  });
});
