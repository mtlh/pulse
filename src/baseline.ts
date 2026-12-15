import { PROBE_METRIC_KEYS } from './metrics.js';
import type {
  A11yViolation,
  ActionResult,
  ApiResult,
  AuditMetrics,
  AuditResult,
  BaselineFile,
  HttpMethod,
  Preset,
  ProbeResult,
} from './types.js';
import { IMPACT_ORDER, isA11yImpact } from './util/a11y.js';
import { isEnoent } from './util/errors.js';
import { readJsonFile, writeJsonFile } from './util/files.js';
import { isRecord } from './util/guards.js';
import { AUDIT_METRIC_KEYS } from './util/variance.js';

export const BASELINE_VERSION = 3 as const;

const HTTP_METHODS: readonly HttpMethod[] = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

interface BaselineContext {
  path: string;
  key: string;
}

function invalid(context: BaselineContext, detail: string): never {
  throw new Error(
    `Invalid baseline at ${context.path} (entry "${context.key}"): ${detail}. ` +
      'Delete the entry or re-run "pulse audit --update-baseline".',
  );
}

function finiteNumber(value: unknown, context: BaselineContext, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return invalid(context, `${field} must be a finite number`);
  }
  if (value < 0) return invalid(context, `${field} must not be negative`);
  return value;
}

function requiredText(value: unknown, context: BaselineContext, field: string): string {
  if (typeof value !== 'string') return invalid(context, `${field} must be a string`);
  return value;
}

/**
 * Baseline files are user-editable JSON, and a pull request can change one.
 * A string or null where a metric belongs used to reach the comparison code
 * unchanged: it crashed the audit at best, or silently disabled that budget at
 * worst. Only recognised, finite, non-negative values are kept, so malformed
 * data fails loudly instead of changing what the gate enforces.
 */
function assertMetrics(value: unknown, context: BaselineContext): void {
  if (value === undefined) return;
  if (!isRecord(value)) return invalid(context, 'metrics must be an object');

  // Unknown keys are ignored rather than rejected so a newer baseline stays
  // readable by an older Pulse; only the metrics Pulse gates on are read.
  for (const name of AUDIT_METRIC_KEYS) {
    const raw = value[name];
    if (raw !== undefined) finiteNumber(raw, context, `metrics.${name}`);
  }
}

function assertNode(value: unknown, context: BaselineContext, field: string): void {
  if (!isRecord(value)) return invalid(context, `${field} must be an object`);

  requiredText(value.selector, context, `${field}.selector`);
  if (value.snippet !== undefined) requiredText(value.snippet, context, `${field}.snippet`);
  if (value.failureSummary !== undefined) {
    requiredText(value.failureSummary, context, `${field}.failureSummary`);
  }
  if (value.impact !== undefined && !isA11yImpact(value.impact)) {
    invalid(context, `${field}.impact must be one of ${IMPACT_ORDER.join(', ')}`);
  }
}

/**
 * Validates violations in place. The parsers only read `id`, `selector` and
 * `failureSummary`, but a missing array or a string selector used to crash
 * `indexKnownViolations` while reading a repository-controlled file.
 */
function normalizeViolations(value: unknown, context: BaselineContext): A11yViolation[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return invalid(context, 'violations must be an array');

  value.forEach((rawViolation, violationIndex) => {
    const field = `violations[${violationIndex}]`;
    if (!isRecord(rawViolation)) return invalid(context, `${field} must be an object`);

    requiredText(rawViolation.id, context, `${field}.id`);
    if (rawViolation.title === undefined) rawViolation.title = rawViolation.id;
    else requiredText(rawViolation.title, context, `${field}.title`);

    if (rawViolation.impact === undefined) rawViolation.impact = 'serious';
    else if (!isA11yImpact(rawViolation.impact)) {
      return invalid(context, `${field}.impact must be one of ${IMPACT_ORDER.join(', ')}`);
    }

    if (rawViolation.nodes === undefined) {
      rawViolation.nodes = [];
      return;
    }
    if (!Array.isArray(rawViolation.nodes)) {
      return invalid(context, `${field}.nodes must be an array`);
    }
    rawViolation.nodes.forEach((node: unknown, nodeIndex: number) => {
      assertNode(node, context, `${field}.nodes[${nodeIndex}]`);
    });
  });

  const violations: unknown[] = value;
  return violations as A11yViolation[];
}

function normalizeAuditResult(
  value: unknown,
  context: BaselineContext,
  /** v1 files predate `runs`; a missing value is kept as 0 so the entry is ignored, not rejected. */
  legacy = false,
): AuditResult {
  if (!isRecord(value)) return invalid(context, 'entry must be an object');

  const preset = value.preset;
  if (preset !== 'mobile' && preset !== 'desktop') {
    return invalid(context, 'preset must be "mobile" or "desktop"');
  }

  const runs = value.runs === undefined && legacy ? 0 : finiteNumber(value.runs, context, 'runs');
  if (!Number.isInteger(runs) || runs < 0 || (runs === 0 && !legacy)) {
    return invalid(context, 'runs must be a positive integer');
  }

  requiredText(value.url, context, 'url');
  if (value.capturedAt !== undefined) requiredText(value.capturedAt, context, 'capturedAt');
  if (value.lighthouseVersion !== undefined) {
    requiredText(value.lighthouseVersion, context, 'lighthouseVersion');
  }
  if (value.chromeVersion !== undefined) requiredText(value.chromeVersion, context, 'chromeVersion');
  assertMetrics(value.metrics, context);

  // Keep every other field (samples, request detail, ...) so updating one URL
  // does not strip the detail stored for the others.
  const result = value as unknown as AuditResult;
  if (value.metrics === undefined) result.metrics = {} as AuditMetrics;
  if (value.capturedAt === undefined) result.capturedAt = '';
  result.runs = runs;
  result.violations = normalizeViolations(value.violations, context);
  if (value.heaviest === undefined) result.heaviest = [];
  else if (!Array.isArray(value.heaviest)) return invalid(context, 'heaviest must be an array');

  return result;
}

function normalizeApiResult(value: unknown, context: BaselineContext): ApiResult {
  if (!isRecord(value)) return invalid(context, 'API entry must be an object');

  const method = value.method;
  if (typeof method !== 'string' || !HTTP_METHODS.includes(method as HttpMethod)) {
    return invalid(context, `method must be one of ${HTTP_METHODS.join(', ')}`);
  }

  const runs = finiteNumber(value.runs, context, 'runs');
  if (!Number.isInteger(runs) || runs < 1) return invalid(context, 'runs must be a positive integer');

  if (!isRecord(value.metrics)) return invalid(context, 'metrics must be an object');
  finiteNumber(value.metrics.ttfb, context, 'metrics.ttfb');
  finiteNumber(value.metrics.duration, context, 'metrics.duration');
  finiteNumber(value.metrics.bytes, context, 'metrics.bytes');
  finiteNumber(value.metrics.status, context, 'metrics.status');

  requiredText(value.url, context, 'url');
  if (value.capturedAt !== undefined) requiredText(value.capturedAt, context, 'capturedAt');

  const result = value as unknown as ApiResult;
  if (value.capturedAt === undefined) result.capturedAt = '';
  return result;
}

function normalizeProbeResult(value: unknown, context: BaselineContext): ProbeResult {
  if (!isRecord(value)) return invalid(context, 'probe entry must be an object');

  const runs = finiteNumber(value.runs, context, 'runs');
  if (!Number.isInteger(runs) || runs < 1) return invalid(context, 'runs must be a positive integer');

  if (!isRecord(value.metrics)) return invalid(context, 'metrics must be an object');
  for (const key of PROBE_METRIC_KEYS) {
    if (value.metrics[key] !== undefined) finiteNumber(value.metrics[key], context, `metrics.${key}`);
  }

  requiredText(value.name, context, 'name');
  if (value.url !== undefined) requiredText(value.url, context, 'url');
  if (value.capturedAt !== undefined) requiredText(value.capturedAt, context, 'capturedAt');
  if (value.presentMetrics !== undefined) {
    if (!Array.isArray(value.presentMetrics)) return invalid(context, 'presentMetrics must be an array');
    for (const key of value.presentMetrics as unknown[]) {
      if (typeof key !== 'string' || !(PROBE_METRIC_KEYS as string[]).includes(key)) {
        return invalid(context, `presentMetrics must only contain probe metric keys`);
      }
    }
  }

  const result = value as unknown as ProbeResult;
  if (value.capturedAt === undefined) result.capturedAt = '';
  return result;
}

const ACTION_KINDS: readonly string[] = ['ui', 'command', 'custom'];

function assertActionBag(value: unknown, context: BaselineContext, field: string): void {
  if (!isRecord(value)) return invalid(context, `${field} must be an object`);
  for (const [key, entry] of Object.entries(value)) {
    finiteNumber(entry, context, `${field}.${key}`);
  }
}

function normalizeActionResult(value: unknown, context: BaselineContext): ActionResult {
  if (!isRecord(value)) return invalid(context, 'action entry must be an object');

  const runs = finiteNumber(value.runs, context, 'runs');
  if (!Number.isInteger(runs) || runs < 1) return invalid(context, 'runs must be a positive integer');

  if (typeof value.kind !== 'string' || !ACTION_KINDS.includes(value.kind)) {
    return invalid(context, `kind must be one of ${ACTION_KINDS.join(', ')}`);
  }

  assertActionBag(value.metrics, context, 'metrics');

  requiredText(value.name, context, 'name');
  if (value.label !== undefined) requiredText(value.label, context, 'label');
  if (value.url !== undefined) requiredText(value.url, context, 'url');
  if (value.capturedAt !== undefined) requiredText(value.capturedAt, context, 'capturedAt');
  if (value.diagnosis !== undefined) requiredText(value.diagnosis, context, 'diagnosis');
  if (value.presentMetrics !== undefined) {
    if (!Array.isArray(value.presentMetrics)) return invalid(context, 'presentMetrics must be an array');
    for (const key of value.presentMetrics as unknown[]) {
      if (typeof key !== 'string') return invalid(context, 'presentMetrics must only contain strings');
    }
  }
  if (value.samples !== undefined) {
    if (!Array.isArray(value.samples)) return invalid(context, 'samples must be an array');
    value.samples.forEach((sample: unknown, index: number) => {
      assertActionBag(sample, context, `samples[${index}]`);
    });
  }

  const result = value as unknown as ActionResult;
  const mutable = value as unknown as Partial<ActionResult>;
  mutable.label ??= mutable.name;
  if (value.capturedAt === undefined) result.capturedAt = '';
  return result;
}

function normalizeActionResults(
  results: Record<string, unknown>,
  path: string,
): Record<string, ActionResult> {
  const normalized: Record<string, ActionResult> = {};
  for (const [key, value] of Object.entries(results)) {
    normalized[key] = normalizeActionResult(value, { path, key });
  }
  return normalized;
}

function normalizeProbeResults(results: Record<string, unknown>, path: string): Record<string, ProbeResult> {
  const normalized: Record<string, ProbeResult> = {};
  for (const [key, value] of Object.entries(results)) {
    normalized[key] = normalizeProbeResult(value, { path, key });
  }
  return normalized;
}

function normalizeResults(results: Record<string, unknown>, path: string): Record<string, AuditResult> {
  const normalized: Record<string, AuditResult> = {};
  for (const [key, value] of Object.entries(results)) {
    normalized[key] = normalizeAuditResult(value, { path, key });
  }
  return normalized;
}

function normalizeApiResults(results: Record<string, unknown>, path: string): Record<string, ApiResult> {
  const normalized: Record<string, ApiResult> = {};
  for (const [key, value] of Object.entries(results)) {
    normalized[key] = normalizeApiResult(value, { path, key });
  }
  return normalized;
}

export function baselinePath(outDir: string): string {
  return `${outDir}/baseline.json`;
}

export function baselineKey(preset: Preset, url: string): string {
  return `${preset}::${url}`;
}

export function apiBaselineKey(method: HttpMethod, url: string): string {
  return `api::${method}::${url}`;
}

export function probeBaselineKey(name: string): string {
  return `probe::${name}`;
}

export function actionBaselineKey(name: string): string {
  return `action::${name}`;
}

function migrateV1(results: Record<string, unknown>, path: string): BaselineFile {
  const migrated: Record<string, AuditResult> = {};

  for (const [key, value] of Object.entries(results)) {
    if (!isRecord(value)) {
      throw new Error(`Unsupported baseline result for ${key}`);
    }

    // v1 allowed a missing preset or url; the old migration defaulted those,
    // so the fallbacks are kept and the entry is read with v1 leniency.
    const preset: Preset = value.preset === 'desktop' ? 'desktop' : 'mobile';
    const url = typeof value.url === 'string' ? value.url : key;
    const entry = normalizeAuditResult({ ...value, preset, url }, { path, key }, true);
    migrated[baselineKey(preset, url)] = entry;
  }

  return { version: BASELINE_VERSION, results: migrated, apiResults: {} };
}

/**
 * Reads and validates a baseline. Entries are repository data that a pull
 * request can change, so every value that feeds a comparison is checked: a
 * malformed metric is an error, not a silently disabled budget.
 */
/**
 * Validates and migrates already-read baseline JSON. Split out of
 * `readBaseline` so callers that also need the raw file (doctor reports the
 * stored version) do not read and parse the same file twice.
 */
export function parseBaseline(parsed: unknown, path: string): BaselineFile {
  if (!isRecord(parsed) || !isRecord(parsed.results)) {
    throw new Error(`Unsupported baseline format in ${path}`);
  }

  if (parsed.version === 1) return migrateV1(parsed.results, path);
  if (parsed.version === 2) {
    // v2 had no API results; keep its page entries and start the API side empty.
    return {
      version: BASELINE_VERSION,
      results: normalizeResults(parsed.results, path),
      apiResults: {},
    };
  }
  if (parsed.version === 3) {
    return {
      version: BASELINE_VERSION,
      results: normalizeResults(parsed.results, path),
      apiResults: isRecord(parsed.apiResults) ? normalizeApiResults(parsed.apiResults, path) : {},
      probeResults: isRecord(parsed.probeResults) ? normalizeProbeResults(parsed.probeResults, path) : {},
      actionResults: isRecord(parsed.actionResults) ? normalizeActionResults(parsed.actionResults, path) : {},
    };
  }

  throw new Error(`Unsupported baseline format in ${path}`);
}

export async function readBaseline(path: string): Promise<BaselineFile> {
  try {
    const parsed: unknown = await readJsonFile(path);
    return parseBaseline(parsed, path);
  } catch (error) {
    if (isEnoent(error)) {
      return { version: BASELINE_VERSION, results: {}, apiResults: {} };
    }
    throw error;
  }
}

export async function writeBaseline(path: string, file: BaselineFile): Promise<void> {
  const next: BaselineFile = { version: BASELINE_VERSION, results: file.results };
  if (file.apiResults && Object.keys(file.apiResults).length > 0) {
    next.apiResults = file.apiResults;
  }
  if (file.probeResults && Object.keys(file.probeResults).length > 0) {
    next.probeResults = file.probeResults;
  }
  if (file.actionResults && Object.keys(file.actionResults).length > 0) {
    next.actionResults = file.actionResults;
  }
  await writeJsonFile(path, next);
}

export function lighthouseMajor(version: string | undefined): number | null {
  if (!version) return null;
  const match = /^v?(\d+)/i.exec(version.trim());
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isFinite(major) ? major : null;
}

/**
 * A baseline from a different preset, run count or Lighthouse major version is
 * not comparable. Return null instead of producing a misleading delta.
 */
export function comparableBaseline(
  baseline: AuditResult | undefined,
  current: AuditResult,
): AuditResult | null {
  if (!baseline) return null;
  if (baseline.preset !== current.preset) return null;
  if (baseline.runs !== current.runs) return null;

  const baselineMajor = lighthouseMajor(baseline.lighthouseVersion);
  const currentMajor = lighthouseMajor(current.lighthouseVersion);
  if (baselineMajor !== null && currentMajor !== null && baselineMajor !== currentMajor) {
    return null;
  }

  return baseline;
}

/**
 * An API baseline is comparable only when the method and measured run count
 * match. Status and size are reported but do not participate in comparability.
 */
export function comparableApiBaseline(baseline: ApiResult | undefined, current: ApiResult): ApiResult | null {
  if (!baseline) return null;
  if (baseline.method !== current.method) return null;
  if (baseline.runs !== current.runs) return null;
  return baseline;
}

/** An action baseline is comparable only when the name, kind and run count match. */
export function comparableActionBaseline(
  baseline: ActionResult | undefined,
  current: ActionResult,
): ActionResult | null {
  if (!baseline) return null;
  if (baseline.name !== current.name) return null;
  if (baseline.kind !== current.kind) return null;
  if (baseline.runs !== current.runs) return null;
  return baseline;
}

/** A probe baseline is comparable only when the measured run count matches. */
export function comparableProbeBaseline(
  baseline: ProbeResult | undefined,
  current: ProbeResult,
): ProbeResult | null {
  if (!baseline) return null;
  if (baseline.name !== current.name) return null;
  if (baseline.runs !== current.runs) return null;
  return baseline;
}

export function mergeBaseline(
  file: BaselineFile,
  results: AuditResult[],
  apiResults: ApiResult[] = [],
  probeResults: ProbeResult[] = [],
  actionResults: ActionResult[] = [],
): BaselineFile {
  const next: BaselineFile = { version: BASELINE_VERSION, results: { ...file.results } };
  for (const result of results) {
    next.results[baselineKey(result.preset, result.url)] = result;
  }

  const api = { ...(file.apiResults ?? {}) };
  for (const result of apiResults) {
    api[apiBaselineKey(result.method, result.url)] = result;
  }
  if (Object.keys(api).length > 0) next.apiResults = api;

  const probes = { ...(file.probeResults ?? {}) };
  for (const result of probeResults) {
    probes[probeBaselineKey(result.name)] = result;
  }
  if (Object.keys(probes).length > 0) next.probeResults = probes;

  const actions = { ...(file.actionResults ?? {}) };
  for (const result of actionResults) {
    actions[actionBaselineKey(result.name)] = result;
  }
  if (Object.keys(actions).length > 0) next.actionResults = actions;

  return next;
}

/**
 * Return a new baseline containing only the requested keys. When
 * `keepApiKeys` is omitted, API entries are preserved: callers that only know
 * about UI targets cannot accidentally drop API history.
 */
export function pruneBaseline(
  file: BaselineFile,
  keepKeys: Set<string>,
  keepApiKeys?: Set<string>,
  keepProbeKeys?: Set<string>,
  keepActionKeys?: Set<string>,
): BaselineFile {
  const results: Record<string, AuditResult> = {};
  for (const [key, result] of Object.entries(file.results)) {
    if (keepKeys.has(key)) results[key] = result;
  }

  const next: BaselineFile = { version: BASELINE_VERSION, results };
  if (file.apiResults) {
    const apiResults: Record<string, ApiResult> = {};
    for (const [key, result] of Object.entries(file.apiResults)) {
      if (!keepApiKeys || keepApiKeys.has(key)) apiResults[key] = result;
    }
    if (Object.keys(apiResults).length > 0) next.apiResults = apiResults;
  }
  if (file.probeResults) {
    const probeResults: Record<string, ProbeResult> = {};
    for (const [key, result] of Object.entries(file.probeResults)) {
      if (!keepProbeKeys || keepProbeKeys.has(key)) probeResults[key] = result;
    }
    if (Object.keys(probeResults).length > 0) next.probeResults = probeResults;
  }
  if (file.actionResults) {
    const actionResults: Record<string, ActionResult> = {};
    for (const [key, result] of Object.entries(file.actionResults)) {
      if (!keepActionKeys || keepActionKeys.has(key)) actionResults[key] = result;
    }
    if (Object.keys(actionResults).length > 0) next.actionResults = actionResults;
  }

  return next;
}
