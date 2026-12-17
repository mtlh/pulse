import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Client } from '@libsql/client';

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string | { pathname?: string };
    children?: ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={typeof href === 'string' ? href : '#'} {...rest}>
      {children}
    </a>
  ),
}));

import { HotspotsView } from '@/components/HotspotsView';
import { ProjectsView } from '@/components/ProjectsView';
import { HotspotRanking, TraceDetailView } from '@/components/TraceDetailView';
import { TraceListView } from '@/components/TraceListView';
import {
  aggregateOperations,
  aggregateRoutes,
  buildWaterfall,
  rankTraceHotspots,
  summarizeTraces,
  type HotspotSpanRow,
  type OperationHotspot,
} from '@/lib/aggregate';
import { loadFixture, createTestDb, postTraces, seedProject } from './helpers';
import {
  getHotspotData,
  getTraceDetail,
  getTraceFilterOptions,
  listProjectsWithStats,
  listTraces,
  type HotspotData,
  type TraceFilterOptions,
} from '@/lib/queries';
import type { ProjectRow, SpanRow, TraceRow } from '@/lib/types';

const FIXTURE_BASE_MS = Date.UTC(2026, 11, 17, 20, 30, 0);
const TRACE_1 = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACE_2 = '5c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f';
const TRACE_3 = '6d2e3f4a5b6c7d8e9f0a1b2c3d4e5f60';

interface FixtureContext {
  db: Client;
  project: ProjectRow;
  nowMs: number;
  options: TraceFilterOptions;
}

async function setupFixture(): Promise<FixtureContext> {
  const db = await createTestDb();
  const seeded = await seedProject(db, 'olantis', 'Olantis');
  const nowMs = FIXTURE_BASE_MS + 5000;
  const response = await postTraces(db, loadFixture(), { key: seeded.key.key, nowMs });
  expect(response.status).toBe(200);
  const options = await getTraceFilterOptions(db, seeded.project.id, FIXTURE_BASE_MS);
  return { db, project: seeded.project, nowMs, options };
}

function detailParts(spans: SpanRow[], sortBy: 'self' | 'total' = 'self') {
  const waterfall = buildWaterfall(spans);
  const hotspots = rankTraceHotspots(spans, waterfall.traceDurationMs, sortBy);
  return { waterfall, hotspots };
}

function expectNoDangerousTags(html: string): void {
  expect(html).not.toMatch(/<script\b/i);
  expect(html).not.toMatch(/<img\b/i);
  expect(html).not.toMatch(/<svg\b/i);
  expect(html).not.toMatch(/<iframe\b/i);
  expect(html).not.toMatch(/<b>bold<\/b>/i);
  expect(html).not.toMatch(/\son\w+="/i);
}

function hotspotTableSlice(html: string): string {
  const start = html.indexOf('hotspot-table');
  const end = html.indexOf('</table>', start);
  return html.slice(start, end);
}

describe('TraceDetailView rendering', () => {
  it('renders header, self-time hotspot ranking, waterfall and span attributes for the fixture trace', async () => {
    const { db, project, nowMs } = await setupFixture();
    const detail = await getTraceDetail(db, project.id, TRACE_1);
    expect(detail).not.toBeNull();
    const { waterfall, hotspots } = detailParts(detail!.spans, 'self');
    const html = renderToStaticMarkup(
      <TraceDetailView
        project={project}
        trace={detail!.trace}
        spans={detail!.spans}
        waterfall={waterfall}
        hotspots={hotspots}
        sortBy="self"
        nowMs={nowMs}
      />,
    );

    // Header
    expect(html).toContain('GET /api/items');
    expect(html).toContain(TRACE_1);
    expect(html).toContain('Copy ID');
    expect(html).toContain('Olantis');
    expect(html).toContain('218.4 ms');
    expect(html).toContain('HTTP 200');
    expect(html).toContain('production');
    expect(html).toContain('olantis');

    // Hotspot ranking ordered by total self time descending.
    expect(html).toContain('Hotspot ranking');
    expect(html).toContain('Share of trace (self time)');
    const table = hotspotTableSlice(html);
    const names = ['db.query items', 'upstream.fetch pricing', 'GET /api/items', 'db.query item_images', 'net.connect', 'auth.session', 'serialize.json', 'cache.get items:featured', 'dns.lookup'];
    let cursor = -1;
    for (const name of names) {
      const index = table.indexOf(`<strong>${name}</strong>`, cursor + 1);
      expect(index, `expected ${name} after previous hotspot`).toBeGreaterThan(cursor);
      cursor = index;
    }
    expect(table).toContain('118.6 ms');
    expect(table).toContain('54.3%'); // 118.6 / 218.4
    expect(table).toContain('#span-a100000000000004');
    // Toggle links.
    expect(html).toContain(`/p/olantis/traces/${TRACE_1}?sort=total`);
    expect(html).toContain(`/p/olantis/traces/${TRACE_1}?sort=self`);

    // Waterfall: all spans as expandable rows, indented by depth, positioned by time.
    expect(html).toContain('Waterfall');
    expect(html).toContain('id="span-a100000000000001"');
    expect(html).toContain('id="span-a100000000000008"');
    expect(html).toMatch(/<details class="wf-item" id="span-a100000000000001">/);
    expect(html).toMatch(/padding-left:10px[^>]*>[\s\S]{0,400}?GET \/api\/items/);
    expect(html).toMatch(/padding-left:26px[^>]*>[\s\S]{0,400}?upstream\.fetch pricing/);
    expect(html).toMatch(/padding-left:42px[^>]*>[\s\S]{0,400}?dns\.lookup/);
    expect(html).toContain('left:0%;width:100%'); // root bar fills the trace window
    // db.query items starts 10ms after the root (start_time_ms is epoch ms) and lasts 118.6ms of a 218.4ms window.
    expect(html).toContain('left:4.58%;width:54.3%');
    expect(html).toContain('wf-bar wf-kind-client');

    // Span details (attributes) are rendered inside the details bodies.
    expect(html).toContain('Attributes');
    expect(html).toContain('http.route');
    expect(html).toContain('/api/items');
    expect(html).toContain('user.id');
    expect(html).toContain('usr_8241');
    expect(html).toContain('db.system');
    expect(html).toContain('postgresql');
    expect(html).toContain('v1.4.2'); // resource service.version shown in span details
    expect(html).toContain('https://olantis.example/api/items?[redacted]');
    expect(html).toContain('https://pricing.internal/v2/quote?[redacted]');

    // Redacted/sensitive fixture values never reach the HTML.
    for (const secret of [
      'sk_live_do_not_store_me',
      'session=abc123secret',
      'secret@example.com',
      'supersecret',
      'buyer@example.com',
      'api_secret',
      'should_not_leak',
      'sess_should_be_dropped',
    ]) {
      expect(html, `secret leaked: ${secret}`).not.toContain(secret);
    }
    expect(html).not.toContain('http.request.header.authorization');
    expect(html).not.toContain('db.query.text');
    expect(html).not.toContain('session.id');

    expectNoDangerousTags(html);
  });

  it('renders the total-duration ranking when sort=total is selected', async () => {
    const { db, project, nowMs } = await setupFixture();
    const detail = await getTraceDetail(db, project.id, TRACE_1);
    const { waterfall, hotspots } = detailParts(detail!.spans, 'total');
    const html = renderToStaticMarkup(
      <TraceDetailView
        project={project}
        trace={detail!.trace}
        spans={detail!.spans}
        waterfall={waterfall}
        hotspots={hotspots}
        sortBy="total"
        nowMs={nowMs}
      />,
    );
    expect(html).toContain('Share of trace (total time)');
    const table = hotspotTableSlice(html);
    const rootIndex = table.indexOf('<strong>GET /api/items</strong>');
    const dbIndex = table.indexOf('<strong>db.query items</strong>');
    const upstreamIndex = table.indexOf('<strong>upstream.fetch pricing</strong>');
    expect(rootIndex).toBeGreaterThanOrEqual(0);
    expect(rootIndex).toBeLessThan(dbIndex);
    expect(dbIndex).toBeLessThan(upstreamIndex);
    expect(table).toContain('100.0%'); // root total duration is 100% of the trace
  });

  it('renders the error trace with clamped self time, error badges and multi-service spans', async () => {
    const { db, project, nowMs } = await setupFixture();
    const detail = await getTraceDetail(db, project.id, TRACE_2);
    const { waterfall, hotspots } = detailParts(detail!.spans, 'self');
    const html = renderToStaticMarkup(
      <TraceDetailView
        project={project}
        trace={detail!.trace}
        spans={detail!.spans}
        waterfall={waterfall}
        hotspots={hotspots}
        sortBy="self"
        nowMs={nowMs}
      />,
    );
    expect(html).toContain('POST /api/orders');
    expect(html).toContain('Error · HTTP 500');
    expect(html).toContain('orders-worker');
    expect(html).toContain('payment provider timeout');
    expect(html).toContain('upstream 504 gateway timeout');
    // Consumer spans use the producer/consumer palette; errored spans get the error outline class.
    expect(html).toContain('wf-bar wf-kind-consumer');
    expect(html).toContain('wf-bar wf-kind-client wf-bar-error');
    expect(html).toContain('wf-bar wf-kind-server wf-bar-error');
    // POST /api/orders self time is clamped to 0 (all of its wall time is covered by children).
    expect(html).toContain('self 0 µs');
    expect(html).toMatch(/<strong>POST \/api\/orders<\/strong>[\s\S]*?0 µs/);
  });

  it('explains percentages above 100% when overlapping duplicate spans exceed the trace window', () => {
    const spans: SpanRow[] = [
      { project_id: 'p', trace_id: 't', span_id: '1111111111111111', parent_span_id: '9999999999999999', service_name: 'svc', name: 'parallel.fetch', kind: 'client', start_time_ms: 0, duration_ms: 60, self_time_ms: 60, status: 'ok', status_message: null, service_version: null, attributes_json: '{}' },
      { project_id: 'p', trace_id: 't', span_id: '2222222222222222', parent_span_id: '9999999999999999', service_name: 'svc', name: 'parallel.fetch', kind: 'client', start_time_ms: 20, duration_ms: 60, self_time_ms: 60, status: 'ok', status_message: null, service_version: null, attributes_json: '{}' },
    ];
    const hotspots = rankTraceHotspots(spans, 100, 'self');
    expect(hotspots[0].pctTotal).toBe(120);
    const html = renderToStaticMarkup(<HotspotRanking hotspots={hotspots} sortBy="self" baseHref="/p/x/traces/y" traceDurationMs={100} />);
    expect(html).toContain('Values above 100% mean concurrent/async spans overlapped.');
    expect(html).toContain('120.0%');
    expect(html).toContain('share-fill');
    expectNoDangerousTags(html);
  });

  it('escapes untrusted trace, span, attribute, service and status strings in HTML', () => {
    const project: ProjectRow = {
      id: 'prj_evil',
      slug: 'evil',
      name: 'Evil <script>alert("project")</script>',
      created_at: 0,
    };
    const trace: TraceRow = {
      project_id: project.id,
      trace_id: 'e'.repeat(32),
      service_name: '<svg onload=alert(1)>',
      root_name: '<img src=x onerror=alert(1)>',
      http_method: 'GE"T',
      http_route: '/api/<script>alert("route")</script>',
      status_code: 500,
      environment: '<b>prod</b>',
      start_time_ms: 1000,
      duration_ms: 10,
      span_count: 1,
      error_count: 1,
      received_at: 1000,
    };
    const span: SpanRow = {
      project_id: project.id,
      trace_id: trace.trace_id,
      span_id: 'a'.repeat(16),
      parent_span_id: null,
      service_name: '<svg onload=alert(1)>',
      name: '<script>alert("span")</script>',
      kind: 'server',
      start_time_ms: 1000,
      duration_ms: 10,
      self_time_ms: 10,
      status: 'error',
      status_message: '<img src=x onerror=alert(2)>',
      service_version: null,
      attributes_json: JSON.stringify({
        'x" onmouseover="alert(1)': '<b>bold</b> & "quoted"',
        html: '<script>alert("attr")</script>',
        quote: "it's <i>fine</i>",
      }),
    };
    const waterfall = buildWaterfall([span]);
    const hotspots = rankTraceHotspots([span], waterfall.traceDurationMs, 'self');
    const html = renderToStaticMarkup(
      <TraceDetailView
        project={project}
        trace={trace}
        spans={[span]}
        waterfall={waterfall}
        hotspots={hotspots}
        sortBy="self"
        nowMs={5000}
      />,
    );

    expectNoDangerousTags(html);
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('onmouseover="alert(1)"');
    expect(html).not.toContain('<b>prod</b>');
    expect(html).not.toContain('<i>fine</i>');
    // Escaped text is present instead.
    expect(html).toContain('&lt;script&gt;alert(&quot;span&quot;)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;b&gt;prod&lt;/b&gt;');
    expect(html).toContain('&lt;b&gt;bold&lt;/b&gt; &amp; &quot;quoted&quot;');
    expect(html).toContain('x&quot; onmouseover=&quot;alert(1)');
    expect(html).toContain('&lt;svg onload=alert(1)&gt;');
    expect(html).toContain('Evil &lt;script&gt;alert(&quot;project&quot;)&lt;/script&gt;');
    // Trace id copy button receives the (hex) trace id, not markup.
    expect(html).toContain(trace.trace_id);
  });

  it('renders clock-skew and orphan notices in the waterfall', () => {
    const spans: SpanRow[] = [
      {
        project_id: 'p', trace_id: 't', span_id: '1111111111111111', parent_span_id: null, service_name: 'svc', name: 'parent',
        kind: 'server', start_time_ms: 1000, duration_ms: 50, self_time_ms: 10, status: 'ok', status_message: null, service_version: null, attributes_json: '{}',
      },
      {
        project_id: 'p', trace_id: 't', span_id: '2222222222222222', parent_span_id: '1111111111111111', service_name: 'svc', name: 'skewed-child',
        kind: 'client', start_time_ms: 980, duration_ms: 20, self_time_ms: 20, status: 'unset', status_message: null, service_version: null, attributes_json: '{}',
      },
      {
        project_id: 'p', trace_id: 't', span_id: '3333333333333333', parent_span_id: 'ffffffffffffffff', service_name: 'svc', name: 'orphan-span',
        kind: 'internal', start_time_ms: 1010, duration_ms: 5, self_time_ms: 5, status: 'unset', status_message: null, service_version: null, attributes_json: '{}',
      },
    ];
    const waterfall = buildWaterfall(spans);
    const project: ProjectRow = { id: 'p', slug: 'p', name: 'P', created_at: 0 };
    const trace: TraceRow = {
      project_id: 'p', trace_id: 't', service_name: 'svc', root_name: 'parent', http_method: null, http_route: null, status_code: null,
      environment: null, start_time_ms: 980, duration_ms: 70, span_count: 3, error_count: 0, received_at: 0,
    };
    const html = renderToStaticMarkup(
      <TraceDetailView
        project={project}
        trace={trace}
        spans={spans}
        waterfall={waterfall}
        hotspots={rankTraceHotspots(spans, waterfall.traceDurationMs, 'self')}
        sortBy="self"
        nowMs={2000}
      />,
    );
    expect(html).toContain('parent span ID not present in this trace');
    expect(html).toContain('before their parent (clock skew)');
    expect(html).toContain('orphan-span');
    expect(html).toContain('skewed-child');
    // Bars never go negative: the skewed child starts at 0% of the trace window.
    expect(html).toContain('left:0%;width:28.57%');
  });
});

describe('ProjectsView rendering', () => {
  it('shows onboarding instructions when there are no projects', () => {
    const html = renderToStaticMarkup(<ProjectsView stats={[]} />);
    expect(html).toContain('No projects yet');
    expect(html).toContain('npm run seed -- --slug olantis --name &quot;Olantis&quot;');
    expect(html).toContain('post-fixture');
    expectNoDangerousTags(html);
  });

  it('renders project stats and links, escaping project names', async () => {
    const { db, nowMs } = await setupFixture();
    await seedProject(db, 'evil', 'Evil <script>alert(1)</script>');
    const stats = await listProjectsWithStats(db, { nowMs });
    const html = renderToStaticMarkup(<ProjectsView stats={stats} />);
    expect(html).toContain('Olantis');
    expect(html).toContain('olantis');
    expect(html).toContain('href="/p/olantis"');
    expect(html).toContain('href="/p/olantis/hotspots"');
    expect(html).toContain('33.3%'); // 1 error trace (POST /api/orders) / 3 traces within 24h of fixture time
    expect(html).toContain('218.4 ms'); // p95 trace duration
    expect(html).toContain('3'); // 24h trace count
    expect(html).toContain('Evil &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('No traffic'); // the evil project has no traces
    expectNoDangerousTags(html);
  });
});

describe('TraceListView rendering', () => {
  it('renders filters, trace rows newest first and pagination', async () => {
    const { db, project, nowMs, options } = await setupFixture();
    const result = await listTraces(db, project.id, { pageSize: 2, page: 1 });
    const html = renderToStaticMarkup(
      <TraceListView
        project={project}
        filters={{ status: 'any', range: 'all' }}
        result={result}
        options={options}
        rangeLabel="All time"
        nowMs={nowMs}
      />,
    );
    expect(html).toContain('Apply filters');
    expect(html).toContain('name="service"');
    expect(html).toContain('name="route"');
    expect(html).toContain('name="environment"');
    expect(html).toContain('name="status"');
    expect(html).toContain('name="range"');
    expect(html).toContain('name="minDuration"');
    expect(html).toContain('Showing 2 traces on page 1');
    // Newest first: POST /api/orders (trace 2, base+1s) before GET /api/projects (trace 3, base+2s)? No: trace 3 starts +2s, trace 2 +1s, trace 1 +0s.
    const firstRow = html.indexOf(`/p/olantis/traces/${TRACE_3}`);
    const secondRow = html.indexOf(`/p/olantis/traces/${TRACE_2}`);
    const thirdRow = html.indexOf(`/p/olantis/traces/${TRACE_1}`);
    expect(firstRow).toBeGreaterThan(-1);
    expect(firstRow).toBeLessThan(secondRow);
    expect(thirdRow).toBe(-1); // page 1 only has 2 rows
    expect(html).toContain('Error · HTTP 500');
    expect(html).toContain('Older →');
    expect(html).toContain('page=2');
    expect(html).toContain('Newer');
    expectNoDangerousTags(html);
  });

  it('renders the empty state and preserves filter values', async () => {
    const { db, project, nowMs, options } = await setupFixture();
    const result = await listTraces(db, project.id, { route: '/api/missing', status: 'error', minDurationMs: 500 });
    const html = renderToStaticMarkup(
      <TraceListView
        project={project}
        filters={{ status: 'error', range: '1h', route: '/api/missing', minDurationMs: 500, service: 'ghost' }}
        result={result}
        options={options}
        rangeLabel="Last 1 hour"
        nowMs={nowMs}
      />,
    );
    expect(html).toContain('No traces match these filters.');
    expect(html).toContain('No traces found.');
    // Current values are injected into the form even when not present in options.
    expect(html).toMatch(/<option value="ghost" selected="">ghost<\/option>/);
    expect(html).toContain('value="/api/missing" selected=""');
    expect(html).toContain('value="500"');
    expect(html).toContain('<option value="error" selected="">Errors only</option>');
    expect(html).toContain('<option value="1h" selected="">Last 1 hour</option>');
    expect(html).not.toContain('pager');
  });

  it('escapes hostile filter values, routes and service names', async () => {
    const { db, project, nowMs, options } = await setupFixture();
    const hostile = '<script>alert("filter")</script>';
    const result = await listTraces(db, project.id, {});
    const html = renderToStaticMarkup(
      <TraceListView
        project={{ ...project, name: 'P <img src=x onerror=alert(1)>' }}
        filters={{ status: 'any', range: 'all', service: hostile, route: hostile }}
        result={{ ...result, traces: [{ ...result.traces[0], http_route: '/x/<script>alert(9)</script>', root_name: '<img src=x onerror=alert(3)>' }] }}
        options={{ services: [...options.services, hostile], routes: [...options.routes, hostile], environments: options.environments }}
        rangeLabel="All time"
        nowMs={nowMs}
      />,
    );
    expectNoDangerousTags(html);
    expect(html).toContain('&lt;script&gt;alert(&quot;filter&quot;)&lt;/script&gt;');
    expect(html).toContain('/x/&lt;script&gt;alert(9)&lt;/script&gt;');
  });
});

describe('HotspotsView rendering', () => {
  it('renders window stats, operation hotspots, routes and slowest traces for the fixture', async () => {
    const { db, project, nowMs, options } = await setupFixture();
    const data = await getHotspotData(db, project.id, { sinceMs: FIXTURE_BASE_MS, untilMs: FIXTURE_BASE_MS + 10_000 });
    const operations = aggregateOperations(data.spans);
    const routes = aggregateRoutes(data.traces);
    const slowest = [...data.traces].sort((a, b) => b.duration_ms - a.duration_ms).slice(0, 10);
    const html = renderToStaticMarkup(
      <HotspotsView
        project={project}
        filters={{ range: '24h' }}
        rangeLabel="Last 24 hours"
        sinceMs={FIXTURE_BASE_MS - 24 * 3600 * 1000}
        untilMs={nowMs}
        data={data}
        operations={operations}
        routes={routes}
        slowest={slowest}
        options={options}
        nowMs={nowMs}
      />,
    );
    expect(html).toContain('Top operations by self time');
    expect(html).toContain('Traces analyzed');
    expect(html).toContain('33.3%'); // 1 of 3 fixture traces has errors
    expect(html).toContain('218.4 ms'); // p95 trace duration
    expect(html).not.toContain('Bounded sample:');

    // Operations ordered by total self time.
    const opsStart = html.indexOf('ops-table');
    const opsTable = html.slice(opsStart, html.indexOf('</table>', opsStart));
    const i1 = opsTable.indexOf('<strong>db.query items</strong>');
    const i2 = opsTable.indexOf('<strong>upstream.charge</strong>');
    const i3 = opsTable.indexOf('<strong>db.insert orders</strong>');
    expect(i1).toBeGreaterThan(-1);
    expect(i1).toBeLessThan(i2);
    expect(i2).toBeLessThan(i3);
    expect(opsTable).toContain('100.0%'); // upstream.charge error rate
    expect(opsTable).toContain('orders-worker');

    // Routes table with focus links.
    expect(html).toContain('/api/orders');
    expect(html).toContain('href="/p/olantis/hotspots?range=24h&amp;route=%2Fapi%2Forders"');

    // Slowest traces linked, ordered by duration.
    const slowestStart = html.indexOf('Slowest traces');
    const slowestHtml = html.slice(slowestStart);
    const s1 = slowestHtml.indexOf(`/p/olantis/traces/${TRACE_1}`);
    const s2 = slowestHtml.indexOf(`/p/olantis/traces/${TRACE_2}`);
    const s3 = slowestHtml.indexOf(`/p/olantis/traces/${TRACE_3}`);
    expect(s1).toBeGreaterThan(-1);
    expect(s1).toBeLessThan(s2);
    expect(s2).toBeLessThan(s3);
    expectNoDangerousTags(html);
  });

  it('shows a bounded-sample notice, active filter chips and an empty state', async () => {
    const { db, project, nowMs, options } = await setupFixture();
    const boundedData = await getHotspotData(db, project.id, {
      sinceMs: FIXTURE_BASE_MS,
      untilMs: FIXTURE_BASE_MS + 10_000,
      traceLimit: 2,
      spanLimit: 4,
      route: '/api/orders',
    });
    const boundedHtml = renderToStaticMarkup(
      <HotspotsView
        project={project}
        filters={{ range: '24h', route: '/api/orders', service: 'olantis', environment: 'production' }}
        rangeLabel="Last 24 hours"
        sinceMs={FIXTURE_BASE_MS}
        untilMs={nowMs}
        data={{ ...boundedData, spansCapped: true, tracesCapped: true }}
        operations={aggregateOperations(boundedData.spans)}
        routes={aggregateRoutes(boundedData.traces)}
        slowest={boundedData.traces}
        options={options}
        nowMs={nowMs}
      />,
    );
    expect(boundedHtml).toContain('<strong>Bounded sample:</strong>');
    expect(boundedHtml).toContain('route: /api/orders');
    expect(boundedHtml).toContain('service: olantis');
    expect(boundedHtml).toContain('environment: production');
    expect(boundedHtml).toContain('title="Remove route filter"');
    expectNoDangerousTags(boundedHtml);

    const emptyData: HotspotData = {
      spans: [],
      traces: [],
      spansCapped: false,
      tracesCapped: false,
      spanLimit: 10_000,
      traceLimit: 10_000,
      traceSummary: summarizeTraces([]),
    };
    const emptyHtml = renderToStaticMarkup(
      <HotspotsView
        project={project}
        filters={{ range: '24h' }}
        rangeLabel="Last 24 hours"
        sinceMs={nowMs - 86_400_000}
        untilMs={nowMs}
        data={emptyData}
        operations={[] as OperationHotspot[]}
        routes={[]}
        slowest={[]}
        options={options}
        nowMs={nowMs}
      />,
    );
    expect(emptyHtml).toContain('No traces in this window');
    expect(emptyHtml).toContain('Reset filters');
    expect(emptyHtml).not.toContain('Top operations by self time');
    expectNoDangerousTags(emptyHtml);
  });

  it('escapes hostile operation, route and project names and limits the operation table', async () => {
    const { project, options } = await setupFixture();
    const now = FIXTURE_BASE_MS + 6000;
    const rows: HotspotSpanRow[] = [
      { trace_id: 't1', service_name: '<svg onload=alert(1)>', name: '<script>alert("op")</script>', kind: 'client', duration_ms: 50, self_time_ms: 50, status: 'ok' },
      { trace_id: 't1', service_name: 'svc-b', name: '<img src=x onerror=alert(2)>', kind: 'server', duration_ms: 40, self_time_ms: 40, status: 'error' },
      { trace_id: 't2', service_name: 'svc-c', name: 'third-op', kind: 'internal', duration_ms: 30, self_time_ms: 30, status: 'unset' },
    ];
    const traces: TraceRow[] = [
      {
        project_id: project.id, trace_id: 't1', service_name: '<svg onload=alert(1)>', root_name: '<img src=x onerror=alert(3)>',
        http_method: 'GET', http_route: '/r/<script>alert(4)</script>', status_code: 200,
        environment: '<b>prod</b>', start_time_ms: now - 1000, duration_ms: 50, span_count: 2, error_count: 1, received_at: now,
      },
    ];
    const hostileOptions: TraceFilterOptions = {
      services: [...options.services, '<svg onload=alert(1)>'],
      routes: [...options.routes, '/r/<script>alert(4)</script>'],
      environments: [...options.environments, '<b>prod</b>'],
    };
    const html = renderToStaticMarkup(
      <HotspotsView
        project={{ ...project, name: 'P <script>alert(0)</script>' }}
        filters={{ range: '24h' }}
        rangeLabel="Last 24 hours"
        sinceMs={now - 86_400_000}
        untilMs={now}
        data={{
          spans: rows,
          traces,
          spansCapped: false,
          tracesCapped: false,
          spanLimit: 10_000,
          traceLimit: 10_000,
          traceSummary: summarizeTraces(traces),
        }}
        operations={aggregateOperations(rows)}
        routes={aggregateRoutes(traces)}
        slowest={traces}
        options={hostileOptions}
        nowMs={now}
        operationLimit={2}
      />,
    );
    expectNoDangerousTags(html);
    expect(html).toContain('Showing the top 2 of 3 operations.');
    expect(html).toContain('&lt;script&gt;alert(&quot;op&quot;)&lt;/script&gt;');
    // 'third-op' is cut from the operation table by operationLimit and appears nowhere else.
    expect(html).not.toContain('third-op');
    expect(html).toContain('P &lt;script&gt;alert(0)&lt;/script&gt;');
  });
});
