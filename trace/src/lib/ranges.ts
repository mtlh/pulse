import { MS_PER_DAY, MS_PER_HOUR, MS_PER_MINUTE } from './time';

export interface RangeOption {
  key: string;
  label: string;
  ms: number | null;
}

export const RANGE_OPTIONS: RangeOption[] = [
  { key: '1h', label: 'Last 1 hour', ms: MS_PER_HOUR },
  { key: '6h', label: 'Last 6 hours', ms: 6 * MS_PER_HOUR },
  { key: '24h', label: 'Last 24 hours', ms: 24 * MS_PER_HOUR },
  { key: '7d', label: 'Last 7 days', ms: 7 * MS_PER_DAY },
  { key: '14d', label: 'Last 14 days', ms: 14 * MS_PER_DAY },
  { key: 'all', label: 'All time', ms: null },
];

export const TRACE_LIST_DEFAULT_RANGE = 'all';
export const HOTSPOT_DEFAULT_RANGE = '24h';

export interface ResolvedRange {
  key: string;
  label: string;
  sinceMs: number;
  untilMs: number;
}

/** Resolve a `range` query-param value to an absolute window. Unknown values fall back. */
export function resolveRange(
  option: string | undefined,
  fallbackKey: string,
  nowMs: number,
  options: RangeOption[] = RANGE_OPTIONS,
): ResolvedRange {
  const found = options.find((o) => o.key === option) ?? options.find((o) => o.key === fallbackKey) ?? options[0];
  return {
    key: found.key,
    label: found.label,
    sinceMs: found.ms === null ? 0 : nowMs - found.ms,
    untilMs: nowMs,
  };
}

export { MS_PER_MINUTE };
