import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expandEnv } from '../auth.js';

/**
 * The one subprocess dialect every measured command shares: per-run
 * `${PLACEHOLDER}` substitution before `${ENV_VAR}` expansion, capped
 * stdout/stderr capture, tree-kill on Windows, and settling on stream
 * close rather than process exit (Node may emit `exit` before the final
 * stdio chunks arrive, which would drop trailing marks or the metric bag).
 */

export function substitutePlaceholders(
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

export interface SpawnParts {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

/** Substitutes placeholders (then env vars) in every spawn part. */
export function resolveSpawnParts(
  parts: SpawnParts,
  substitutions: Record<string, string>,
  env: NodeJS.ProcessEnv,
): Required<Pick<SpawnParts, 'command' | 'args' | 'env'>> & { cwd?: string } {
  const resolvedEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(parts.env ?? {})) {
    resolvedEnv[name] = substitutePlaceholders(value, substitutions, env);
  }
  return {
    command: substitutePlaceholders(parts.command, substitutions, env),
    args: (parts.args ?? []).map((arg) => substitutePlaceholders(arg, substitutions, env)),
    env: resolvedEnv,
    cwd: parts.cwd ? substitutePlaceholders(parts.cwd, substitutions, env) : undefined,
  };
}

/**
 * Kills the whole process tree and resolves once the kill is confirmed.
 * Waiting matters: the next run/retry reuses the same profile directory and
 * metrics file, and a still-dying predecessor would corrupt that run.
 */
export async function killTree(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      killer.on('error', () => {
        child.kill('SIGKILL');
        resolve();
      });
      killer.on('exit', () => {
        resolve();
      });
    });
  } else {
    child.kill('SIGKILL');
  }
}

/**
 * Resolves when the child emits `close` (stdio flushed) or `graceMs` passes
 * — a grandchild holding the pipe open must not hang the audit forever.
 */
export async function waitForChildClose(child: ChildProcess, graceMs = 2_000): Promise<void> {
  if (child.exitCode !== null && child.stdout?.destroyed !== false && child.stderr?.destroyed !== false) {
    return;
  }
  await Promise.race([
    new Promise<void>((resolve) => {
      child.once('close', () => {
        resolve();
      });
    }),
    new Promise<void>((resolve) => {
      setTimeout(() => {
        resolve();
      }, graceMs);
    }),
  ]);
}

export interface CappedCapture {
  stdout(): string;
  stderr(): string;
}

/** Keeps only the tail of stdout/stderr, so a chatty command cannot exhaust memory. */
export function attachCappedCapture(
  child: ChildProcess,
  stdoutBytes = 100_000,
  stderrBytes = 1_000,
): CappedCapture {
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout = (stdout + chunk).slice(-stdoutBytes);
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-stderrBytes);
  });
  return {
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

/** A fresh temp directory for one audit target, always removed afterwards. */
export async function withSessionDir<T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
