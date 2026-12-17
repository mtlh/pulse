import { countChecks } from './checks.js';
import {
  compareActionResult,
  compareApiResult,
  compareProbeResult,
  compareResult,
  countViolationNodes,
  filterIgnoredViolations,
} from './compare.js';
import type {
  ActionBudgetSet,
  ActionReportEntry,
  ActionResult,
  ApiBudgetSet,
  ApiReportEntry,
  ApiResult,
  AuditMethod,
  AuditResult,
  Preset,
  ProbeBudgetSet,
  ProbeReportEntry,
  ProbeResult,
  PulseConfig,
  PulseReport,
  ReportEntry,
} from './types.js';

// v6 adds consumer-defined action results. v5 adds probe results. v4 added
// the audit method and the budgets a fast pre-check actually enforced.
export const REPORT_VERSION = '6';

export interface ReportInput {
  result: AuditResult;
  baseline: AuditResult | null;
  config: PulseConfig;
  /** Defaults to `lighthouse` for callers that predate the cheap pre-check. */
  method?: AuditMethod;
  enforcedBudgets?: string[];
}

export interface ApiReportInput {
  result: ApiResult;
  baseline: ApiResult | null;
  budgets: ApiBudgetSet;
  strict?: boolean;
  expectStatus?: number | number[];
}

export interface ProbeReportInput {
  result: ProbeResult;
  baseline: ProbeResult | null;
  budgets: ProbeBudgetSet;
  strict?: boolean;
}

export interface ActionReportInput {
  result: ActionResult;
  baseline: ActionResult | null;
  budgets: ActionBudgetSet;
  strict?: boolean;
}

/**
 * Builds one report entry. Ignored axe rules are removed from both halves of the
 * comparison here so the displayed audit, the checks and the aggregate counts
 * can never disagree.
 */
export function reportEntry(input: ReportInput): ReportEntry {
  const ignoreRules = input.config.budgets.a11y?.ignoreRules;
  const audit = filterIgnoredViolations(input.result, ignoreRules);
  const baseline = input.baseline ? filterIgnoredViolations(input.baseline, ignoreRules) : null;

  const entry: ReportEntry = {
    url: audit.url,
    audit,
    baseline,
    checks: compareResult(audit, baseline, input.config),
    method: input.method ?? 'lighthouse',
  };

  if (input.enforcedBudgets && input.enforcedBudgets.length > 0) {
    entry.enforcedBudgets = input.enforcedBudgets;
  }

  if (ignoreRules && ignoreRules.length > 0) {
    const ignored = input.result.violations.filter((violation) => ignoreRules.includes(violation.id));
    entry.ignoredRules = [...new Set(ignoreRules)];
    entry.ignoredViolations = countViolationNodes({ violations: ignored });
  }

  return entry;
}

export function apiReportEntry(input: ApiReportInput): ApiReportEntry {
  return {
    url: input.result.url,
    method: input.result.method,
    result: input.result,
    baseline: input.baseline,
    checks: compareApiResult(input.result, input.baseline, {
      budgets: input.budgets,
      strict: input.strict,
      expectStatus: input.expectStatus,
    }),
  };
}

export function probeReportEntry(input: ProbeReportInput): ProbeReportEntry {
  return {
    name: input.result.name,
    url: input.result.url,
    result: input.result,
    baseline: input.baseline,
    checks: compareProbeResult(input.result, input.baseline, input.budgets, input.strict),
  };
}

export function actionReportEntry(input: ActionReportInput): ActionReportEntry {
  return {
    name: input.result.name,
    label: input.result.label,
    kind: input.result.kind,
    ...(input.result.url ? { url: input.result.url } : {}),
    result: input.result,
    baseline: input.baseline,
    checks: compareActionResult(input.result, input.baseline, {
      budgets: input.budgets,
      strict: input.strict,
    }),
  };
}

export function buildReport(
  inputs: ReportInput[],
  apiInputs: ApiReportInput[] = [],
  probeInputs: ProbeReportInput[] = [],
  actionInputs: ActionReportInput[] = [],
): PulseReport {
  const entries = inputs.map(reportEntry);
  const apiResults = apiInputs.map(apiReportEntry);
  const probeResults = probeInputs.map(probeReportEntry);
  const actionResults = actionInputs.map(actionReportEntry);
  const checks = [
    ...entries.flatMap((entry) => entry.checks),
    ...apiResults.flatMap((entry) => entry.checks),
    ...probeResults.flatMap((entry) => entry.checks),
    ...actionResults.flatMap((entry) => entry.checks),
  ];

  const presets: Preset[] = [];
  for (const entry of entries) {
    if (!presets.includes(entry.audit.preset)) presets.push(entry.audit.preset);
  }

  const uiRuns = entries.reduce((max, entry) => Math.max(max, entry.audit.runs), 0);
  const apiRuns = apiResults.reduce((max, entry) => Math.max(max, entry.result.runs), 0);
  const probeRuns = probeResults.reduce((max, entry) => Math.max(max, entry.result.runs), 0);
  const actionRuns = actionResults.reduce((max, entry) => Math.max(max, entry.result.runs), 0);
  const counts = countChecks(checks);
  const inputPreset = inputs[0]?.config.preset ?? 'mobile';
  const firstPreset: Preset = presets.length > 0 ? presets[0] : inputPreset;

  const report: PulseReport = {
    version: REPORT_VERSION,
    generatedAt: new Date().toISOString(),
    preset: firstPreset,
    presets,
    runs: Math.max(uiRuns, apiRuns, probeRuns, actionRuns),
    results: entries,
    failed: counts.failed,
    warned: counts.warned,
    passed: counts.passed,
  };

  if (apiResults.length > 0) report.apiResults = apiResults;
  if (probeResults.length > 0) report.probeResults = probeResults;
  if (actionResults.length > 0) report.actionResults = actionResults;
  return report;
}
