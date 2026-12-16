import { mkdir } from 'node:fs/promises';
import { resolveRequestHeaders } from './auth.js';
import {
  actionBaselineKey,
  apiBaselineKey,
  baselineEntryCount,
  baselineKey,
  baselinePath,
  lighthouseMajor,
  parseBaseline,
  probeBaselineKey,
} from './baseline.js';
import { findChromeBinary, chromeSandbox } from './chrome.js';
import { expectedStatus } from './compare.js';
import {
  loadConfig,
  resolveActions,
  resolveApiTargets,
  resolveProbeTargets,
  resolveTargets,
  targetUrl,
} from './config.js';
import { LIGHTHOUSE_VERSION } from './lighthouse-version.js';
import type { BaselineFile, PulseConfig, ResolvedApiTarget } from './types.js';
import { errorMessage, isEnoent } from './util/errors.js';
import { readJsonFile } from './util/files.js';
import { isRecord } from './util/guards.js';

export type DoctorStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheck {
  name: string;
  status: DoctorStatus;
  detail: string;
}

export interface DoctorResult {
  ok: boolean;
  checks: DoctorCheck[];
}

export interface DoctorOptions {
  configPath?: string;
  baselinePath?: string;
  skipNetwork?: boolean;
  /** Injection point for tests; defaults to chrome-launcher + CHROME_PATH. */
  checkChrome?: () => Promise<{ ok: boolean; detail: string; warning?: boolean }>;
  /** Injection point for tests; defaults to a HEAD-then-GET fetch. */
  checkUrl?: (url: string) => Promise<{ ok: boolean; detail: string }>;
  /** Injection point for tests; defaults to the read-only API probe. */
  checkApi?: (target: ResolvedApiTarget) => Promise<{ ok: boolean; detail: string }>;
}

function checkNode(): DoctorCheck {
  const version = process.versions.node;
  const [majorRaw, minorRaw] = version.split('.');
  const major = Number.parseInt(majorRaw, 10);
  const minor = Number.parseInt(minorRaw, 10);
  // Mirrors `engines` in package.json (>=22.19.0, Lighthouse 13's floor).
  const supported = major > 22 || (major === 22 && minor >= 19);
  if (supported) {
    return { name: 'node', status: 'pass', detail: `v${version}` };
  }
  return {
    name: 'node',
    status: 'fail',
    detail: `v${version}; Pulse requires Node.js >=22.19.0`,
  };
}

function checkChrome(): { ok: boolean; detail: string; warning?: boolean } {
  const found = findChromeBinary();
  return {
    ok: Boolean(found.path),
    detail: found.warning ? `${found.detail} — ${found.warning}` : found.detail,
    warning: Boolean(found.warning),
  };
}

/**
 * The audit browser loads untrusted pages, so whether its renderer sandbox is
 * available is a security property of the environment, not a cosmetic detail.
 */
function checkSandbox(): DoctorCheck {
  const sandbox = chromeSandbox();
  if (sandbox.noSandbox) {
    return {
      name: 'chrome sandbox',
      status: 'warn',
      detail: `disabled (${sandbox.detail}); the audited page is not isolated from this machine`,
    };
  }
  return { name: 'chrome sandbox', status: 'pass', detail: sandbox.detail };
}

/** HEAD first because it is cheap; some servers reject it, so fall back to GET. */
async function checkUrl(url: string): Promise<{ ok: boolean; detail: string }> {
  const request = async (method: 'HEAD' | 'GET'): Promise<Response> =>
    fetch(url, {
      method,
      redirect: 'follow',
      signal: AbortSignal.timeout(10_000),
    });

  try {
    let response = await request('HEAD');
    if (!response.ok) response = await request('GET');
    const detail = `${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
    return { ok: response.ok, detail };
  } catch (headError) {
    try {
      const response = await request('GET');
      const detail = `${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
      return { ok: response.ok, detail };
    } catch {
      return { ok: false, detail: errorMessage(headError) };
    }
  }
}

/**
 * Doctor only exercises safe API targets. A POST/PUT/PATCH/DELETE request could
 * create data, so those are reported as config-only checks rather than repeated.
 */
async function checkApiTarget(target: ResolvedApiTarget): Promise<{ ok: boolean; detail: string }> {
  if (target.method !== 'GET' && target.method !== 'HEAD') {
    return { ok: true, detail: `${target.method} is configured; doctor does not execute unsafe methods` };
  }

  try {
    const headers = resolveRequestHeaders(target.auth, target.headers);
    const response = await fetch(target.url, {
      method: target.method === 'HEAD' ? 'HEAD' : 'GET',
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.min(target.timeoutMs, 10_000)),
    });
    // The status is all doctor needs; canceling the body keeps the check cheap.
    await response.body?.cancel();
    const detail = `${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
    return { ok: expectedStatus(response.status, target.expectStatus), detail };
  } catch (error) {
    return { ok: false, detail: errorMessage(error) };
  }
}

async function inspectBaseline(path: string): Promise<{ check: DoctorCheck; baseline?: BaselineFile }> {
  let parsed: unknown;
  try {
    parsed = await readJsonFile(path);
  } catch (error) {
    if (isEnoent(error)) {
      return {
        check: {
          name: 'baseline',
          status: 'warn',
          detail: `no baseline at ${path}; run "pulse audit --update-baseline" to create one`,
        },
      };
    }
    return { check: { name: 'baseline', status: 'fail', detail: errorMessage(error) } };
  }

  const rawVersion = isRecord(parsed) ? parsed.version : undefined;

  try {
    // The file was already read above to distinguish "missing" (a warning)
    // from "unreadable" (a failure); parse that copy instead of reading twice.
    const baseline = parseBaseline(parsed, path);
    const uiCount = Object.keys(baseline.results).length;
    const apiCount = Object.keys(baseline.apiResults ?? {}).length;
    const probeCount = Object.keys(baseline.probeResults ?? {}).length;
    const actionCount = Object.keys(baseline.actionResults ?? {}).length;
    const count = baselineEntryCount(baseline);
    const version = rawVersion === 1 ? 'version 1 (migrated in memory)' : `version ${String(rawVersion)}`;
    const parts = [
      uiCount > 0 ? `${uiCount} URL` : null,
      apiCount > 0 ? `${apiCount} API` : null,
      probeCount > 0 ? `${probeCount} probe` : null,
      actionCount > 0 ? `${actionCount} action` : null,
    ].filter(Boolean);
    const breakdown = parts.length > 0 ? ` (${parts.join(', ')})` : '';
    return {
      check: {
        name: 'baseline',
        status: 'pass',
        detail: `${path}: ${version}, ${count} entr${count === 1 ? 'y' : 'ies'}${breakdown}`,
      },
      baseline,
    };
  } catch (error) {
    return { check: { name: 'baseline', status: 'fail', detail: errorMessage(error) } };
  }
}

/** The bundled Lighthouse major, used to explain a baseline that cannot compare. */
function installedLighthouseMajor(): number | null {
  return lighthouseMajor(LIGHTHOUSE_VERSION);
}

function checkTargets(
  config: PulseConfig,
  baseline: BaselineFile,
  currentLighthouseMajor: number | null,
): DoctorCheck[] {
  return resolveTargets(config).map((page) => {
    const url = targetUrl(page);
    const key = baselineKey(page.preset, url);
    const name = `baseline ${page.preset} ${url}`;
    const entry = baseline.results[key];

    if (!Object.hasOwn(baseline.results, key)) {
      return { name, status: 'warn', detail: `no baseline entry for ${key}` };
    }
    if (entry.preset !== page.preset || entry.runs !== page.runs) {
      return {
        name,
        status: 'fail',
        detail: `entry is ${entry.preset}, ${entry.runs} run${entry.runs === 1 ? '' : 's'}; config expects ${page.preset}, ${page.runs}`,
      };
    }

    const entryMajor = lighthouseMajor(entry.lighthouseVersion);
    if (entryMajor !== null && currentLighthouseMajor !== null && entryMajor !== currentLighthouseMajor) {
      return {
        name,
        status: 'fail',
        detail: `entry was captured with Lighthouse ${entry.lighthouseVersion}; installed Lighthouse is major ${currentLighthouseMajor}, so the baseline will be ignored`,
      };
    }

    return { name, status: 'pass', detail: key };
  });
}

interface BaselineTargetSpec {
  key: string;
  name: string;
  /** Why a present entry does not describe the target, or undefined when it matches. */
  mismatch?: string;
}

/**
 * The shared per-kind baseline check: warn when absent, fail with the
 * mismatch detail when present-but-incomparable, pass with the key.
 */
function checkBaselineEntries(specs: ({ entry: unknown } & BaselineTargetSpec)[]): DoctorCheck[] {
  return specs.map((spec) => {
    if (!spec.entry) return { name: spec.name, status: 'warn', detail: `no baseline entry for ${spec.key}` };
    if (spec.mismatch) return { name: spec.name, status: 'fail', detail: spec.mismatch };
    return { name: spec.name, status: 'pass', detail: spec.key };
  });
}

function runsMismatch(entryRuns: number, targetRuns: number): string | undefined {
  return entryRuns === targetRuns
    ? undefined
    : `entry has ${entryRuns} run${entryRuns === 1 ? '' : 's'}; config expects ${targetRuns}`;
}

function checkApiTargets(config: PulseConfig, baseline: BaselineFile): DoctorCheck[] {
  return checkBaselineEntries(
    resolveApiTargets(config).map((target) => {
      const key = apiBaselineKey(target.method, target.url);
      const entry = baseline.apiResults?.[key];
      return {
        key,
        name: `baseline api ${target.method} ${target.url}`,
        entry,
        mismatch: entry ? runsMismatch(entry.runs, target.runs) : undefined,
      };
    }),
  );
}

function checkProbeTargets(config: PulseConfig, baseline: BaselineFile): DoctorCheck[] {
  return checkBaselineEntries(
    resolveProbeTargets(config).map((target) => {
      const key = probeBaselineKey(target.name);
      const entry = baseline.probeResults?.[key];
      return {
        key,
        name: `baseline probe ${target.name}`,
        entry,
        mismatch: entry ? runsMismatch(entry.runs, target.runs) : undefined,
      };
    }),
  );
}

function checkActionTargets(config: PulseConfig, baseline: BaselineFile): DoctorCheck[] {
  return checkBaselineEntries(
    resolveActions(config).map((target) => {
      const key = actionBaselineKey(target.name);
      const entry = baseline.actionResults?.[key];
      const mismatch =
        entry && (entry.kind !== target.kind || entry.runs !== target.runs)
          ? `entry is ${entry.kind}, ${entry.runs} run${entry.runs === 1 ? '' : 's'}; config expects ${target.kind}, ${target.runs}`
          : undefined;
      return { key, name: `baseline action ${target.name}`, entry, mismatch };
    }),
  );
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorResult> {
  const checks: DoctorCheck[] = [checkNode()];

  // Start loading the config (reading the file, importing zod) immediately so
  // it overlaps the Chrome and sandbox checks instead of queueing behind
  // them. The checks array keeps its declared order regardless.
  const configOutcome = loadConfig(options.configPath ?? '.pulse.json').then(
    (config) => ({ config, error: undefined as unknown }),
    (error: unknown) => ({ config: undefined as PulseConfig | undefined, error }),
  );

  const chrome = await (options.checkChrome ?? checkChrome)();
  checks.push({
    name: 'chrome',
    status: !chrome.ok ? 'fail' : chrome.warning ? 'warn' : 'pass',
    detail: chrome.detail,
  });
  checks.push(checkSandbox());

  const { config, error: configError } = await configOutcome;
  if (config) {
    const apiCount = config.api?.length ?? 0;
    const probeCountConfig = config.probe?.length ?? 0;
    const actionCount = resolveActions(config).length;
    const aliasCount = (config.actions ?? []).length - actionCount;
    checks.push({
      name: 'config',
      status: 'pass',
      detail: `${options.configPath ?? '.pulse.json'} (${config.urls.length} URL${
        config.urls.length === 1 ? '' : 's'
      }${apiCount > 0 ? `, ${apiCount} API endpoint${apiCount === 1 ? '' : 's'}` : ''}${
        probeCountConfig > 0 ? `, ${probeCountConfig} probe${probeCountConfig === 1 ? '' : 's'}` : ''
      }${actionCount > 0 ? `, ${actionCount} action${actionCount === 1 ? '' : 's'}` : ''}${
        aliasCount > 0 ? `, ${aliasCount} aliased action${aliasCount === 1 ? '' : 's'}` : ''
      })`,
    });
  } else {
    checks.push({ name: 'config', status: 'fail', detail: errorMessage(configError) });
  }

  const resolvedBaselinePath =
    options.baselinePath ?? (config ? baselinePath(config.report.outDir) : '.pulse/baseline.json');

  // The report-directory probe and the baseline read are independent; run
  // them together and keep the original check order when reporting.
  const [reportCheck, inspected] = await Promise.all([
    (async (): Promise<DoctorCheck | undefined> => {
      if (!config) return undefined;
      const outDir = config.report.outDir;
      try {
        await mkdir(outDir, { recursive: true });
        return { name: 'report', status: 'pass', detail: `${outDir} is writable` };
      } catch (error) {
        return { name: 'report', status: 'fail', detail: `${outDir}: ${errorMessage(error)}` };
      }
    })(),
    inspectBaseline(resolvedBaselinePath),
  ]);
  if (reportCheck) checks.push(reportCheck);
  checks.push(inspected.check);

  if (config && inspected.baseline) {
    checks.push(...checkTargets(config, inspected.baseline, installedLighthouseMajor()));
    checks.push(...checkApiTargets(config, inspected.baseline));
    checks.push(...checkProbeTargets(config, inspected.baseline));
    checks.push(...checkActionTargets(config, inspected.baseline));
  }

  if (!options.skipNetwork && config) {
    const reachable = options.checkUrl ?? checkUrl;
    const apiReachable = options.checkApi ?? checkApiTarget;
    const pages = resolveTargets(config);
    const apiTargets = resolveApiTargets(config);

    // Doctor is diagnostic, so independent checks can run together. Promise.all
    // keeps the declared order in the results while overlapping the requests.
    const uiActions = resolveActions(config).filter(
      (target) => target.kind === 'ui' && target.url !== undefined,
    );
    const [pageChecks, apiChecks, actionChecks] = await Promise.all([
      Promise.all(
        pages.map(async (page): Promise<DoctorCheck> => {
          const url = targetUrl(page);
          const result = await reachable(url);
          return {
            name: `url ${url}`,
            status: result.ok ? 'pass' : 'fail',
            detail: result.detail,
          };
        }),
      ),
      Promise.all(
        apiTargets.map(async (target): Promise<DoctorCheck> => {
          const result = await apiReachable(target);
          return {
            name: `api ${target.method} ${target.url}`,
            status: result.ok ? 'pass' : 'fail',
            detail: result.detail,
          };
        }),
      ),
      Promise.all(
        uiActions.map(async (target): Promise<DoctorCheck> => {
          const result = await reachable(target.url ?? '');
          return {
            name: `action ${target.name} ${target.url ?? ''}`,
            status: result.ok ? 'pass' : 'fail',
            detail: result.detail,
          };
        }),
      ),
    ]);

    checks.push(...pageChecks, ...apiChecks, ...actionChecks);
  }

  return { ok: !checks.some((check) => check.status === 'fail'), checks };
}
