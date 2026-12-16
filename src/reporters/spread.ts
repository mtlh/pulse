import { formatRange } from '../format.js';
import { API_METRIC_KEYS, PROBE_METRIC_KEYS } from '../metrics.js';
import type {
  ActionReportEntry,
  ApiReportEntry,
  AuditMetrics,
  Check,
  ProbeReportEntry,
  ReportEntry,
} from '../types.js';
import { metricSpreads, metricStat, type MetricStat } from '../util/variance.js';

export interface SpreadRow {
  check: Check;
  stat: MetricStat;
}

/**
 * The one spread traversal: for every check whose metric varied across the
 * samples, keep its min/median/max. `pick` extracts a check's values from
 * one sample (absent values yield no entry), so page samples (complete),
 * API/probe samples (registry keys) and action samples (sparse bags) all
 * share the <2-samples and flat-stat rules.
 */
function spreadRowsFor<S>(
  samples: readonly S[] | undefined,
  checks: readonly Check[],
  pick: (sample: S, check: Check) => number | undefined,
): SpreadRow[] {
  if (!samples || samples.length < 2) return [];
  const rows: SpreadRow[] = [];
  for (const check of checks) {
    const values = samples.flatMap((sample) => {
      const value = pick(sample, check);
      return value !== undefined ? [value] : [];
    });
    if (values.length < 2) continue;
    const stat = metricStat(values);
    if (stat.max === stat.min) continue;
    rows.push({ check, stat });
  }
  return rows;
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

export function apiSpreadRows(entry: ApiReportEntry): SpreadRow[] {
  const keys = new Set<string>(API_METRIC_KEYS);
  return spreadRowsFor(entry.result.samples, entry.checks, (sample, check) =>
    keys.has(check.metric) ? sample[check.metric as (typeof API_METRIC_KEYS)[number]] : undefined,
  );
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

export function probeSpreadRows(entry: ProbeReportEntry): SpreadRow[] {
  // Probe samples are sparse (only measured metrics are stored), so an
  // absent metric contributes no value — never a fake 0 in the spread.
  const keys = new Set<string>(PROBE_METRIC_KEYS);
  return spreadRowsFor(entry.result.samples, entry.checks, (sample, check) =>
    keys.has(check.metric) ? sample[check.metric as (typeof PROBE_METRIC_KEYS)[number]] : undefined,
  );
}

export function probeSpreadParts(entry: ProbeReportEntry): string[] {
  return spreadText(probeSpreadRows(entry));
}

/** Generic action metrics are a bag, so the spread key is the check's metric name itself. */
export function actionSpreadRows(entry: ActionReportEntry): SpreadRow[] {
  return spreadRowsFor(entry.result.samples, entry.checks, (sample, check) =>
    Object.hasOwn(sample, check.metric) ? sample[check.metric] : undefined,
  );
}

export function actionSpreadParts(entry: ActionReportEntry): string[] {
  return spreadText(actionSpreadRows(entry));
}
