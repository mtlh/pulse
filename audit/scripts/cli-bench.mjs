#!/usr/bin/env node
/**
 * Benchmarks Pulse itself: CLI startup paths and the library import.
 *
 *   node scripts/cli-bench.mjs [--samples 7] [--json]
 *
 * This is the payload of the `cli-startup` command action in `.pulse.json`
 * (and `.pulse-self.json`, the actions-only CI gate), so `pulse audit`
 * verifies its own CLI is still fast. Each case runs once as a discarded
 * warm-up, then `--samples` times; the median process wall time is reported.
 * When `PULSE_ACTION_METRICS_FILE` is set (command actions do this), the
 * metric bag is written there as well as printed.
 *
 * Requires a build (`npm run build`): it measures `dist/` exactly as shipped.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cli = path.join(repoRoot, 'dist', 'cli.js');
const indexJs = path.join(repoRoot, 'dist', 'index.js');
const distDir = path.join(repoRoot, 'dist');

function parseArgs(argv) {
  const options = { samples: undefined, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--samples') {
      index += 1;
      options.samples = Number(argv[index]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  console.log(
    'Usage: node scripts/cli-bench.mjs [--samples 7] [--json]\n' +
      'Samples come from --samples, then PULSE_CLI_BENCH_SAMPLES, then the default of 7.',
  );
  process.exit(0);
}

const envSamples = process.env.PULSE_CLI_BENCH_SAMPLES;
const samples = options.samples ?? (envSamples === undefined ? 7 : Number(envSamples));
if (!Number.isInteger(samples) || samples < 1 || samples > 15) {
  console.error('--samples must be an integer between 1 and 15.');
  process.exit(2);
}

if (!existsSync(cli) || !existsSync(indexJs)) {
  console.error('dist/cli.js is missing. Run "npm run build" first.');
  process.exit(2);
}

const importSource = `await import(${JSON.stringify(pathToFileURL(indexJs).href)})`;

// Each case is one cold Node process, exactly how a user invokes the CLI.
const cases = [
  { metric: 'versionMs', args: [cli, '--version'] },
  { metric: 'helpMs', args: [cli, '--help'] },
  { metric: 'doctorMs', args: [cli, 'doctor', '--skip-network'] },
  { metric: 'importMs', args: ['--input-type=module', '-e', importSource] },
];

function runOnce(label, args) {
  const started = performance.now();
  const result = spawnSync(process.execPath, args, {
    cwd: repoRoot,
    env: { ...process.env, NO_COLOR: '1' },
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });
  const durationMs = performance.now() - started;
  if (result.error || result.status !== 0) {
    const detail = (result.stderr ?? '').trim().split(/\r?\n/).slice(-3).join(' ');
    throw new Error(`${label} failed (exit ${result.status ?? 'none'}): ${result.error?.message ?? detail}`);
  }
  return durationMs;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function distBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += distBytes(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}

try {
  const metrics = {};
  for (const testCase of cases) {
    runOnce(testCase.metric, testCase.args); // discarded warm-up
    const timings = [];
    for (let index = 0; index < samples; index += 1) {
      timings.push(runOnce(testCase.metric, testCase.args));
    }
    metrics[testCase.metric] = Math.round(median(timings));
  }
  metrics.distBytes = distBytes(distDir);

  const metricsFile = process.env.PULSE_ACTION_METRICS_FILE;
  if (metricsFile) writeFileSync(metricsFile, `${JSON.stringify({ metrics })}\n`, 'utf8');

  if (options.json) {
    console.log(JSON.stringify(metrics));
  } else {
    for (const [key, value] of Object.entries(metrics)) {
      console.log(
        `${key.padEnd(12)} ${key === 'distBytes' ? `${(value / 1024 / 1024).toFixed(1)} MB` : `${value} ms`}`,
      );
    }
    console.log(JSON.stringify(metrics));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
