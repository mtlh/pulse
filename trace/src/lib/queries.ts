import type { Client, Row } from '@libsql/client';
import { percentile, summarizeTraces, type HotspotSpanRow, type TraceWindowSummary } from './aggregate';
import { listProjects } from './projects';
import type { ProjectRow, SpanKind, SpanRow, SpanStatus, TraceRow } from './types';

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

function num(row: Row, key: string): number {
  return Number(row[key]);
}

function numOrNull(row: Row, key: string): number | null {
  const value = row[key];
  return value === null || value === undefined ? null : Number(value);
}

function str(row: Row, key: string): string {
  return String(row[key]);
}

function strOrNull(row: Row, key: string): string | null {
  const value = row[key];
  return value === null || value === undefined ? null : String(value);
}

function toTraceRow(row: Row): TraceRow {
  return {
    project_id: str(row, 'project_id'),
    trace_id: str(row, 'trace_id'),
    service_name: str(row, 'service_name'),
    root_name: str(row, 'root_name'),
    http_method: strOrNull(row, 'http_method'),
    http_route: strOrNull(row, 'http_route'),
    status_code: numOrNull(row, 'status_code'),
    environment: strOrNull(row, 'environment'),
    start_time_ms: num(row, 'start_time_ms'),
    duration_ms: num(row, 'duration_ms'),
    span_count: num(row, 'span_count'),
    error_count: num(row, 'error_count'),
    received_at: num(row, 'received_at'),
  };
}

function toSpanRow(row: Row): SpanRow {
  return {
    project_id: str(row, 'project_id'),
    trace_id: str(row, 'trace_id'),
    span_id: str(row, 'span_id'),
    parent_span_id: strOrNull(row, 'parent_span_id'),
    service_name: str(row, 'service_name'),
    service_version: strOrNull(row, 'service_version'),
    name: str(row, 'name'),
    kind: str(row, 'kind') as SpanKind,
    start_time_ms: num(row, 'start_time_ms'),
    duration_ms: num(row, 'duration_ms'),
    self_time_ms: num(row, 'self_time_ms'),
    status: (strOrNull(row, 'status') ?? 'unset') as SpanStatus,
    status_message: strOrNull(row, 'status_message'),
    attributes_json: strOrNull(row, 'attributes_json'),
  };
}

// ---------------------------------------------------------------------------
// Project list (last 24h stats)
// ---------------------------------------------------------------------------

export interface ProjectStats {
  project: ProjectRow;
  /** Number of traces started in the window (capped at sampleLimit). */
  traceCount: number;
  errorCount: number;
  errorRate: number | null;
  p95DurationMs: number | null;
  /** True when more traces exist in the window than the bounded sample. */
  sampled: boolean;
  sampleLimit: number;
  windowMs: number;
}

export interface ProjectStatsOptions {
  nowMs?: number;
  windowMs?: number;
  sampleLimit?: number;
}

/**
 * Project list with recent stats. Bounded: reads at most `sampleLimit + 1`
 * recent traces per project via the (project_id, start_time_ms desc) index.
 */
export async function listProjectsWithStats(
  client: Client,
  options: ProjectStatsOptions = {},
): Promise<ProjectStats[]> {
  const nowMs = options.nowMs ?? Date.now();
  const windowMs = options.windowMs ?? 24 * 60 * 60 * 1000;
  const sampleLimit = options.sampleLimit ?? 10_000;
  const sinceMs = nowMs - windowMs;

  const projects = await listProjects(client);
  const stats: ProjectStats[] = [];
  for (const project of projects) {
    const result = await client.execute({
      sql: `SELECT duration_ms, error_count FROM traces
            WHERE project_id = ? AND start_time_ms >= ? AND start_time_ms <= ?
            ORDER BY start_time_ms DESC LIMIT ?`,
      args: [project.id, sinceMs, nowMs, sampleLimit + 1],
    });
    const sampled = result.rows.length > sampleLimit;
    const rows = sampled ? result.rows.slice(0, sampleLimit) : result.rows;
    const durations = rows.map((row) => Number(row.duration_ms));
    const errorCount = rows.filter((row) => Number(row.error_count) > 0).length;
    const p95 = percentile(durations, 95);
    stats.push({
      project,
      traceCount: rows.length,
      errorCount,
      errorRate: rows.length > 0 ? errorCount / rows.length : null,
      p95DurationMs: p95 === null ? null : Math.round(p95 * 1000) / 1000,
      sampled,
      sampleLimit,
      windowMs,
    });
  }
  return stats;
}

// ---------------------------------------------------------------------------
// Trace list filters
// ---------------------------------------------------------------------------

export type TraceStatusFilter = 'any' | 'error' | 'ok';

export interface TraceFilters {
  service?: string;
  route?: string;
  environment?: string;
  status?: TraceStatusFilter;
  sinceMs?: number;
  untilMs?: number;
  minDurationMs?: number;
  page?: number;
  pageSize?: number;
}

export interface TraceListResult {
  traces: TraceRow[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

/**
 * Bounded, indexed trace list. The base predicate is always
 * `project_id = ? AND start_time_ms BETWEEN ? AND ?` so libSQL can use
 * traces_recent (or traces_route when a route filter is present).
 */
export async function listTraces(client: Client, projectId: string, filters: TraceFilters = {}): Promise<TraceListResult> {
  const page = Math.max(1, Math.floor(filters.page ?? 1));
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(filters.pageSize ?? DEFAULT_PAGE_SIZE)));

  const clauses: string[] = ['t.project_id = ?'];
  const args: Array<string | number> = [projectId];

  if (filters.sinceMs !== undefined) {
    clauses.push('t.start_time_ms >= ?');
    args.push(filters.sinceMs);
  }
  if (filters.untilMs !== undefined) {
    clauses.push('t.start_time_ms <= ?');
    args.push(filters.untilMs);
  }
  if (filters.route) {
    clauses.push('t.http_route = ?');
    args.push(filters.route);
  }
  if (filters.environment) {
    clauses.push('t.environment = ?');
    args.push(filters.environment);
  }
  if (filters.status === 'error') clauses.push('t.error_count > 0');
  if (filters.status === 'ok') clauses.push('t.error_count = 0');
  if (filters.minDurationMs !== undefined && filters.minDurationMs > 0) {
    clauses.push('t.duration_ms >= ?');
    args.push(filters.minDurationMs);
  }
  if (filters.service) {
    clauses.push(
      `EXISTS (SELECT 1 FROM spans s WHERE s.project_id = t.project_id AND s.trace_id = t.trace_id AND s.service_name = ?)`,
    );
    args.push(filters.service);
  }

  const sql = `SELECT t.* FROM traces t
               WHERE ${clauses.join(' AND ')}
               ORDER BY t.start_time_ms DESC, t.trace_id DESC
               LIMIT ? OFFSET ?`;
  args.push(pageSize + 1, (page - 1) * pageSize);

  const result = await client.execute({ sql, args });
  const hasMore = result.rows.length > pageSize;
  const traces = (hasMore ? result.rows.slice(0, pageSize) : result.rows).map(toTraceRow);
  return { traces, page, pageSize, hasMore };
}

export interface TraceFilterOptions {
  services: string[];
  routes: string[];
  environments: string[];
}

/**
 * Distinct filter values for a project. Each list is computed from a bounded
 * sample of recent rows so the dropdowns never trigger an unbounded scan.
 */
export async function getTraceFilterOptions(client: Client, projectId: string, sinceMs: number): Promise<TraceFilterOptions> {
  const [routesRes, envRes, servicesRes] = await Promise.all([
    client.execute({
      sql: `SELECT DISTINCT http_route FROM (
              SELECT http_route FROM traces
              WHERE project_id = ? AND start_time_ms >= ? AND http_route IS NOT NULL
              ORDER BY start_time_ms DESC LIMIT 2000
            ) ORDER BY http_route ASC LIMIT 200`,
      args: [projectId, sinceMs],
    }),
    client.execute({
      sql: `SELECT DISTINCT environment FROM (
              SELECT environment FROM traces
              WHERE project_id = ? AND start_time_ms >= ? AND environment IS NOT NULL
              ORDER BY start_time_ms DESC LIMIT 2000
            ) ORDER BY environment ASC LIMIT 100`,
      args: [projectId, sinceMs],
    }),
    client.execute({
      sql: `SELECT DISTINCT service_name FROM (
              SELECT service_name FROM spans
              WHERE project_id = ? AND start_time_ms >= ?
              ORDER BY start_time_ms DESC LIMIT 5000
            ) ORDER BY service_name ASC LIMIT 100`,
      args: [projectId, sinceMs],
    }),
  ]);
  return {
    routes: routesRes.rows.map((row) => String(row.http_route)),
    environments: envRes.rows.map((row) => String(row.environment)),
    services: servicesRes.rows.map((row) => String(row.service_name)),
  };
}

// ---------------------------------------------------------------------------
// Trace detail
// ---------------------------------------------------------------------------

export interface TraceDetail {
  trace: TraceRow;
  spans: SpanRow[];
}

export async function getTraceDetail(client: Client, projectId: string, traceId: string): Promise<TraceDetail | null> {
  const traceRes = await client.execute({
    sql: 'SELECT * FROM traces WHERE project_id = ? AND trace_id = ? LIMIT 1',
    args: [projectId, traceId],
  });
  const traceRow = traceRes.rows[0];
  if (!traceRow) return null;
  const spansRes = await client.execute({
    sql: `SELECT * FROM spans WHERE project_id = ? AND trace_id = ?
          ORDER BY start_time_ms ASC, span_id ASC`,
    args: [projectId, traceId],
  });
  return { trace: toTraceRow(traceRow), spans: spansRes.rows.map(toSpanRow) };
}

// ---------------------------------------------------------------------------
// Cross-trace hotspot data
// ---------------------------------------------------------------------------

export const HOTSPOT_SPAN_LIMIT = 10_000;
export const HOTSPOT_TRACE_LIMIT = 10_000;

export interface HotspotQuery {
  sinceMs: number;
  untilMs: number;
  route?: string;
  service?: string;
  environment?: string;
  spanLimit?: number;
  traceLimit?: number;
}

export interface HotspotData {
  /** Spans joined to traces in the window, newest traces first (bounded). */
  spans: HotspotSpanRow[];
  /** Traces in the window, newest first (bounded). */
  traces: TraceRow[];
  spansCapped: boolean;
  tracesCapped: boolean;
  spanLimit: number;
  traceLimit: number;
  traceSummary: TraceWindowSummary;
}

/**
 * Bounded hotspot sample: at most `spanLimit` spans and `traceLimit` traces
 * for the window, driven by the traces_recent / traces_route indexes.
 */
export async function getHotspotData(client: Client, projectId: string, query: HotspotQuery): Promise<HotspotData> {
  const spanLimit = Math.min(HOTSPOT_SPAN_LIMIT, Math.max(1, query.spanLimit ?? HOTSPOT_SPAN_LIMIT));
  const traceLimit = Math.min(HOTSPOT_TRACE_LIMIT, Math.max(1, query.traceLimit ?? HOTSPOT_TRACE_LIMIT));

  const traceClauses = ['t.project_id = ?', 't.start_time_ms >= ?', 't.start_time_ms <= ?'];
  const traceArgs: Array<string | number> = [projectId, query.sinceMs, query.untilMs];
  if (query.route) {
    traceClauses.push('t.http_route = ?');
    traceArgs.push(query.route);
  }
  if (query.environment) {
    traceClauses.push('t.environment = ?');
    traceArgs.push(query.environment);
  }
  if (query.service) {
    traceClauses.push(
      `EXISTS (SELECT 1 FROM spans sx WHERE sx.project_id = t.project_id AND sx.trace_id = t.trace_id AND sx.service_name = ?)`,
    );
    traceArgs.push(query.service);
  }

  const spanClauses = ['t.project_id = ?', 't.start_time_ms >= ?', 't.start_time_ms <= ?'];
  const spanArgs: Array<string | number> = [projectId, query.sinceMs, query.untilMs];
  if (query.route) {
    spanClauses.push('t.http_route = ?');
    spanArgs.push(query.route);
  }
  if (query.environment) {
    spanClauses.push('t.environment = ?');
    spanArgs.push(query.environment);
  }
  if (query.service) {
    spanClauses.push('s.service_name = ?');
    spanArgs.push(query.service);
  }

  const [tracesRes, spansRes] = await Promise.all([
    client.execute({
      sql: `SELECT t.* FROM traces t
            WHERE ${traceClauses.join(' AND ')}
            ORDER BY t.start_time_ms DESC, t.trace_id DESC
            LIMIT ?`,
      args: [...traceArgs, traceLimit + 1],
    }),
    client.execute({
      sql: `SELECT s.trace_id AS trace_id, s.service_name AS service_name, s.name AS name, s.kind AS kind,
                   s.duration_ms AS duration_ms, s.self_time_ms AS self_time_ms, s.status AS status
            FROM traces t
            JOIN spans s ON s.project_id = t.project_id AND s.trace_id = t.trace_id
            WHERE ${spanClauses.join(' AND ')}
            ORDER BY t.start_time_ms DESC, s.start_time_ms ASC, s.span_id ASC
            LIMIT ?`,
      args: [...spanArgs, spanLimit + 1],
    }),
  ]);

  const tracesCapped = tracesRes.rows.length > traceLimit;
  const spansCapped = spansRes.rows.length > spanLimit;
  const traces = (tracesCapped ? tracesRes.rows.slice(0, traceLimit) : tracesRes.rows).map(toTraceRow);
  const spans: HotspotSpanRow[] = (spansCapped ? spansRes.rows.slice(0, spanLimit) : spansRes.rows).map((row) => ({
    trace_id: String(row.trace_id),
    service_name: String(row.service_name),
    name: String(row.name),
    kind: String(row.kind) as SpanKind,
    duration_ms: Number(row.duration_ms),
    self_time_ms: Number(row.self_time_ms),
    status: (strOrNull(row, 'status') ?? 'unset') as SpanStatus,
  }));

  return {
    spans,
    traces,
    spansCapped,
    tracesCapped,
    spanLimit,
    traceLimit,
    traceSummary: summarizeTraces(traces),
  };
}
