import { formatRange } from '../format.js';
import type {
  ActionReportEntry,
  ApiMetricKey,
  ApiReportEntry,
  AuditMetrics,
  Check,
  ProbeMetricKey,
  ProbeReportEntry,
  ReportEntry,
} from '../types.js';
import { metricSpreads, metricStat, type MetricStat } from '../util/variance.js';

export interface SpreadRow {
  check: Check;
  stat: MetricStat;
}

/**
 * Min/max detail for every checked metric that actually varied between the
 * measured runs. Shared by the terminal, Markdown and HTML reporters so they
 * cannot disagree about which metrics had a spread.
 */
export function spreadRows(entry: ReportEntry): SpreadRow[] {
  const samples = entry.audit.samples;
  if (!samples || samples.length < 2) return [];

  const spreads = metricSpreads(samples);
  const rows: SpreadRow[] = [];
  for (const check of entry.checks) {
    const stat = spreads[check.metric as keyof AuditMetrics];
    if (!stat || stat.max === stat.min) continue;
    rows.push({ check, stat });
  }
  return rows;
}

const API_SPREAD_KEYS: ApiMetricKey[] = ['ttfb', 'duration', 'bytes'];

export function apiSpreadRows(entry: ApiReportEntry): SpreadRow[] {
  const samples = entry.result.samples;
  if (!samples || samples.length < 2) return [];

  const rows: SpreadRow[] = [];
  for (const check of entry.checks) {
    if (!API_SPREAD_KEYS.includes(check.metric as ApiMetricKey)) continue;
    const key = check.metric as ApiMetricKey;
    const stat = metricStat(samples.map((sample) => sample[key]));
    if (stat.max === stat.min) continue;
    rows.push({ check, stat });
  }
  return rows;
}

/** Compact `LCP 1.48–1.61s` fragments for the one-line spread summaries. */
export function spreadText(rows: readonly SpreadRow[]): string[] {
  return rows.map(({ check, stat }) => `${check.label} ${formatRange(stat.min, stat.max, check.format)}`);
}

export function spreadParts(entry: ReportEntry): string[] {
  return spreadText(spreadRows(entry));
}

export function apiSpreadParts(entry: ApiReportEntry): string[] {
  return spreadText(apiSpreadRows(entry));
}

const PROBE_SPREAD_KEYS: ProbeMetricKey[] = [
  'windowVisible',
  'viewLoading',
  'domReady',
  'revealed',
  'loadComplete',
  'loadingToReveal',
];

export function probeSpreadRows(entry: ProbeReportEntry): SpreadRow[] {
  const samples = entry.result.samples;
  if (!samples || samples.length < 2) return [];

  const rows: SpreadRow[] = [];
  for (const check of entry.checks) {
    if (!PROBE_SPREAD_KEYS.includes(check.metric as ProbeMetricKey)) continue;
    const key = check.metric as ProbeMetricKey;
    const stat = metricStat(samples.map((sample) => sample[key]));
    if (stat.max === stat.min) continue;
    rows.push({ check, stat });
  }
  return rows;
}

export function probeSpreadParts(entry: ProbeReportEntry): string[] {
  return spreadText(probeSpreadRows(entry));
}

/** Generic action metrics are a bag, so the spread key is the check's metric name itself. */
export function actionSpreadRows(entry: ActionReportEntry): SpreadRow[] {
  const samples = entry.result.samples;
  if (!samples || samples.length < 2) return [];

  const rows: SpreadRow[] = [];
  for (const check of entry.checks) {
    const values = samples.flatMap((sample) =>
      Object.hasOwn(sample, check.metric) ? [sample[check.metric]] : [],
    );
    if (values.length < 2) continue;
    const stat = metricStat(values);
    if (stat.max === stat.min) continue;
    rows.push({ check, stat });
  }
  return rows;
}

export function actionSpreadParts(entry: ActionReportEntry): string[] {
  return spreadText(actionSpreadRows(entry));
}
