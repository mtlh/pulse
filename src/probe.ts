import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expandEnv } from './auth.js';
import { PROBE_METRIC_KEYS, probeMetrics } from './metrics.js';
import type {
  ProbeMetricKey,
  ProbeMetrics,
  ProbeResult,
  ProbeTraceConfig,
  ResolvedProbeTarget,
} from './types.js';
import { errorMessage } from './util/errors.js';
import { isRecord } from './util/guards.js';
import { median } from './util/median.js';

/**
 * Generic external probes, motivated by Electron shells.
 *
 * Pulse launches a configured command (`runs` times, sequentially), and each
 * run writes a trace file. Milestone timings are read from that file and
 * budgeted through the probe metric registry, so the same baseline, median
 * and reporting machinery covers an Electron launch as it covers a page.
 *
 * The adapter is deliberately generic rather than Electron-shaped: the
 * config names the command, the environment (including whatever switch
 * turns the app's tracing on), the trace format and the event names to map.
 * Whatever speaks that contract — an Electron main process emitting
 * `window:shown`-style marks, a bench script writing JSON, a native binary
 * with a file log — is a probe target. Hardcoding one app's marks here
 * would only move the special case into the runner.
 *
 * Reserved placeholders substituted per run, before `${ENV_VAR}` expansion:
 * `${PULSE_PROBE_TRACE_FILE}`, `${PULSE_PROBE_PROFILE_DIR}`,
 * `${PULSE_PROBE_INDEX}`. Resolved command/env values (which may carry
 * secrets) are never copied into a result.
 */

export interface TraceMark {
  event: string;
  /** Epoch ms of the mark when it can be derived, else `ms` relative time. */
  epochMs?: number;
  ms?: number;
  raw: Record<string, unknown>;
}

const DEFAULT_MARKS: Partial<Record<ProbeMetricKey, string>> = {
  windowVisible: 'window:shown',
  viewLoading: 'view:did-start-loading',
  domReady: 'view:dom-ready',
  revealed: 'view:revealed',
  loadComplete: 'view:did-finish-load',
};

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Parses `jsonl` trace text: one JSON mark per line, optional line prefix. */
export function parseJsonlMarks(text: string, trace: ProbeTraceConfig = {}): TraceMark[] {
  const prefix = trace.prefix ?? '';
  const eventField = trace.eventField ?? 'event';
  const marks: TraceMark[] = [];

  for (const line of text.split(/\r?\n/)) {
    const trimmed = prefix && line.startsWith(prefix) ? line.slice(prefix.length) : line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const event = parsed[eventField];
    if (typeof event !== 'string') continue;

    const at = finiteNumber(parsed.at) ?? finiteNumber(parsed.epochMs) ?? finiteNumber(parsed.time);
    const ms = finiteNumber(parsed.ms) ?? finiteNumber(parsed.elapsedMs);
    const timeOrigin = finiteNumber(parsed.timeOrigin);
    marks.push({
      event,
      raw: parsed,
      ms,
      epochMs: at ?? (ms !== undefined && timeOrigin !== undefined ? timeOrigin + ms : undefined),
    });
  }

  return marks;
}

/** Parses a `json` trace file: `{ metric: number }` or `{ metrics: { … } }`. */
export function parseJsonMetrics(text: string): Partial<ProbeMetrics> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const source = isRecord(parsed.metrics) ? parsed.metrics : parsed;
  const metrics: Partial<ProbeMetrics> = {};
  for (const key of PROBE_METRIC_KEYS) {
    const value = finiteNumber(source[key]);
    if (value !== undefined && value >= 0) metrics[key] = value;
  }
  return metrics;
}

/**
 * Converts marks from one run into spawn-relative probe metrics. Epoch marks
 * are measured from spawns; relative (`performance.now()`) marks use the
 * `timeOrigin` carried by an early mark when present, and otherwise their
 * offset from the earliest mark. `loadingToReveal` is derived when both
 * endpoints were seen.
 */
export function metricsFromMarks(
  marks: readonly TraceMark[],
  spawnAtEpochMs: number,
  trace: ProbeTraceConfig = {},
): Partial<ProbeMetrics> {
  const mapping = { ...DEFAULT_MARKS, ...(trace.marks ?? {}) };
  const originMark = marks.find((mark) => finiteNumber(mark.raw.timeOrigin) !== undefined);
  const originEpoch = originMark ? finiteNumber(originMark.raw.timeOrigin) : undefined;
  const earliestMs = marks.reduce<number | undefined>(
    (earliest, mark) =>
      mark.ms !== undefined ? (earliest === undefined ? mark.ms : Math.min(earliest, mark.ms)) : earliest,
    undefined,
  );

  const toSpawn = (mark: TraceMark | undefined): number | undefined => {
    if (!mark) return undefined;
    if (mark.epochMs !== undefined) return Math.max(0, mark.epochMs - spawnAtEpochMs);
    if (mark.ms !== undefined && originEpoch !== undefined) {
      return Math.max(0, originEpoch + mark.ms - spawnAtEpochMs);
    }
    if (mark.ms !== undefined && earliestMs !== undefined) return Math.max(0, mark.ms - earliestMs);
    return undefined;
  };

  const metrics: Partial<ProbeMetrics> = {};
  for (const key of PROBE_METRIC_KEYS) {
    if (key === 'loadingToReveal') continue;
    const event = mapping[key];
    if (!event) continue;
    const value = toSpawn(marks.find((mark) => mark.event === event));
    if (value !== undefined) metrics[key] = value;
  }

  if (metrics.viewLoading !== undefined && metrics.revealed !== undefined) {
    metrics.loadingToReveal = Math.max(0, metrics.revealed - metrics.viewLoading);
  } else if (mapping.loadingToReveal) {
    const value = toSpawn(marks.find((mark) => mark.event === mapping.loadingToReveal));
    if (value !== undefined) metrics.loadingToReveal = value;
  }

  return metrics;
}

export function presentProbeMetrics(samples: readonly Partial<ProbeMetrics>[]): ProbeMetricKey[] {
  return PROBE_METRIC_KEYS.filter((key) => samples.some((sample) => sample[key] !== undefined));
}

/** Median of the present values per metric; missing metrics stay 0. */
export function pickMedianProbeSample(samples: readonly Partial<ProbeMetrics>[]): ProbeMetrics {
  const metrics = probeMetrics();
  for (const key of PROBE_METRIC_KEYS) {
    const values = samples.flatMap((sample) => (sample[key] !== undefined ? [sample[key]] : []));
    if (values.length > 0) metrics[key] = median(values);
  }
  return metrics;
}

/**
 * Explains empty probe data. The important Electron case: an already-running
 * installed instance holds the single-instance lock, so every benchmark
 * launch quits at module load — only the first startup mark is ever seen,
 * and that must read as a failure with this diagnosis, never as fast numbers.
 */
export function diagnoseProbe(input: {
  marksSeen: readonly string[];
  present: readonly ProbeMetricKey[];
  exitCodes: readonly (number | string | null)[];
  stderrTail?: string;
  traceFound: boolean;
}): string | undefined {
  const { marksSeen, present, exitCodes, stderrTail, traceFound } = input;
  if (present.length > 0 && marksSeen.length > 0) return undefined;

  if (!traceFound || marksSeen.length === 0) {
    return (
      'probe produced no trace marks. Check that the command enables tracing ' +
      '(the trace-file environment), points at the right binary, and finishes loading.' +
      (stderrTail ? ` Last output: ${stderrTail}` : '')
    );
  }

  const onlyStartup = marksSeen.every((event) => /module|loaded|start/i.test(event));
  if (onlyStartup) {
    return (
      `only startup marks seen (${marksSeen.join(', ')}); no window or view marks followed. ` +
      'If an installed instance is already running, it holds the single-instance lock and every ' +
      'new launch quits immediately — close it and re-run. (exit codes: ' +
      `${exitCodes.map(String).join(', ') || 'none'})` +
      (stderrTail ? ` Last output: ${stderrTail}` : '')
    );
  }

  return (
    `trace marks seen (${marksSeen.join(', ')}) did not map to any probe metric. ` +
    'Check trace.marks and the trace format/prefix against what the command emits.' +
    (stderrTail ? ` Last output: ${stderrTail}` : '')
  );
}

function substitutePlaceholders(
  value: string,
  substitutions: Record<string, string>,
  env: NodeJS.ProcessEnv,
): string {
  let result = value;
  for (const [name, replacement] of Object.entries(substitutions)) {
    result = result.split(`\${${name}}`).join(replacement);
  }
  return expandEnv(result, env);
}

function killTree(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    killer.on('error', () => {
      child.kill('SIGKILL');
    });
  } else {
    child.kill('SIGKILL');
  }
}

interface ProbeRunOutcome {
  metrics: Partial<ProbeMetrics>;
  present: ProbeMetricKey[];
  marksSeen: string[];
  exitCode: number | string | null;
  stderrTail?: string;
  traceFound: boolean;
}

async function launchOnce(
  target: ResolvedProbeTarget,
  runIndex: number,
  profileDir: string,
  traceFile: string,
  env: NodeJS.ProcessEnv,
): Promise<ProbeRunOutcome> {
  const substitutions = {
    PULSE_PROBE_TRACE_FILE: traceFile,
    PULSE_PROBE_PROFILE_DIR: profileDir,
    PULSE_PROBE_INDEX: String(runIndex),
  };
  const command = substitutePlaceholders(target.command, substitutions, env);
  const args = target.args.map((arg) => substitutePlaceholders(arg, substitutions, env));
  const extraEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(target.env)) {
    extraEnv[name] = substitutePlaceholders(value, substitutions, env);
  }

  await writeFile(traceFile, '', 'utf8');
  const spawnAt = Date.now();
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    ...extraEnv,
    PULSE_PROBE_TRACE_FILE: traceFile,
    PULSE_PROBE_PROFILE_DIR: profileDir,
  };
  // Terminals and agents often export ELECTRON_RUN_AS_NODE=1, which silently
  // turns an Electron binary into plain Node (the app never starts and the
  // trace stays empty). Drop it unless the target explicitly sets it.
  if (!('ELECTRON_RUN_AS_NODE' in extraEnv)) delete childEnv.ELECTRON_RUN_AS_NODE;
  const cwd = target.cwd ? substitutePlaceholders(target.cwd, substitutions, env) : undefined;
  const child = spawn(command, args, {
    cwd,
    env: childEnv,
    shell: false,
    windowsHide: true,
  });

  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-1000);
  });
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout = (stdout + chunk).slice(-100_000);
  });

  const readTrace = async (): Promise<{
    marks: TraceMark[];
    jsonMetrics?: Partial<ProbeMetrics>;
    found: boolean;
  }> => {
    let text: string;
    try {
      text = await readFile(traceFile, 'utf8');
    } catch {
      return { marks: [], found: false };
    }
    if (target.trace.format === 'json') {
      const metrics = parseJsonMetrics(text);
      return { marks: [], jsonMetrics: metrics, found: metrics !== undefined };
    }
    // Some apps can only write marks to stdout (prefixed lines land there too).
    const fileMarks = parseJsonlMarks(text, target.trace);
    const stdoutMarks = parseJsonlMarks(stdout, target.trace);
    return { marks: [...fileMarks, ...stdoutMarks], found: text.trim().length > 0 || stdoutMarks.length > 0 };
  };

  const outcome = await new Promise<ProbeRunOutcome>((resolve, reject) => {
    let settled = false;
    let exitCode: number | string | null = null;

    const finish = async (): Promise<void> => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timer);
      killTree(child);
      const { marks, jsonMetrics, found } = await readTrace().catch(
        (): Awaited<ReturnType<typeof readTrace>> => ({
          marks: [],
          found: false,
        }),
      );
      const metrics = jsonMetrics ?? metricsFromMarks(marks, spawnAt, target.trace);
      const present = PROBE_METRIC_KEYS.filter((key) => metrics[key] !== undefined);
      resolve({
        metrics,
        present,
        marksSeen: marks.map((mark) => mark.event),
        exitCode,
        stderrTail: stderr.trim().slice(-300) || undefined,
        traceFound: found,
      });
    };

    const poll = setInterval(() => {
      void (async () => {
        if (target.waitForMarks.length === 0) return;
        const { marks } = await readTrace().catch(() => ({ marks: [] as TraceMark[] }));
        const seen = new Set(marks.map((mark) => mark.event));
        if (target.waitForMarks.every((event) => seen.has(event))) await finish();
      })();
    }, 100);
    poll.unref();

    const timer = setTimeout(() => {
      void finish();
    }, target.timeoutMs);
    timer.unref();

    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timer);
      reject(new Error(`probe "${target.name}" could not launch ${command}: ${errorMessage(error)}`));
    });
    child.once('exit', (code) => {
      exitCode = code;
      void finish();
    });
  });

  return outcome;
}

/**
 * Launches a probe target `runs` times (sequentially, like page runs) and
 * returns the median metrics plus per-run samples. A run that produces no
 * usable marks contributes an empty sample and a diagnosis; the comparison
 * layer turns missing data into a failing check.
 */
export async function runProbeAudit(
  target: ResolvedProbeTarget,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProbeResult> {
  if (!Number.isInteger(target.runs) || target.runs < 1) {
    throw new Error(`probe runs must be a positive integer, received ${target.runs}`);
  }

  // Fail on an unexpandable secret or placeholder before launching anything.
  const substitutions = {
    PULSE_PROBE_TRACE_FILE: 'probe-trace',
    PULSE_PROBE_PROFILE_DIR: 'probe-profile',
    PULSE_PROBE_INDEX: '0',
  };
  substitutePlaceholders(target.command, substitutions, env);
  for (const value of [...target.args, ...Object.values(target.env), ...(target.cwd ? [target.cwd] : [])]) {
    substitutePlaceholders(value, substitutions, env);
  }

  const sessionDir = await mkdtemp(path.join(tmpdir(), 'pulse-probe-'));
  const samples: (Partial<ProbeMetrics> & { present: ProbeMetricKey[] })[] = [];
  const marksSeen: string[] = [];
  const exitCodes: (number | string | null)[] = [];
  let traceFound = false;
  let lastStderr: string | undefined;

  try {
    const persistentProfile = path.join(sessionDir, 'profile');
    for (let run = 0; run < target.runs; run += 1) {
      const profileDir = target.freshProfile ? path.join(sessionDir, `profile-${run}`) : persistentProfile;
      const traceFile = path.join(sessionDir, `run-${run}.trace`);
      const outcome = await launchOnce(target, run, profileDir, traceFile, env);
      samples.push({ ...outcome.metrics, present: outcome.present });
      for (const event of outcome.marksSeen) {
        if (!marksSeen.includes(event)) marksSeen.push(event);
      }
      exitCodes.push(outcome.exitCode);
      traceFound = traceFound || outcome.traceFound;
      lastStderr = outcome.stderrTail ?? lastStderr;
    }
  } finally {
    await rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
  }

  const present = presentProbeMetrics(samples);
  const diagnosis = diagnoseProbe({
    marksSeen,
    present,
    exitCodes,
    stderrTail: lastStderr,
    traceFound,
  });

  return {
    name: target.name,
    ...(target.url ? { url: target.url } : {}),
    runs: target.runs,
    capturedAt: new Date().toISOString(),
    metrics: pickMedianProbeSample(samples),
    samples: samples.map((sample) => {
      const metrics = probeMetrics();
      for (const key of PROBE_METRIC_KEYS) {
        if (sample[key] !== undefined) metrics[key] = sample[key];
      }
      return metrics;
    }),
    presentMetrics: present,
    marksSeen,
    ...(diagnosis ? { diagnosis } : {}),
    exitCodes,
  };
}
