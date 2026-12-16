import { spawn, type ChildProcess } from 'node:child_process';
import { errorMessage } from './util/errors.js';
import { attachCappedCapture, killTree, waitForChildClose } from './util/subprocess.js';

/**
 * Local dev/preview server support for CI (`--start` + `--wait-for`).
 *
 * The PR and main jobs both need to serve the build they just produced, wait
 * until it responds, audit it, and always take the server down again — even on
 * failure or interrupt. `startServer` owns the whole lifecycle, and
 * `waitForUrl` is the "already running, just wait" variant.
 */
export const DEFAULT_START_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 250;
const PROBE_TIMEOUT_MS = 5_000;

export interface StartedServer {
  /** Terminates the process tree and waits for it to exit. Safe to call twice. */
  stop(): Promise<void>;
}

export interface StartServerOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface WaitForUrlOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function outputTail(stdout: string, stderr: string): string {
  const parts: string[] = [];
  if (stdout.trim().length > 0) parts.push(`stdout:\n${stdout.trim().slice(-2_000)}`);
  if (stderr.trim().length > 0) parts.push(`stderr:\n${stderr.trim().slice(-2_000)}`);
  return parts.length > 0 ? `\n${parts.join('\n')}` : '';
}

interface ProbeResult {
  ready: boolean;
  detail: string;
}

async function probe(url: string, budgetMs: number): Promise<ProbeResult> {
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      method: 'GET',
      signal: AbortSignal.timeout(Math.max(100, budgetMs)),
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return { ready: true, detail: `${response.status}` };
    return {
      ready: false,
      detail: `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`,
    };
  } catch (error) {
    return { ready: false, detail: errorMessage(error) };
  }
}

/** Polls `url` (GET, redirects followed) until it answers 2xx, the timeout passes or the signal aborts. */
export async function waitForUrl(url: string, options: WaitForUrlOptions = {}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let lastDetail = 'no response yet';

  for (;;) {
    if (options.signal?.aborted) throw new Error(`Interrupted while waiting for ${url}`);
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${url} to respond (last: ${lastDetail})`);
    }

    const result = await probe(url, Math.min(PROBE_TIMEOUT_MS, deadline - Date.now()));
    if (result.ready) return;
    lastDetail = result.detail;

    const remaining = deadline - Date.now();
    if (remaining <= 0) continue;
    await sleep(Math.min(POLL_INTERVAL_MS, remaining));
  }
}

/**
 * Starts `command` in a shell, waits for `waitForUrl` to answer, and returns a
 * handle whose `stop()` kills the whole process tree. Any failure while
 * launching or waiting kills the child before rethrowing, so a failed start
 * never leaves an orphaned server behind.
 */
export async function startServer(
  command: string,
  waitForUrl: string,
  options: StartServerOptions = {},
): Promise<StartedServer> {
  if (command.trim().length === 0) throw new Error('--start command must not be empty');

  const child: ChildProcess = spawn(command, {
    cwd: options.cwd,
    env: options.env,
    shell: true,
    // On POSIX a new process group lets stop() kill the shell and every child
    // it spawned (npm -> sh -> node), not just the shell.
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const capture = attachCappedCapture(child, 20_000, 4_000);

  let spawnError: Error | undefined;
  let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let stopped = false;
  child.once('error', (error) => {
    spawnError = error;
  });
  child.once('exit', (code, signal) => {
    exited = { code, signal };
  });

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (process.platform === 'win32') {
      await killTree(child);
    } else if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group is already gone; fall back to the shell handle itself.
        try {
          child.kill('SIGKILL');
        } catch {
          // Already exited.
        }
      }
    }
    await waitForChildClose(child);
  };

  const timeoutMs = options.timeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let lastDetail = 'no response yet';

  try {
    for (;;) {
      if (options.signal?.aborted) {
        throw new Error(`Interrupted while waiting for ${waitForUrl} from "${command}"`);
      }
      if (spawnError) {
        throw new Error(`could not start "${command}": ${errorMessage(spawnError)}`);
      }
      if (exited) {
        const how =
          exited.code !== null ? `exited with code ${exited.code}` : `exited (${exited.signal ?? 'unknown'})`;
        throw new Error(
          `start command ${how} before ${waitForUrl} responded${outputTail(capture.stdout(), capture.stderr())}`,
        );
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for ${waitForUrl} to respond ` +
            `(last: ${lastDetail}); start command: ${command}${outputTail(capture.stdout(), capture.stderr())}`,
        );
      }

      const result = await probe(waitForUrl, Math.min(PROBE_TIMEOUT_MS, deadline - Date.now()));
      if (result.ready) return { stop };
      lastDetail = result.detail;

      const remaining = deadline - Date.now();
      if (remaining <= 0) continue;
      await sleep(Math.min(POLL_INTERVAL_MS, remaining));
    }
  } catch (error) {
    await stop();
    throw error;
  }
}
