import { API_METRIC_KEYS, AUDIT_METRIC_KEYS, PROBE_METRIC_KEYS } from './metrics.js';
import { HTTP_METHODS, PRESETS } from './types.js';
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
import { finiteNumber as finiteNumberValue, isRecord } from './util/guards.js';

export const BASELINE_VERSION = 3 as const;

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
  const parsed = finiteNumberValue(value);
  if (parsed === undefined) return invalid(context, `${field} must be a finite number`);
  if (parsed < 0) return invalid(context, `${field} must not be negative`);
  return parsed;
}

/** The `runs` contract for a stored entry; `allowZero` is only the v1 legacy path. */
function positiveRuns(value: unknown, context: BaselineContext, allowZero = false): number {
  const runs = finiteNumber(value, context, 'runs');
  if (!Number.isInteger(runs) || runs < 0 || (runs === 0 && !allowZero)) {
    return invalid(context, 'runs must be a positive integer');
  }
  return runs;
}

function assertPresentMetrics(
  value: unknown,
  context: BaselineContext,
  allowed: (key: string) => boolean,
  message: string,
): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) return invalid(context, 'presentMetrics must be an array');
  for (const key of value as unknown[]) {
    if (typeof key !== 'string' || !allowed(key)) return invalid(context, message);
  }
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
  if (!PRESETS.includes(preset as Preset)) {
    return invalid(context, `preset must be one of ${PRESETS.join(', ')}`);
  }

  const runs = value.runs === undefined && legacy ? 0 : positiveRuns(value.runs, context, legacy);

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

  positiveRuns(value.runs, context);

  if (!isRecord(value.metrics)) return invalid(context, 'metrics must be an object');
  for (const key of [...API_METRIC_KEYS, 'status']) {
    finiteNumber(value.metrics[key], context, `metrics.${key}`);
  }

  requiredText(value.url, context, 'url');
  if (value.capturedAt !== undefined) requiredText(value.capturedAt, context, 'capturedAt');

  const result = value as unknown as ApiResult;
  if (value.capturedAt === undefined) result.capturedAt = '';
  return result;
}

function normalizeProbeResult(value: unknown, context: BaselineContext): ProbeResult {
  if (!isRecord(value)) return invalid(context, 'probe entry must be an object');

  positiveRuns(value.runs, context);

  if (!isRecord(value.metrics)) return invalid(context, 'metrics must be an object');
  for (const key of PROBE_METRIC_KEYS) {
    if (value.metrics[key] !== undefined) finiteNumber(value.metrics[key], context, `metrics.${key}`);
  }

  requiredText(value.name, context, 'name');
  if (value.url !== undefined) requiredText(value.url, context, 'url');
  if (value.capturedAt !== undefined) requiredText(value.capturedAt, context, 'capturedAt');
  assertPresentMetrics(
    value.presentMetrics,
    context,
    (key) => (PROBE_METRIC_KEYS as string[]).includes(key),
    'presentMetrics must only contain probe metric keys',
  );
  if (value.samples !== undefined) {
    if (!Array.isArray(value.samples)) return invalid(context, 'samples must be an array');
    value.samples.forEach((sample: unknown, index: number) => {
      if (!isRecord(sample)) return invalid(context, `samples[${index}] must be an object`);
      for (const key of PROBE_METRIC_KEYS) {
        if (sample[key] !== undefined) finiteNumber(sample[key], context, `samples[${index}].${key}`);
      }
    });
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

  positiveRuns(value.runs, context);

  if (typeof value.kind !== 'string' || !ACTION_KINDS.includes(value.kind)) {
    return invalid(context, `kind must be one of ${ACTION_KINDS.join(', ')}`);
  }

  assertActionBag(value.metrics, context, 'metrics');

  requiredText(value.name, context, 'name');
  if (value.label !== undefined) requiredText(value.label, context, 'label');
  if (value.url !== undefined) requiredText(value.url, context, 'url');
  if (value.capturedAt !== undefined) requiredText(value.capturedAt, context, 'capturedAt');
  if (value.diagnosis !== undefined) requiredText(value.diagnosis, context, 'diagnosis');
  assertPresentMetrics(value.presentMetrics, context, () => true, 'presentMetrics must only contain strings');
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

/** Runs one kind's normaliser over a whole baseline section, keyed by entry. */
function normalizeRecord<T>(
  results: Record<string, unknown>,
  path: string,
  normalize: (value: unknown, context: BaselineContext) => T,
): Record<string, T> {
  const normalized: Record<string, T> = {};
  for (const [key, value] of Object.entries(results)) {
    normalized[key] = normalize(value, { path, key });
  }
  return normalized;
}

const normalizeResults = (results: Record<string, unknown>, path: string): Record<string, AuditResult> =>
  normalizeRecord(results, path, (value, context) => normalizeAuditResult(value, context));
const normalizeApiResults = (results: Record<string, unknown>, path: string): Record<string, ApiResult> =>
  normalizeRecord(results, path, normalizeApiResult);
const normalizeProbeResults = (results: Record<string, unknown>, path: string): Record<string, ProbeResult> =>
  normalizeRecord(results, path, normalizeProbeResult);
const normalizeActionResults = (
  results: Record<string, unknown>,
  path: string,
): Record<string, ActionResult> => normalizeRecord(results, path, normalizeActionResult);

/** Total stored entries across every section — the one count doctor and the CLI warning share. */
export function baselineEntryCount(file: BaselineFile): number {
  return (
    Object.keys(file.results).length +
    Object.keys(file.apiResults ?? {}).length +
    Object.keys(file.probeResults ?? {}).length +
    Object.keys(file.actionResults ?? {}).length
  );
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
    // A present-but-malformed section fails loudly; only a missing one is empty.
    const section = <T>(
      field: string,
      normalize: (results: Record<string, unknown>, path: string) => Record<string, T>,
    ): Record<string, T> => {
      if (parsed[field] === undefined) return {};
      if (!isRecord(parsed[field])) {
        throw new Error(
          `Invalid baseline at ${path}: ${field} must be an object. ` +
            'Delete the entry or re-run "pulse audit --update-baseline".',
        );
      }
      return normalize(parsed[field], path);
    };
    return {
      version: BASELINE_VERSION,
      results: normalizeResults(parsed.results, path),
      apiResults: section('apiResults', normalizeApiResults),
      probeResults: section('probeResults', normalizeProbeResults),
      actionResults: section('actionResults', normalizeActionResults),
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
  // Empty sections are omitted so a page-only baseline stays one section long.
  if (file.apiResults && Object.keys(file.apiResults).length > 0) next.apiResults = file.apiResults;
  if (file.probeResults && Object.keys(file.probeResults).length > 0) next.probeResults = file.probeResults;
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
/** The shared comparable shape: present, and every `same` field agrees (runs always). */
function comparableBy<T extends { runs: number }>(
  baseline: T | undefined,
  current: T,
  same: (baseline: T, current: T) => boolean = () => true,
): T | null {
  if (!baseline) return null;
  if (baseline.runs !== current.runs) return null;
  return same(baseline, current) ? baseline : null;
}

export function comparableApiBaseline(baseline: ApiResult | undefined, current: ApiResult): ApiResult | null {
  return comparableBy(baseline, current, (b, c) => b.method === c.method);
}

/** An action baseline is comparable only when the name, kind and run count match. */
export function comparableActionBaseline(
  baseline: ActionResult | undefined,
  current: ActionResult,
): ActionResult | null {
  return comparableBy(baseline, current, (b, c) => b.name === c.name && b.kind === c.kind);
}

/** A probe baseline is comparable only when the name and measured run count match. */
export function comparableProbeBaseline(
  baseline: ProbeResult | undefined,
  current: ProbeResult,
): ProbeResult | null {
  return comparableBy(baseline, current, (b, c) => b.name === c.name);
}

/** Merge `incoming` results into a copy of one baseline section, keyed by `keyOf`. */
function mergeSection<T>(
  existing: Record<string, T> | undefined,
  incoming: readonly T[],
  keyOf: (result: T) => string,
): Record<string, T> {
  const merged = { ...(existing ?? {}) };
  for (const result of incoming) merged[keyOf(result)] = result;
  return merged;
}

/** Keep only `keep` keys of a section (all of them when `keep` is omitted), or undefined when empty. */
function pruneSection<T>(
  existing: Record<string, T> | undefined,
  keep?: Set<string>,
): Record<string, T> | undefined {
  if (!existing) return undefined;
  const kept: Record<string, T> = {};
  for (const [key, result] of Object.entries(existing)) {
    if (!keep || keep.has(key)) kept[key] = result;
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

export function mergeBaseline(
  file: BaselineFile,
  results: AuditResult[],
  apiResults: ApiResult[] = [],
  probeResults: ProbeResult[] = [],
  actionResults: ActionResult[] = [],
): BaselineFile {
  const next: BaselineFile = {
    version: BASELINE_VERSION,
    results: mergeSection(file.results, results, (result) => baselineKey(result.preset, result.url)),
  };

  const api = mergeSection(file.apiResults, apiResults, (result) =>
    apiBaselineKey(result.method, result.url),
  );
  if (Object.keys(api).length > 0) next.apiResults = api;

  const probes = mergeSection(file.probeResults, probeResults, (result) => probeBaselineKey(result.name));
  if (Object.keys(probes).length > 0) next.probeResults = probes;

  const actions = mergeSection(file.actionResults, actionResults, (result) => actionBaselineKey(result.name));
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
  const next: BaselineFile = {
    version: BASELINE_VERSION,
    results: pruneSection(file.results, keepKeys) ?? {},
  };
  const apiResults = pruneSection(file.apiResults, keepApiKeys);
  if (apiResults) next.apiResults = apiResults;
  const probeResults = pruneSection(file.probeResults, keepProbeKeys);
  if (probeResults) next.probeResults = probeResults;
  const actionResults = pruneSection(file.actionResults, keepActionKeys);
  if (actionResults) next.actionResults = actionResults;

  return next;
}
