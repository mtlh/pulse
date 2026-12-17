import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as api from '../src/index.js';

/**
 * The public entry point is the contract consumers import. Unit tests import
 * modules directly, so a dropped or typo'd re-export in `src/index.ts` (or a
 * name tsup tree-shakes out of `dist/index.js`) previously failed nowhere.
 * This snapshot fails the moment the runtime surface changes on purpose or
 * by accident; update it deliberately, in the same commit as the API change.
 */
const EXPECTED_RUNTIME_EXPORTS = [
  'A11Y_METRIC_LABEL',
  'API_METRIC_KEYS',
  'API_METRICS',
  'AUDIT_METRIC_KEYS',
  'AUDIT_METRICS',
  'BASELINE_VERSION',
  'FAST_SIZE_METRICS',
  'FAST_TIMING_METRICS',
  'HTTP_METHODS',
  'IMPACT_ORDER',
  'PRESETS',
  'PROBE_METRIC_KEYS',
  'PROBE_METRICS',
  'PulseConfigError',
  'REPORT_VERSION',
  'VERSION',
  'actionBaselineKey',
  'actionReportEntry',
  'actionSpreadParts',
  'actionSpreadRows',
  'apiBaselineKey',
  'apiReportEntry',
  'apiSpreadParts',
  'apiSpreadRows',
  'attachCappedCapture',
  'auditMetrics',
  'auditTargets',
  'baselineEntryCount',
  'baselineKey',
  'baselinePath',
  'budgetRuleConfigured',
  'budgetsFromResult',
  'buildReport',
  'checkNotes',
  'checkView',
  'checkViews',
  'chromeLaunchFlags',
  'chromeSandbox',
  'comparableActionBaseline',
  'comparableApiBaseline',
  'comparableBaseline',
  'comparableProbeBaseline',
  'compareActionResult',
  'compareApiResult',
  'compareProbeResult',
  'compareResult',
  'configSchema',
  'countChecks',
  'countNewViolations',
  'countNewViolationsByImpact',
  'countViolationNodes',
  'countViolationNodesByImpact',
  'createAuditSession',
  'decideFastPath',
  'defaultConfig',
  'diagnoseProbe',
  'errorMessage',
  'evaluateIntendedPage',
  'expandEnv',
  'expectedStatus',
  'extractResult',
  'fastAuditResult',
  'filterIgnoredViolations',
  'findApiMetric',
  'findAuditMetric',
  'findCheck',
  'findChromeBinary',
  'findProbeMetric',
  'finiteNumber',
  'formatBytes',
  'formatDelta',
  'formatPercent',
  'formatRange',
  'formatValue',
  'installedLighthouseVersion',
  'intendedPageFailures',
  'isA11yImpact',
  'isEnoent',
  'isNonNegativeFinite',
  'isPositiveInteger',
  'isRecord',
  'isWsl',
  'killTree',
  'lighthouseMajor',
  'linuxChromeCandidates',
  'loadConfig',
  'mapWithConcurrency',
  'measureFast',
  'median',
  'medianActionMetrics',
  'medianPresent',
  'medianRepresentative',
  'mergeBaseline',
  'metricSpreads',
  'metricStat',
  'metricsFromMarks',
  'padRight',
  'parseActionMetricBag',
  'parseBytes',
  'parseCount',
  'parseDuration',
  'parseJsonMetrics',
  'parseJsonlMarks',
  'parsePercent',
  'parseScore',
  'pickMedianApiSample',
  'pickMedianProbeSample',
  'pickMedianRun',
  'plural',
  'presentActionMetrics',
  'presentMetricKeys',
  'presentProbeMetrics',
  'presentValues',
  'printReport',
  'probeBaselineKey',
  'probeMetrics',
  'probeReportEntry',
  'probeSpreadParts',
  'probeSpreadRows',
  'pruneBaseline',
  'readBaseline',
  'readJsonFile',
  'readTextFile',
  'readTextIfPresent',
  'renderHtml',
  'renderMarkdown',
  'reportEntry',
  'resolveActions',
  'resolveApiTargets',
  'resolveAuthHeaders',
  'resolveCookieHeader',
  'resolvePageConfig',
  'resolveProbeTargets',
  'resolveRequestHeaders',
  'resolveSpawnParts',
  'resolveTargets',
  'runApiAudit',
  'runAudit',
  'runCommandAction',
  'runCustomAction',
  'runDoctor',
  'runProbeAudit',
  'runUiAction',
  'sameOrigin',
  'spreadParts',
  'spreadRows',
  'substitutePlaceholders',
  'sumRequestBytes',
  'targetUrl',
  'timingBudgetsConfigured',
  'truncate',
  'upsertSummary',
  'violationKey',
  'waitForChildClose',
  'withRetries',
  'withSessionDir',
  'worstImpact',
  'writeBaseline',
  'writeConfig',
  'writeHtmlReport',
  'writeJsonFile',
  'writeJsonReport',
  'writeTextFile',
];

describe('public API surface (src/index.ts)', () => {
  it('exports exactly the expected runtime names, every one defined', () => {
    expect(Object.keys(api).sort()).toEqual([...EXPECTED_RUNTIME_EXPORTS].sort());
    for (const [name, value] of Object.entries(api)) {
      expect(value, name).not.toBeUndefined();
    }
  });

  it('VERSION matches package.json', async () => {
    const pkg = JSON.parse(await readFile(path.join(process.cwd(), 'package.json'), 'utf8')) as {
      version: string;
    };
    expect(api.VERSION).toBe(pkg.version);
  });

  it('smoke-calls the entry points a library consumer reaches first', () => {
    expect(api.buildReport([])).toMatchObject({ passed: 0, failed: 0, warned: 0 });
    expect(api.findAuditMetric('lcp')?.label).toBe('LCP');
    expect(api.findApiMetric('ttfb')?.label).toBe('TTFB');
    expect(api.findProbeMetric('revealed')?.label).toContain('revealed');
    expect(api.parseBytes('1kb')).toBe(1024);
    expect(api.auditMetrics()).toMatchObject({ lcp: 0, violations: 0 });
    expect(api.probeMetrics()).toMatchObject({ revealed: 0 });
    expect(api.API_METRIC_KEYS).toEqual(['ttfb', 'duration', 'bytes']);
    expect(api.HTTP_METHODS).toContain('GET');
    expect(api.PRESETS).toEqual(['mobile', 'desktop']);
    expect(api.baselineEntryCount({ version: 3, results: {}, apiResults: {}, actionResults: {} })).toBe(0);
  });
});
