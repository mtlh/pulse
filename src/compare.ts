import { formatDelta, formatPercent, formatValue, type ValueFormat } from './format.js';
import {
  API_METRICS,
  AUDIT_METRICS,
  PROBE_METRICS,
  budgetRuleConfigured,
  type AuditMetricDefinition,
} from './metrics.js';
import type {
  A11yImpact,
  A11yNode,
  A11yViolation,
  ActionBudgetSet,
  ActionResult,
  ApiBudgetSet,
  ApiResult,
  AuditResult,
  BudgetRule,
  Check,
  PageExpectation,
  ProbeBudgetSet,
  ProbeResult,
  PulseConfig,
  Severity,
  Status,
} from './types.js';
import { IMPACT_ORDER } from './util/a11y.js';

function normalizeText(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Stable identity for an a11y node across runs. Rule id alone is too coarse and
 * a selector alone can appear twice on one page with different remedies, so the
 * failure summary is part of the key. Whitespace differences are ignored.
 */
export function violationKey(id: string, selector: string, failureSummary?: string): string {
  return `${id}::${selector}::${normalizeText(failureSummary)}`;
}

interface KnownNodes {
  /** Full identity for nodes whose baseline recorded a failure summary. */
  full: Set<string>;
  /** `id::selector` for baseline nodes that predate failure summaries. */
  baseWithoutSummary: Set<string>;
  /** `id::selector` for every baseline node, used when the current node has no summary. */
  allBase: Set<string>;
}

/**
 * Version 1 baselines stored only `rule id + selector`; current runs also store
 * `failureSummary`. Index both shapes so upgrading does not turn every existing
 * violation into "new" debt.
 */
function indexKnownViolations(baseline: Pick<AuditResult, 'violations'>): KnownNodes {
  const index: KnownNodes = {
    full: new Set(),
    baseWithoutSummary: new Set(),
    allBase: new Set(),
  };

  for (const violation of baseline.violations) {
    const nodes = violation.nodes.length > 0 ? violation.nodes : [{ selector: '' }];
    for (const node of nodes) {
      const base = `${violation.id}::${node.selector}`;
      index.allBase.add(base);
      if (node.failureSummary) {
        index.full.add(violationKey(violation.id, node.selector, node.failureSummary));
      } else {
        index.baseWithoutSummary.add(base);
      }
    }
  }

  return index;
}

function isKnownNode(
  index: KnownNodes,
  id: string,
  selector: string,
  failureSummary: string | undefined,
): boolean {
  const base = `${id}::${selector}`;
  if (!failureSummary) return index.allBase.has(base);
  return index.full.has(violationKey(id, selector, failureSummary)) || index.baseWithoutSummary.has(base);
}

function nodeImpact(node: A11yNode, violation: A11yViolation): A11yImpact {
  return node.impact ?? violation.impact;
}

/**
 * The one violation-key traversal behind every counter: optionally restricted
 * to one impact, optionally excluding nodes the baseline already knows.
 */
function collectViolationKeys(
  result: Pick<AuditResult, 'violations'>,
  options: { known?: KnownNodes; impact?: A11yImpact } = {},
): Set<string> {
  const keys = new Set<string>();
  for (const violation of result.violations) {
    if (violation.nodes.length === 0) {
      if (options.impact !== undefined && violation.impact !== options.impact) continue;
      if (options.known && isKnownNode(options.known, violation.id, '', undefined)) continue;
      keys.add(violationKey(violation.id, ''));
      continue;
    }
    for (const node of violation.nodes) {
      if (options.impact !== undefined && nodeImpact(node, violation) !== options.impact) continue;
      if (options.known && isKnownNode(options.known, violation.id, node.selector, node.failureSummary)) {
        continue;
      }
      keys.add(violationKey(violation.id, node.selector, node.failureSummary));
    }
  }
  return keys;
}

export function countViolationNodes(result: Pick<AuditResult, 'violations'>): number {
  return collectViolationKeys(result).size;
}

/**
 * Counts violation nodes that are not in the baseline. Without a baseline every
 * current node is new (the gate itself deliberately treats this as 0 debt).
 */
export function countNewViolations(
  current: Pick<AuditResult, 'violations'>,
  baseline: Pick<AuditResult, 'violations'> | null,
): number {
  return collectViolationKeys(current, baseline ? { known: indexKnownViolations(baseline) } : {}).size;
}

export function countViolationNodesByImpact(
  result: Pick<AuditResult, 'violations'>,
  impact: A11yImpact,
): number {
  return collectViolationKeys(result, { impact }).size;
}

export function countNewViolationsByImpact(
  current: Pick<AuditResult, 'violations'>,
  baseline: Pick<AuditResult, 'violations'> | null,
  impact: A11yImpact,
): number {
  return collectViolationKeys(current, {
    impact,
    ...(baseline ? { known: indexKnownViolations(baseline) } : {}),
  }).size;
}

/** The status a budget failure takes at a severity: warnings stay visible without failing the build. */
function severityStatus(failed: boolean, severity: Severity): Status {
  return failed ? (severity === 'warn' ? 'warn' : 'fail') : 'pass';
}

/** A budgeted metric that was never measured: fail with the reason, never pass on the 0 placeholder. */
function missingDataCheck(check: Check, reason: string): Check {
  return { ...check, value: 0, formatted: 'no data', status: 'fail', severity: 'error', reason };
}

/** The always-added "did anything measure at all" check for probe/action results. */
function dataPresenceCheck(input: {
  metric: string;
  label: string;
  presentCount: number;
  baselineCount?: number;
  emptyReason: string;
}): Check {
  const { metric, label, presentCount, baselineCount, emptyReason } = input;
  const hasData = presentCount > 0;
  return {
    metric,
    label,
    value: presentCount,
    formatted: hasData ? `${presentCount} metric${presentCount === 1 ? '' : 's'}` : 'no data',
    format: 'count',
    baseline: baselineCount,
    baselineFormatted: baselineCount !== undefined ? String(baselineCount) : undefined,
    status: hasData ? 'pass' : 'fail',
    severity: 'error',
    reason: hasData ? 'within budget' : emptyReason,
  };
}

/**
 * Removes ignored axe rules and recalculates the violation count so the report
 * and the gate stay in agreement.
 */
export function filterIgnoredViolations(audit: AuditResult, ignoreRules?: string[]): AuditResult {
  if (!ignoreRules || ignoreRules.length === 0) return audit;

  const ignored = new Set(ignoreRules);
  const violations = audit.violations.filter((violation) => !ignored.has(violation.id));

  return {
    ...audit,
    violations,
    metrics: {
      ...audit.metrics,
      violations: countViolationNodes({ violations }),
    },
  };
}

interface BudgetEvaluation {
  metric: string;
  label: string;
  value: number;
  baselineValue: number | undefined;
  rule: BudgetRule;
  format: ValueFormat;
  defaultSeverity: Severity;
  strict: boolean;
}

function evaluateBudget(input: BudgetEvaluation): Check {
  const { metric, label, value, rule, format, defaultSeverity, strict } = input;
  // A non-finite recorded value (a NaN from a malformed LHR, a stored baseline
  // edited by hand) must fail closed: every comparison against NaN is false,
  // so without this guard it would silently pass as "within budget".
  const baselineValue =
    input.baselineValue !== undefined && Number.isFinite(input.baselineValue)
      ? input.baselineValue
      : undefined;
  const severity = rule.severity ?? defaultSeverity;
  if (!Number.isFinite(value)) {
    return {
      metric,
      label,
      value,
      formatted: 'no data',
      format,
      baseline: baselineValue,
      baselineFormatted: baselineValue === undefined ? undefined : formatValue(baselineValue, format),
      max: rule.max,
      status: severityStatus(true, severity),
      severity,
      reason: 'recorded value is not a finite number',
    };
  }
  const delta = baselineValue === undefined ? undefined : value - baselineValue;
  const deltaPct =
    baselineValue !== undefined && baselineValue > 0 && delta !== undefined
      ? (delta / baselineValue) * 100
      : undefined;

  const max = rule.max;
  const regression = rule.regression;
  const absoluteBreach = max !== undefined && value > max;
  const regressionEvaluable = regression !== undefined && deltaPct !== undefined;
  const regressionBreach = regression !== undefined && deltaPct !== undefined && deltaPct > regression;
  // In strict mode an absolute budget is a hard ceiling: being better than the
  // baseline does not excuse being over it. Warnings stay warnings.
  const strictAbsoluteBreach = strict && absoluteBreach && severity === 'error';
  // The ratchet only applies when the baseline actually recorded this metric and
  // the change can be expressed as a percentage. A v1 baseline (or a zero
  // baseline value) has no usable comparison, so it must behave like no baseline
  // instead of excusing an absolute breach.
  //
  // Without a regression tolerance there is no "within tolerance" excuse, so
  // inherited debt only ratchets through when the metric did not get worse.
  const improvedOrFlat = delta !== undefined && delta <= 0;
  const ratchetPass =
    max !== undefined &&
    absoluteBreach &&
    !regressionBreach &&
    baselineValue !== undefined &&
    deltaPct !== undefined &&
    severity === 'error' &&
    !strictAbsoluteBreach &&
    (regressionEvaluable || improvedOrFlat);
  let status: Status = 'pass';
  let reason =
    max === undefined && !regressionEvaluable
      ? 'no comparable baseline; regression not evaluated'
      : 'within budget';

  if (absoluteBreach || regressionBreach) {
    if (ratchetPass) {
      // Ratchet behaviour: already over budget before this change. Do not block
      // the PR, but the report still makes the overshoot visible. Warnings stay
      // warnings so noisy metrics remain visible without failing the build.
      status = 'pass';
      reason = `over max ${formatValue(max, format)} but not a regression`;
    } else {
      status = severityStatus(true, severity);
      const causes: string[] = [];
      if (absoluteBreach) causes.push(`over max ${formatValue(max, format)}`);
      if (regressionBreach) causes.push(`regressed ${formatPercent(deltaPct)} vs baseline`);
      reason = causes.join(' and ');
    }
  }

  return {
    metric,
    label,
    value,
    formatted: formatValue(value, format),
    format,
    baseline: baselineValue,
    baselineFormatted: baselineValue === undefined ? undefined : formatValue(baselineValue, format),
    max: rule.max,
    delta,
    deltaPct,
    status,
    severity,
    reason: `${reason}${delta !== undefined ? ` (${formatDelta(delta, format)})` : ''}`,
  };
}

function evaluateMetric(
  metric: AuditMetricDefinition,
  current: AuditResult,
  baseline: AuditResult | null,
  config: PulseConfig,
): Check | null {
  const rule = config.budgets[metric.key];
  if (!budgetRuleConfigured(rule)) return null;

  return evaluateBudget({
    metric: metric.key,
    label: metric.label,
    value: current.metrics[metric.key],
    baselineValue: baseline?.metrics[metric.key],
    rule,
    format: metric.format,
    defaultSeverity: metric.defaultSeverity,
    strict: config.strict === true,
  });
}

function evaluateA11y(current: AuditResult, baseline: AuditResult | null, config: PulseConfig): Check[] {
  const rule = config.budgets.a11y;
  if (!rule) return [];

  const severity = rule.severity ?? 'error';
  const total = countViolationNodes(current);
  const hasBaseline = baseline !== null;
  const checks: Check[] = [];

  if (rule.maxNew !== undefined) {
    // Without a baseline nothing can be "new". Existing debt is recorded via
    // maxViolations; gating on maxNew starts with the first saved baseline.
    const newViolations = hasBaseline ? countNewViolations(current, baseline) : 0;
    const failed = hasBaseline && newViolations > rule.maxNew;
    checks.push({
      metric: 'a11yNew',
      label: 'New a11y violations',
      value: newViolations,
      formatted: String(newViolations),
      format: 'count',
      max: rule.maxNew,
      status: severityStatus(failed, severity),
      severity,
      reason: !hasBaseline
        ? 'no baseline yet; existing violations are recorded but not gated'
        : failed
          ? `max ${rule.maxNew} new violations`
          : 'no new violations',
    });
  }

  for (const impact of IMPACT_ORDER) {
    const max = rule.maxNewByImpact?.[impact];
    if (max === undefined) continue;

    const newViolations = hasBaseline ? countNewViolationsByImpact(current, baseline, impact) : 0;
    const failed = hasBaseline && newViolations > max;
    checks.push({
      metric: `a11yNew:${impact}`,
      label: `New ${impact} a11y`,
      value: newViolations,
      formatted: String(newViolations),
      format: 'count',
      max,
      status: severityStatus(failed, severity),
      severity,
      reason: !hasBaseline
        ? 'no baseline yet; existing violations are recorded but not gated'
        : failed
          ? `max ${max} new ${impact} violations`
          : `no new ${impact} violations`,
    });
  }

  if (rule.maxViolations !== undefined) {
    const failed = total > rule.maxViolations;
    checks.push({
      metric: 'a11yTotal',
      label: 'Total a11y violations',
      value: total,
      formatted: String(total),
      format: 'count',
      max: rule.maxViolations,
      status: severityStatus(failed, severity),
      severity,
      reason: failed ? `max ${rule.maxViolations} total violations` : 'within budget',
    });
  }

  return checks;
}

function normalizedUrl(value: string): string {
  try {
    return new URL(value).href;
  } catch {
    return value;
  }
}

function pathOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).pathname;
  } catch {
    return undefined;
  }
}

/**
 * The intended-page guard. A signed-out audit of a gated route follows the
 * sign-in redirect and can look perfectly green, so when a target declares
 * expectations the final URL, main-document status and body text are checked
 * explicitly. Each mismatch is listed in the check reason so the failure
 * says which page was actually audited.
 */
/** What a runner observed on the page, in the shape the intended-page guard reads. */
export interface IntendedPageObservation {
  finalUrl: string;
  mainDocumentStatus?: number;
  /** Undefined when the body text was not (or could not be) checked. */
  contentMatched?: boolean;
  documentTitle?: string;
}

/**
 * The one intended-page evaluation, shared by the page compare path and the
 * UI-action runner so both spell the same five expectations the same way:
 * URL-normalised final URL, final/not-final path, main-document status, and
 * body text (distinguishing "not checked" from "checked, not present").
 */
export function intendedPageFailures(observed: IntendedPageObservation, expect: PageExpectation): string[] {
  const failures: string[] = [];
  const finalUrl = observed.finalUrl;
  const finalPath = pathOf(finalUrl);

  if (expect.finalUrl !== undefined && normalizedUrl(finalUrl) !== normalizedUrl(expect.finalUrl)) {
    failures.push(`expected final URL ${expect.finalUrl}, got ${finalUrl}`);
  }
  if (expect.finalPath !== undefined && finalPath !== expect.finalPath) {
    failures.push(`expected final path ${expect.finalPath}, got ${finalPath ?? finalUrl}`);
  }
  if (expect.notFinalPath !== undefined && finalPath === expect.notFinalPath) {
    failures.push(
      `final path is ${expect.notFinalPath} (looks like a sign-in redirect; the intended page was not audited)`,
    );
  }
  if (expect.textIncludes !== undefined) {
    if (observed.contentMatched === undefined) {
      failures.push(`body text was not checked for "${expect.textIncludes}"`);
    } else if (!observed.contentMatched) {
      failures.push(
        `body text does not include "${expect.textIncludes}"${observed.documentTitle ? ` (title: ${observed.documentTitle})` : ''}`,
      );
    }
  }
  if (expect.status !== undefined) {
    if (observed.mainDocumentStatus === undefined) {
      failures.push('main-document status was not reported');
    } else if (!expectedStatus(observed.mainDocumentStatus, expect.status)) {
      const wanted = Array.isArray(expect.status) ? expect.status.join(', ') : String(expect.status);
      failures.push(`expected main-document status ${wanted}, got ${observed.mainDocumentStatus}`);
    }
  }
  return failures;
}

export function evaluateIntendedPage(current: AuditResult, expect: PageExpectation): Check {
  const failures = intendedPageFailures(
    {
      finalUrl: current.finalUrl ?? current.url,
      mainDocumentStatus: current.mainDocumentStatus,
      contentMatched: current.contentMatched,
      documentTitle: current.documentTitle,
    },
    expect,
  );

  return {
    metric: 'intendedPage',
    label: 'Intended page',
    value: failures.length,
    formatted:
      failures.length === 0 ? 'ok' : `${failures.length} mismatch${failures.length === 1 ? '' : 'es'}`,
    format: 'count',
    max: 0,
    status: failures.length === 0 ? 'pass' : 'fail',
    severity: 'error',
    reason: failures.length === 0 ? 'within budget' : failures.join('; '),
  };
}

export function compareProbeResult(
  current: ProbeResult,
  baseline: ProbeResult | null,
  budgets: ProbeBudgetSet,
  strict?: boolean,
): Check[] {
  const checks: Check[] = [];
  const present = new Set(current.presentMetrics ?? []);

  for (const metric of PROBE_METRICS) {
    const rule = budgets[metric.key];
    if (!budgetRuleConfigured(rule)) continue;
    const check = evaluateBudget({
      metric: metric.key,
      label: metric.label,
      value: current.metrics[metric.key],
      baselineValue: baseline?.metrics[metric.key],
      rule,
      format: metric.format,
      defaultSeverity: metric.defaultSeverity,
      strict: strict === true,
    });
    // A missing milestone is not a 0 ms launch. Budgets on unmeasured
    // metrics fail with the probe diagnosis instead of passing on zero.
    checks.push(
      present.has(metric.key)
        ? check
        : missingDataCheck(check, current.diagnosis ?? `probe produced no data for ${metric.label}`),
    );
  }

  // Empty probe data always fails, even with no metric budgets configured:
  // a probe that measured nothing must never look like a green launch.
  checks.push(
    dataPresenceCheck({
      metric: 'probeData',
      label: 'Probe data',
      presentCount: present.size,
      baselineCount: baseline?.presentMetrics?.length,
      emptyReason: current.diagnosis ?? 'probe produced no trace marks; nothing was measured',
    }),
  );

  return checks;
}

export interface ActionCompareOptions {
  budgets: ActionBudgetSet;
  strict?: boolean;
}

/**
 * Budgets a generic (ui/command/custom) action. Metric names are
 * consumer-defined, so the label and format come from the budget rule
 * (`label`/`format`, defaulting to the key and `ms`). A budgeted metric the
 * action never produced fails with the diagnosis instead of passing on 0,
 * and an action that produced nothing at all always fails.
 */
export function compareActionResult(
  current: ActionResult,
  baseline: ActionResult | null,
  options: ActionCompareOptions,
): Check[] {
  const checks: Check[] = [];
  const present = new Set(current.presentMetrics ?? []);

  for (const [metric, rule] of Object.entries(options.budgets)) {
    if (!budgetRuleConfigured(rule)) continue;
    const format = rule.format ?? 'ms';
    const check = evaluateBudget({
      metric,
      label: rule.label ?? metric,
      value: current.metrics[metric] ?? 0,
      baselineValue: baseline?.metrics[metric],
      rule,
      format,
      defaultSeverity: 'error',
      strict: options.strict === true,
    });
    checks.push(
      present.has(metric)
        ? check
        : missingDataCheck(check, current.diagnosis ?? `action produced no data for ${rule.label ?? metric}`),
    );
  }

  checks.push(
    dataPresenceCheck({
      metric: 'actionData',
      label: 'Action data',
      presentCount: present.size,
      baselineCount: baseline?.presentMetrics?.length,
      emptyReason: current.diagnosis ?? 'action produced no metrics; nothing was measured',
    }),
  );

  return checks;
}

export function compareResult(
  current: AuditResult,
  baseline: AuditResult | null,
  config: PulseConfig,
): Check[] {
  // buildReport also filters before calling this, but doing it here keeps direct
  // compareResult callers honest and the operation is idempotent.
  const ignoreRules = config.budgets.a11y?.ignoreRules;
  const filteredCurrent = filterIgnoredViolations(current, ignoreRules);
  const filteredBaseline = baseline ? filterIgnoredViolations(baseline, ignoreRules) : null;

  const metricChecks = AUDIT_METRICS.map((metric) =>
    evaluateMetric(metric, filteredCurrent, filteredBaseline, config),
  ).filter((check): check is Check => check !== null);

  const intended =
    'expect' in config && config.expect ? [evaluateIntendedPage(filteredCurrent, config.expect)] : [];

  return [...intended, ...metricChecks, ...evaluateA11y(filteredCurrent, filteredBaseline, config)];
}

export interface ApiCompareOptions {
  budgets: ApiBudgetSet;
  strict?: boolean;
  /** Exact status code or codes that count as success. Defaults to 2xx–3xx. */
  expectStatus?: number | number[];
}

export function expectedStatus(status: number, expectStatus?: number | number[]): boolean {
  if (expectStatus === undefined) return status >= 200 && status < 400;
  const allowed = Array.isArray(expectStatus) ? expectStatus : [expectStatus];
  return allowed.includes(status);
}

function evaluateApiStatus(
  current: ApiResult,
  baseline: ApiResult | null,
  expectStatus: number | number[] | undefined,
): Check {
  const status = current.metrics.status;
  const ok = expectedStatus(status, expectStatus);
  const explicit = expectStatus !== undefined;
  const expectedText = explicit
    ? Array.isArray(expectStatus)
      ? expectStatus.join(', ')
      : String(expectStatus)
    : '2xx–3xx';

  return {
    metric: 'status',
    label: 'HTTP status',
    value: status,
    formatted: String(status),
    format: 'count',
    baseline: baseline?.metrics.status,
    baselineFormatted: baseline ? String(baseline.metrics.status) : undefined,
    status: ok ? 'pass' : explicit ? 'fail' : 'warn',
    severity: explicit ? 'error' : 'warn',
    reason: ok ? 'within expected status' : `expected ${expectedText}, got ${status}`,
  };
}

export function compareApiResult(
  current: ApiResult,
  baseline: ApiResult | null,
  options: ApiCompareOptions,
): Check[] {
  const checks: Check[] = [];

  for (const metric of API_METRICS) {
    const rule = options.budgets[metric.key];
    if (!budgetRuleConfigured(rule)) continue;

    checks.push(
      evaluateBudget({
        metric: metric.key,
        label: metric.label,
        value: current.metrics[metric.key],
        baselineValue: baseline?.metrics[metric.key],
        rule,
        format: metric.format,
        defaultSeverity: metric.defaultSeverity,
        strict: options.strict === true,
      }),
    );
  }

  checks.push(evaluateApiStatus(current, baseline, options.expectStatus));
  return checks;
}
