import Link from 'next/link';
import type { ProjectRow } from '@/lib/types';
import type { TraceFilterOptions, TraceListResult, TraceStatusFilter } from '@/lib/queries';
import { RANGE_OPTIONS } from '@/lib/ranges';
import {
  buildHref,
  formatCount,
  formatDateTimeShortUtc,
  formatDuration,
  formatRelative,
  shortTraceId,
  statusOfTrace,
} from '@/lib/format';
import { ProjectTabs } from './ProjectTabs';

export interface TraceListFilterState {
  service?: string;
  route?: string;
  environment?: string;
  status: TraceStatusFilter;
  range: string;
  minDurationMs?: number;
}

export interface TraceListViewProps {
  project: ProjectRow;
  filters: TraceListFilterState;
  result: TraceListResult;
  options: TraceFilterOptions;
  rangeLabel: string;
  nowMs: number;
}

function withCurrent(list: string[], current: string | undefined): string[] {
  if (!current || list.includes(current)) return list;
  return [current, ...list];
}

function filterHref(slug: string, filters: TraceListFilterState, extra: Record<string, string | number | undefined> = {}): string {
  return buildHref(`/p/${slug}`, {
    service: filters.service,
    route: filters.route,
    environment: filters.environment,
    status: filters.status === 'any' ? undefined : filters.status,
    range: filters.range,
    minDuration: filters.minDurationMs,
    ...extra,
  });
}

export function TraceListView({ project, filters, result, options, rangeLabel, nowMs }: TraceListViewProps) {
  const base = `/p/${project.slug}`;
  const services = withCurrent(options.services, filters.service);
  const routes = withCurrent(options.routes, filters.route);
  const environments = withCurrent(options.environments, filters.environment);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="breadcrumb">
            <Link href="/">Projects</Link>
            <span aria-hidden="true">/</span>
            <span>{project.name}</span>
          </div>
          <h1>{project.name}</h1>
          <p className="page-sub">
            <code className="slug">{project.slug}</code> · traces since {rangeLabel.toLowerCase()}
          </p>
        </div>
        <ProjectTabs slug={project.slug} active="traces" />
      </div>

      <form className="card filters" method="get" action={base}>
        <label className="field">
          <span>Service</span>
          <select name="service" defaultValue={filters.service ?? ''}>
            <option value="">All services</option>
            {services.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Route</span>
          <select name="route" defaultValue={filters.route ?? ''}>
            <option value="">All routes</option>
            {routes.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Environment</span>
          <select name="environment" defaultValue={filters.environment ?? ''}>
            <option value="">All environments</option>
            {environments.map((e) => (
              <option key={e} value={e}>
                {e}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Status</span>
          <select name="status" defaultValue={filters.status}>
            <option value="any">Any status</option>
            <option value="error">Errors only</option>
            <option value="ok">Successful only</option>
          </select>
        </label>
        <label className="field">
          <span>Time range</span>
          <select name="range" defaultValue={filters.range}>
            {RANGE_OPTIONS.map((option) => (
              <option key={option.key} value={option.key}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label className="field field-narrow">
          <span>Min duration (ms)</span>
          <input
            type="number"
            name="minDuration"
            min={0}
            step={1}
            inputMode="numeric"
            placeholder="e.g. 250"
            defaultValue={filters.minDurationMs ?? ''}
          />
        </label>
        <div className="filter-actions">
          <button type="submit" className="btn btn-primary">
            Apply filters
          </button>
          <Link href={base} className="btn btn-ghost">
            Reset
          </Link>
        </div>
      </form>

      <section className="card table-card">
        <div className="card-head">
          <div>
            <h2>Traces</h2>
            <p className="muted">
              {result.traces.length === 0
                ? 'No traces match these filters.'
                : `Showing ${formatCount(result.traces.length)} trace${result.traces.length === 1 ? '' : 's'} on page ${result.page} · newest first`}
            </p>
          </div>
        </div>

        {result.traces.length === 0 ? (
          <div className="empty-block">
            <p>
              <strong>No traces found.</strong> Try widening the time range, clearing filters, or sending a sample export:
            </p>
            <pre className="code-block">
              <code>npm run post-fixture -- --key &lt;project-ingest-key&gt;</code>
            </pre>
          </div>
        ) : (
          <div className="table-scroll">
            <table className="table trace-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Route / root span</th>
                  <th>Service</th>
                  <th>Env</th>
                  <th className="num">Duration</th>
                  <th className="num">Spans</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {result.traces.map((trace) => {
                  const href = `/p/${project.slug}/traces/${trace.trace_id}`;
                  const status = statusOfTrace(trace);
                  return (
                    <tr key={trace.trace_id}>
                      <td className="nowrap">
                        <Link href={href} className="cell-link">
                          <span>{formatDateTimeShortUtc(trace.start_time_ms)}</span>
                          <small>{formatRelative(trace.start_time_ms, nowMs)}</small>
                        </Link>
                      </td>
                      <td>
                        <Link href={href} className="cell-link">
                          <span className="route-line">
                            {trace.http_method && <span className="method-chip">{trace.http_method}</span>}
                            <strong>{trace.http_route ?? trace.root_name}</strong>
                          </span>
                          <small>
                            {trace.http_route ? `${trace.root_name} · ` : ''}
                            <span className="mono">{shortTraceId(trace.trace_id)}</span>
                          </small>
                        </Link>
                      </td>
                      <td>{trace.service_name}</td>
                      <td>{trace.environment ? <span className="badge badge-neutral">{trace.environment}</span> : <span className="muted">—</span>}</td>
                      <td className="num strong">{formatDuration(trace.duration_ms)}</td>
                      <td className="num">{trace.span_count}</td>
                      <td>
                        <span className={`badge ${status.tone === 'error' ? 'badge-error' : 'badge-ok'}`}>{status.label}</span>
                        {trace.error_count > 0 && (
                          <small className="error-count">
                            {trace.error_count} error span{trace.error_count === 1 ? '' : 's'}
                          </small>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {(result.page > 1 || result.hasMore) && (
          <div className="pager">
            {result.page > 1 ? (
              <Link className="btn" href={filterHref(project.slug, filters, { page: result.page - 1 })}>
                ← Newer
              </Link>
            ) : (
              <span className="btn btn-disabled">← Newer</span>
            )}
            <span className="pager-status">Page {result.page}</span>
            {result.hasMore ? (
              <Link className="btn" href={filterHref(project.slug, filters, { page: result.page + 1 })}>
                Older →
              </Link>
            ) : (
              <span className="btn btn-disabled">Older →</span>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
