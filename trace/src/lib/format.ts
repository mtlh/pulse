// Presentation helpers shared by server components and presentational views.
// All date formatting is explicit UTC so server-rendered output is stable
// regardless of host timezone or locale.

function trimFixed(value: number, digits: number): string {
  return value
    .toFixed(digits)
    .replace(/\.0+$/, '')
    .replace(/(\.\d*?)0+$/, '$1');
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 0) return '0 µs';
  if (ms < 1) return `${Math.round(ms * 1000)} µs`;
  if (ms < 1000) return `${trimFixed(ms, 1)} ms`;
  if (ms < 60_000) return `${trimFixed(ms / 1000, ms < 10_000 ? 2 : 1)} s`;
  return `${trimFixed(ms / 60_000, 1)} min`;
}

/** Format an already-fractional ratio (0.052 -> "5.2%"). Null renders as an em dash. */
export function formatRatioPercent(ratio: number | null | undefined, digits = 1): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(digits)}%`;
}

/** Format an already-percentage number (52.3 -> "52.3%"). */
export function formatPctValue(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value.toFixed(digits)}%`;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

/** "2026-12-17 20:30:00 UTC" */
export function formatDateTimeUtc(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} UTC`;
}

/** "20:30:00.123" (UTC) */
export function formatTimeUtc(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
}

/** "2026-12-17 20:30" (UTC, minute precision) */
export function formatDateTimeShortUtc(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** Compact relative time such as "42s ago", "5m ago", "3h ago", "2d ago". */
export function formatRelative(ms: number, nowMs: number): string {
  const diff = nowMs - ms;
  const abs = Math.abs(diff);
  const suffix = diff >= 0 ? 'ago' : 'from now';
  if (abs < 1000) return diff >= 0 ? 'just now' : 'in a moment';
  if (abs < 60_000) return `${Math.floor(abs / 1000)}s ${suffix}`;
  if (abs < 3_600_000) return `${Math.floor(abs / 60_000)}m ${suffix}`;
  if (abs < 86_400_000) return `${Math.floor(abs / 3_600_000)}h ${suffix}`;
  return `${Math.floor(abs / 86_400_000)}d ${suffix}`;
}

export function formatCount(value: number): string {
  return value.toLocaleString('en-US');
}

/** Clamp a value to 0..max and return a CSS-ready percentage string. */
export function cssPct(value: number, max = 100): string {
  if (!Number.isFinite(value)) return '0%';
  return `${Math.min(max, Math.max(0, value))}%`;
}

/** Build a query string, omitting empty/undefined values. */
export function buildHref(
  base: string,
  params: Record<string, string | number | boolean | undefined | null>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `${base}?${qs}` : base;
}

export function shortTraceId(traceId: string): string {
  return traceId.length > 12 ? `${traceId.slice(0, 8)}…${traceId.slice(-4)}` : traceId;
}

export function kindLabel(kind: string): string {
  switch (kind) {
    case 'server':
      return 'Server';
    case 'client':
      return 'Client';
    case 'internal':
      return 'Internal';
    case 'producer':
      return 'Producer';
    case 'consumer':
      return 'Consumer';
    default:
      return 'Unspecified';
  }
}

export function statusOfTrace(trace: { error_count: number; status_code: number | null }): {
  label: string;
  tone: 'error' | 'ok' | 'neutral';
} {
  if (trace.error_count > 0 || (trace.status_code !== null && trace.status_code >= 500)) {
    return { label: trace.status_code !== null ? `Error · HTTP ${trace.status_code}` : 'Error', tone: 'error' };
  }
  if (trace.status_code !== null) return { label: `HTTP ${trace.status_code}`, tone: 'ok' };
  return { label: 'OK', tone: 'ok' };
}

/** Human-friendly label for a route cell: method + route, falling back to the root span name. */
export function traceTitle(trace: { http_method: string | null; http_route: string | null; root_name: string }): string {
  if (trace.http_route) return `${trace.http_method ? `${trace.http_method} ` : ''}${trace.http_route}`;
  return trace.root_name;
}

export function stringifyAttributeValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
