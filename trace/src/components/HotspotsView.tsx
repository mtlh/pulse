import Link from 'next/link';
import { UNROUTED_LABEL, type OperationHotspot, type RouteHotspot } from '@/lib/aggregate';
import {
  buildHref,
  cssPct,
  formatCount,
  formatDateTimeShortUtc,
  formatDuration,
  formatRatioPercent,
  formatRelative,
  kindLabel,
  statusOfTrace,
} from '@/lib/format';
import type { HotspotData, TraceFilterOptions } from '@/lib/queries';
import { RANGE_OPTIONS } from '@/lib/ranges';
import type { ProjectRow, TraceRow } from '@/lib/types';
import { ProjectTabs } from './ProjectTabs';

export interface HotspotFilterState {
  range: string;
  route?: string;
  service?: string;
  environment?: string;
}

export interface HotspotsViewProps {
  project: ProjectRow;
  filters: HotspotFilterState;
  rangeLabel: string;
  sinceMs: number;
  untilMs: number;
  data: HotspotData;
  operations: OperationHotspot[];
  routes: RouteHotspot[];
  slowest: TraceRow[];
  options: TraceFilterOptions;
  nowMs: number;
  operationLimit?: number;
}

function withCurrent(list: string[], current: string | undefined): string[] {
  if (!current || list.includes(current)) return list;
  return [current, ...list];
}

export function HotspotsView({
  project,
  filters,
  rangeLabel,
  sinceMs,
  untilMs,
  data,
  operations,
  routes,
  slowest,
  options,
  nowMs,
  operationLimit = 50,
}: HotspotsViewProps) {
  const base = `/p/${project.slug}/hotspots`;
  const services = withCurrent(options.services, filters.service);
  const routesOptions = withCurrent(options.routes, filters.route);
  const environments = withCurrent(options.environments, filters.environment);
  const summary = data.traceSummary;
  const topOperations = operations.slice(0, operationLimit);
  const maxTotalSelf = Math.max(0.001, ...topOperations.map((op) => op.totalSelfMs));
  const hasSample = data.traces.length > 0 || data.spans.length > 0;
  const hrefFor = (extra: Partial<HotspotFilterState>) =>
    buildHref(base, {
      range: filters.range,
      service: filters.service,
      route: filters.route,
      environment: filters.environment,
      ...extra,
    });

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
            <code className="slug">{project.slug}</code> · hotspots across traces · {rangeLabel.toLowerCase()}
          </p>
        </div>
        <ProjectTabs slug={project.slug} active="hotspots" />
      </div>

      <form className="card filters" method="get" action={base}>
        <label className="field">
          <span>Time window</span>
          <select name="range" defaultValue={filters.range}>
            {RANGE_OPTIONS.map((option) => (
              <option key={option.key} value={option.key}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Route</span>
          <select name="route" defaultValue={filters.route ?? ''}>
            <option value="">All routes</option>
            {routesOptions.map((route) => (
              <option key={route} value={route}>
                {route}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Service</span>
          <select name="service" defaultValue={filters.service ?? ''}>
            <option value="">All services</option>
            {services.map((service) => (
              <option key={service} value={service}>
                {service}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Environment</span>
          <select name="environment" defaultValue={filters.environment ?? ''}>
            <option value="">All environments</option>
            {environments.map((environment) => (
              <option key={environment} value={environment}>
                {environment}
              </option>
            ))}
          </select>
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

      {(filters.route || filters.service || filters.environment) && (
        <div className="active-filters">
          <span className="muted">Filtered by:</span>
          {filters.route && (
            <Link href={hrefFor({ route: undefined })} className="chip" title="Remove route filter">
              route: {filters.route} <span aria-hidden="true">×</span>
            </Link>
          )}
          {filters.service && (
            <Link href={hrefFor({ service: undefined })} className="chip" title="Remove service filter">
              service: {filters.service} <span aria-hidden="true">×</span>
            </Link>
          )}
          {filters.environment && (
            <Link href={hrefFor({ environment: undefined })} className="chip" title="Remove environment filter">
              environment: {filters.environment} <span aria-hidden="true">×</span>
            </Link>
          )}
        </div>
      )}

      <dl className="stat-strip stat-strip-cards">
        <div className="stat stat-primary">
          <dt>Traces analyzed</dt>
          <dd>
            {formatCount(data.traces.length)}
            {data.tracesCapped ? '+' : ''}
          </dd>
        </div>
        <div className="stat">
          <dt>Error rate</dt>
          <dd className={summary.errorCount > 0 ? 'text-error' : undefined}>{formatRatioPercent(summary.errorRate)}</dd>
        </div>
        <div className="stat">
          <dt>p50 trace duration</dt>
          <dd>{formatDuration(summary.p50DurationMs)}</dd>
        </div>
        <div className="stat">
          <dt>p95 trace duration</dt>
          <dd>{formatDuration(summary.p95DurationMs)}</dd>
        </div>
        <div className="stat">
          <dt>Spans analyzed</dt>
          <dd>
            {formatCount(data.spans.length)}
            {data.spansCapped ? '+' : ''}
          </dd>
        </div>
      </dl>

      <p className="hint window-note">
        Window: {formatDateTimeShortUtc(sinceMs)} → {formatDateTimeShortUtc(untilMs)}
        {sinceMs === 0 ? ' (all stored traces)' : ''}.
        {(data.spansCapped || data.tracesCapped) && (
          <>
            {' '}
            <strong>Bounded sample:</strong> analyzed the latest {formatCount(data.traceLimit)} traces and{' '}
            {formatCount(data.spanLimit)} spans in this window; narrow the time range or filters for complete numbers.
          </>
        )}
      </p>

      {!hasSample ? (
        <section className="card empty-card">
          <h2>No traces in this window</h2>
          <p className="muted">
            Nothing was recorded for the selected filters between {formatDateTimeShortUtc(sinceMs)} and{' '}
            {formatDateTimeShortUtc(untilMs)}. Try a wider time window or reset the filters.
          </p>
          <Link href={base} className="btn btn-primary">
            Reset filters
          </Link>
        </section>
      ) : (
        <>
          <section className="card">
            <div className="card-head">
              <div>
                <h2>Top operations by self time</h2>
                <p className="muted">
                  Grouped by service + span name + kind over the bounded sample. Self time excludes direct children, so
                  this is where wall time is actually spent.
                  {operations.length > topOperations.length
                    ? ` Showing the top ${topOperations.length} of ${operations.length} operations.`
                    : ''}
                </p>
              </div>
            </div>
            {topOperations.length === 0 ? (
              <div className="empty-block">
                <p>No spans matched this selection.</p>
              </div>
            ) : (
              <div className="table-scroll">
                <table className="table ops-table">
                  <thead>
                    <tr>
                      <th className="num">#</th>
                      <th>Operation</th>
                      <th className="num">Count</th>
                      <th className="num">Traces</th>
                      <th className="num">Total self</th>
                      <th className="num">Total time</th>
                      <th className="num">p50</th>
                      <th className="num">p95</th>
                      <th className="num">Self p50</th>
                      <th className="num">Self p95</th>
                      <th className="num">Errors</th>
                    </tr>
                  </thead>
                  <tbody>
                    {topOperations.map((op, index) => (
                      <tr key={`${op.key}-${index}`}>
                        <td className="num rank">{index + 1}</td>
                        <td>
                          <div className="op-cell">
                            <strong>{op.name}</strong>
                            <small>
                              <span>{op.service_name}</span> · <span className={`kind kind-${op.kind}`}>{kindLabel(op.kind)}</span>
                            </small>
                          </div>
                        </td>
                        <td className="num">{formatCount(op.count)}</td>
                        <td className="num">{formatCount(op.traceCount)}</td>
                        <td className="num strong">
                          <div className="inline-bar-cell">
                            <span className="nowrap">{formatDuration(op.totalSelfMs)}</span>
                            <div className="share-bar share-bar-sm" aria-hidden="true">
                              <span className="share-fill" style={{ width: cssPct((op.totalSelfMs / maxTotalSelf) * 100) }} />
                            </div>
                          </div>
                        </td>
                        <td className="num nowrap">{formatDuration(op.totalDurationMs)}</td>
                        <td className="num nowrap">{formatDuration(op.p50DurationMs)}</td>
                        <td className="num nowrap strong">{formatDuration(op.p95DurationMs)}</td>
                        <td className="num nowrap">{formatDuration(op.p50SelfMs)}</td>
                        <td className="num nowrap">{formatDuration(op.p95SelfMs)}</td>
                        <td className={`num ${op.errorCount > 0 ? 'text-error' : ''}`}>
                          {op.errorCount > 0 ? `${formatCount(op.errorCount)} · ${formatRatioPercent(op.errorRate)}` : '0'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <div className="two-col">
            <section className="card">
              <div className="card-head">
                <div>
                  <h2>Routes</h2>
                  <p className="muted">Trace count, error rate and duration percentiles by http.route.</p>
                </div>
              </div>
              {routes.length === 0 ? (
                <div className="empty-block">
                  <p>No traces matched this selection.</p>
                </div>
              ) : (
                <div className="table-scroll">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Route</th>
                        <th className="num">Traces</th>
                        <th className="num">Error rate</th>
                        <th className="num">p50</th>
                        <th className="num">p95</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {routes.map((route) => {
                        const filterable = route.route !== UNROUTED_LABEL;
                        const active = filters.route === route.route;
                        return (
                          <tr key={route.route} className={active ? 'row-active' : undefined}>
                            <td>
                              <strong>{route.route}</strong>
                            </td>
                            <td className="num">{formatCount(route.traceCount)}</td>
                            <td className={`num ${route.errorCount > 0 ? 'text-error' : ''}`}>{formatRatioPercent(route.errorRate)}</td>
                            <td className="num nowrap">{formatDuration(route.p50DurationMs)}</td>
                            <td className="num nowrap">{formatDuration(route.p95DurationMs)}</td>
                            <td className="num">
                              {filterable ? (
                                active ? (
                                  <Link href={hrefFor({ route: undefined })} className="btn btn-small btn-ghost">
                                    Clear
                                  </Link>
                                ) : (
                                  <Link href={hrefFor({ route: route.route })} className="btn btn-small">
                                    Focus
                                  </Link>
                                )
                              ) : (
                                <span className="muted">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="card">
              <div className="card-head">
                <div>
                  <h2>Slowest traces</h2>
                  <p className="muted">Longest wall duration in the analyzed sample.</p>
                </div>
              </div>
              {slowest.length === 0 ? (
                <div className="empty-block">
                  <p>No traces matched this selection.</p>
                </div>
              ) : (
                <div className="table-scroll">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Trace</th>
                        <th>Service</th>
                        <th className="num">Duration</th>
                        <th className="num">Spans</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {slowest.map((trace) => {
                        const status = statusOfTrace(trace);
                        return (
                          <tr key={trace.trace_id}>
                            <td>
                              <Link href={`/p/${project.slug}/traces/${trace.trace_id}`} className="cell-link">
                                <strong>
                                  {trace.http_method ? `${trace.http_method} ` : ''}
                                  {trace.http_route ?? trace.root_name}
                                </strong>
                                <small>
                                  {formatDateTimeShortUtc(trace.start_time_ms)} · {formatRelative(trace.start_time_ms, nowMs)}
                                </small>
                              </Link>
                            </td>
                            <td>{trace.service_name}</td>
                            <td className="num strong nowrap">{formatDuration(trace.duration_ms)}</td>
                            <td className="num">{trace.span_count}</td>
                            <td>
                              <span className={`badge ${status.tone === 'error' ? 'badge-error' : 'badge-ok'}`}>{status.label}</span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
