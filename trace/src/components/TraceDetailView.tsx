import Link from 'next/link';
import type { HotspotSort, TraceHotspot, WaterfallLayout, WaterfallNode } from '@/lib/aggregate';
import { parseStoredAttributes } from '@/lib/attributes';
import {
  buildHref,
  cssPct,
  formatDateTimeUtc,
  formatDuration,
  formatPctValue,
  formatRelative,
  formatTimeUtc,
  kindLabel,
  statusOfTrace,
  stringifyAttributeValue,
  traceTitle,
} from '@/lib/format';
import type { ProjectRow, SpanRow, TraceRow } from '@/lib/types';
import { CopyButton } from './CopyButton';
import { HashOpenDetails } from './HashOpenDetails';

export interface HotspotRankingProps {
  hotspots: TraceHotspot[];
  sortBy: HotspotSort;
  baseHref: string;
  traceDurationMs: number;
}

export function HotspotRanking({ hotspots, sortBy, baseHref, traceDurationMs }: HotspotRankingProps) {
  const anyOver100 = hotspots.some((h) => h.pctSelf > 100.01 || h.pctTotal > 100.01);
  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Hotspot ranking</h2>
          <p className="muted">
            Spans grouped by service + operation and ranked by{' '}
            <strong>{sortBy === 'self' ? 'self time' : 'total duration'}</strong>. Self time is span duration minus the
            summed duration of its direct children (clamped at 0).
          </p>
        </div>
        <div className="segmented" role="group" aria-label="Hotspot sort order">
          <Link
            href={buildHref(baseHref, { sort: 'self' })}
            className={sortBy === 'self' ? 'segment segment-active' : 'segment'}
            aria-current={sortBy === 'self' ? 'true' : undefined}
          >
            By self time
          </Link>
          <Link
            href={buildHref(baseHref, { sort: 'total' })}
            className={sortBy === 'total' ? 'segment segment-active' : 'segment'}
            aria-current={sortBy === 'total' ? 'true' : undefined}
          >
            By total duration
          </Link>
        </div>
      </div>

      {hotspots.length === 0 ? (
        <div className="empty-block">
          <p>No spans were stored for this trace.</p>
        </div>
      ) : (
        <div className="table-scroll">
          <table className="table hotspot-table">
            <thead>
              <tr>
                <th className="num">#</th>
                <th>Operation</th>
                <th className="num">Count</th>
                <th className="num">Self time</th>
                <th className="num">Total time</th>
                <th className="share-col">Share of trace ({sortBy === 'self' ? 'self time' : 'total time'})</th>
              </tr>
            </thead>
            <tbody>
              {hotspots.map((hotspot, index) => {
                const pct = sortBy === 'self' ? hotspot.pctSelf : hotspot.pctTotal;
                return (
                  <tr key={`${hotspot.key}-${index}`}>
                    <td className="num rank">{index + 1}</td>
                    <td>
                      <a href={`#span-${hotspot.representativeSpanId}`} className="cell-link">
                        <strong>{hotspot.name}</strong>
                        <small>
                          <span>{hotspot.service_name}</span> · <span className={`kind kind-${hotspot.kind}`}>{kindLabel(hotspot.kind)}</span>
                          {hotspot.errorCount > 0 && (
                            <span className="text-error">
                              {' '}
                              · {hotspot.errorCount} error{hotspot.errorCount === 1 ? '' : 's'}
                            </span>
                          )}
                        </small>
                      </a>
                    </td>
                    <td className="num">{hotspot.count}</td>
                    <td className="num strong nowrap">{formatDuration(hotspot.totalSelfMs)}</td>
                    <td className="num nowrap">{formatDuration(hotspot.totalDurationMs)}</td>
                    <td className="share-cell">
                      <div className="share-bar" aria-hidden="true">
                        <span className={sortBy === 'self' ? 'share-fill' : 'share-fill share-fill-alt'} style={{ width: cssPct(pct) }} />
                      </div>
                      <span className="share-pct">{formatPctValue(pct)}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="hint">
        Shares are relative to the trace window ({formatDuration(traceDurationMs)}).
        {anyOver100 ? ' Values above 100% mean concurrent/async spans overlapped.' : ''} Select an operation to open its
        slowest span below.
      </p>
    </section>
  );
}

function statusBadge(span: SpanRow) {
  if (span.status === 'error') return <span className="badge badge-error">Error</span>;
  if (span.status === 'ok') return <span className="badge badge-ok">OK</span>;
  return <span className="badge badge-neutral">Unset</span>;
}

export function WaterfallRow({ node, traceStartMs }: { node: WaterfallNode; traceStartMs: number }) {
  const { span, depth, leftPct, widthPct } = node;
  const attributes = parseStoredAttributes(span.attributes_json);
  const entries = Object.entries(attributes);
  const indent = 10 + Math.min(depth, 24) * 16;
  const displayWidth = leftPct >= 100 ? 0 : Math.min(100 - leftPct, Math.max(widthPct, 0.4));
  const barClass = `wf-bar wf-kind-${span.kind}${span.status === 'error' ? ' wf-bar-error' : ''}`;

  return (
    <li>
      <details className="wf-item" id={`span-${span.span_id}`}>
        <summary className="wf-summary">
          <span className="wf-name" style={{ paddingLeft: `${indent}px` }}>
            <span className="wf-caret" aria-hidden="true">
              ▸
            </span>
            <span className="wf-name-text">
              <span className="wf-title" title={span.name}>
                {span.name}
              </span>
              <span className="wf-sub">
                {span.service_name} · {kindLabel(span.kind)} · self {formatDuration(span.self_time_ms)}
              </span>
            </span>
            <span className="wf-duration">{formatDuration(span.duration_ms)}</span>
          </span>
          <span className="wf-track">
            <span
              className={barClass}
              style={{ left: `${leftPct}%`, width: `${displayWidth}%` }}
              title={`${span.name} — started +${formatDuration(span.start_time_ms - traceStartMs)}, duration ${formatDuration(span.duration_ms)}`}
            />
          </span>
        </summary>
        <div className="wf-detail">
          <dl className="detail-grid">
            <div>
              <dt>Status</dt>
              <dd>
                {statusBadge(span)}
                {span.status_message && <span className="status-msg"> {span.status_message}</span>}
              </dd>
            </div>
            <div>
              <dt>Service</dt>
              <dd>
                {span.service_name}
                {span.service_version && <span className="muted"> · v{span.service_version}</span>}
              </dd>
            </div>
            <div>
              <dt>Kind</dt>
              <dd>{kindLabel(span.kind)}</dd>
            </div>
            <div>
              <dt>Start</dt>
              <dd>
                {formatDateTimeUtc(span.start_time_ms)}{' '}
                <span className="muted">(+{formatDuration(span.start_time_ms - traceStartMs)} from trace start)</span>
              </dd>
            </div>
            <div>
              <dt>Duration</dt>
              <dd>{formatDuration(span.duration_ms)}</dd>
            </div>
            <div>
              <dt>Self time</dt>
              <dd>{formatDuration(span.self_time_ms)}</dd>
            </div>
            <div>
              <dt>Span ID</dt>
              <dd className="mono">{span.span_id}</dd>
            </div>
            <div>
              <dt>Parent span ID</dt>
              <dd className="mono">{span.parent_span_id ?? '— (root)'}</dd>
            </div>
          </dl>
          <h4 className="attr-title">
            Attributes <span className="muted">({entries.length})</span>
          </h4>
          {entries.length === 0 ? (
            <p className="muted">No stored attributes for this span.</p>
          ) : (
            <div className="table-scroll">
              <table className="table attr-table">
                <tbody>
                  {entries.map(([key, value]) => (
                    <tr key={key}>
                      <th scope="row">{key}</th>
                      <td className="mono attr-value">{stringifyAttributeValue(value)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </details>
    </li>
  );
}

export function WaterfallSection({ waterfall }: { waterfall: WaterfallLayout }) {
  const { nodes, traceStartMs, traceDurationMs, orphanCount } = waterfall;
  const skewCount = nodes.filter((node) => {
    if (!node.span.parent_span_id || node.depth === 0) return false;
    const parent = nodes.find((n) => n.span.span_id === node.span.parent_span_id);
    return parent ? node.span.start_time_ms < parent.span.start_time_ms : false;
  }).length;

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Waterfall</h2>
          <p className="muted">
            Indented by parent/child depth, positioned from trace start {formatDateTimeUtc(traceStartMs)} over a{' '}
            {formatDuration(traceDurationMs)} window. Select a span for attributes, status and timings.
          </p>
        </div>
        <div className="legend" aria-label="Span kind legend">
          <span className="legend-item">
            <i className="legend-swatch wf-kind-server" /> Server
          </span>
          <span className="legend-item">
            <i className="legend-swatch wf-kind-client" /> Client
          </span>
          <span className="legend-item">
            <i className="legend-swatch wf-kind-internal" /> Internal
          </span>
          <span className="legend-item">
            <i className="legend-swatch wf-kind-producer" /> Producer/Consumer
          </span>
        </div>
      </div>

      {orphanCount > 0 && (
        <div className="notice">
          {orphanCount} span{orphanCount === 1 ? ' has a' : 's have'} parent span ID not present in this trace; shown at
          the top level (depth 0).
        </div>
      )}
      {skewCount > 0 && (
        <div className="notice">
          {skewCount} child span{skewCount === 1 ? ' starts' : 's start'} before their parent (clock skew); bars use
          absolute times relative to the earliest span.
        </div>
      )}

      {nodes.length === 0 ? (
        <div className="empty-block">
          <p>No spans stored for this trace.</p>
        </div>
      ) : (
        <>
          <div className="wf-axis" aria-hidden="true">
            <div className="wf-axis-label">Span</div>
            <div className="wf-axis-track">
              {[0, 25, 50, 75, 100].map((t) => (
                <span
                  key={t}
                  className={`wf-tick${t === 0 ? ' wf-tick-first' : ''}${t === 100 ? ' wf-tick-last' : ''}`}
                  style={{ left: `${t}%` }}
                >
                  {formatDuration((traceDurationMs * t) / 100)}
                </span>
              ))}
            </div>
          </div>
          <ol className="wf-list">
            {nodes.map((node) => (
              <WaterfallRow key={node.span.span_id} node={node} traceStartMs={traceStartMs} />
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

export interface TraceDetailViewProps {
  project: ProjectRow;
  trace: TraceRow;
  spans: SpanRow[];
  waterfall: WaterfallLayout;
  hotspots: TraceHotspot[];
  sortBy: HotspotSort;
  nowMs: number;
}

export function TraceDetailView({ project, trace, spans, waterfall, hotspots, sortBy, nowMs }: TraceDetailViewProps) {
  const title = traceTitle(trace);
  const status = statusOfTrace(trace);
  const services = [...new Set(spans.map((span) => span.service_name))].sort((a, b) => a.localeCompare(b));
  const baseHref = `/p/${project.slug}/traces/${trace.trace_id}`;

  return (
    <div className="page">
      <HashOpenDetails />
      <div className="breadcrumb">
        <Link href="/">Projects</Link>
        <span aria-hidden="true">/</span>
        <Link href={`/p/${project.slug}`}>{project.name}</Link>
        <span aria-hidden="true">/</span>
        <span className="mono">{trace.trace_id.slice(0, 8)}</span>
      </div>

      <section className="card trace-header">
        <div className="trace-header-top">
          <div>
            <h1 className="trace-title">
              {trace.http_method && <span className="method-chip method-chip-lg">{trace.http_method}</span>}
              <span>{trace.http_route ?? trace.root_name}</span>
            </h1>
            <p className="page-sub">
              {trace.http_route && trace.root_name !== trace.http_route ? `${trace.root_name} · ` : ''}
              root service <strong>{trace.service_name}</strong> · started {formatDateTimeUtc(trace.start_time_ms)} (
              {formatRelative(trace.start_time_ms, nowMs)})
            </p>
          </div>
          <span className={`badge badge-lg ${status.tone === 'error' ? 'badge-error' : 'badge-ok'}`}>{status.label}</span>
        </div>

        <div className="trace-id-row">
          <span className="label">Trace ID</span>
          <code className="trace-id">{trace.trace_id}</code>
          <CopyButton value={trace.trace_id} label="Copy ID" />
          <Link href={`/p/${project.slug}?route=${encodeURIComponent(trace.http_route ?? '')}`} className="btn btn-ghost btn-small">
            Back to traces
          </Link>
        </div>

        <dl className="stat-strip">
          <div className="stat stat-primary">
            <dt>Duration</dt>
            <dd>{formatDuration(trace.duration_ms)}</dd>
          </div>
          <div className="stat">
            <dt>Spans</dt>
            <dd>{trace.span_count}</dd>
          </div>
          <div className="stat">
            <dt>Errors</dt>
            <dd className={trace.error_count > 0 ? 'text-error' : undefined}>{trace.error_count}</dd>
          </div>
          <div className="stat">
            <dt>Environment</dt>
            <dd>{trace.environment ?? '—'}</dd>
          </div>
          <div className="stat stat-wide">
            <dt>Services</dt>
            <dd className="services-list">
              {services.length > 0
                ? services.map((service) => (
                    <span className="badge badge-neutral" key={service}>
                      {service}
                    </span>
                  ))
                : trace.service_name}
            </dd>
          </div>
        </dl>
      </section>

      <HotspotRanking hotspots={hotspots} sortBy={sortBy} baseHref={baseHref} traceDurationMs={waterfall.traceDurationMs} />
      <WaterfallSection waterfall={waterfall} />

      <p className="hint trace-footnote">
        Trace received {formatDateTimeUtc(trace.received_at)} · first span at {formatTimeUtc(trace.start_time_ms)} UTC ·
        title route{' '}
        {title}
      </p>
    </div>
  );
}
