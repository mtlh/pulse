#!/usr/bin/env node
import { VERSION } from './version.js';

/**
 * Thin entry point. The exact `--version`/`-V` invocation is answered here
 * so it never imports commander (the bundled CLI chunk), the same way the
 * lazily loaded command actions keep zod and chrome-launcher off the fast
 * paths. Anything else goes through the full commander setup in
 * `cli-main.ts`, whose behaviour (including `--version` with extra args) is
 * unchanged.
 */
const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === '--version' || args[0] === '-V')) {
  console.log(VERSION);
} else {
  const { runCli } = await import('./cli-main.js');
  await runCli();
}
