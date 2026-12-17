import { readConfig } from '../src/lib/config';
import { createDbClient } from '../src/lib/db';
import { loadLocalEnv } from '../src/lib/load-env';
import { migrate } from '../src/lib/migrations';
import { runRetention } from '../src/lib/retention';

interface Args {
  days?: number;
  maxTraces?: number;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--days') args.days = Number(argv[++i]);
    else if (arg.startsWith('--days=')) args.days = Number(arg.slice('--days='.length));
    else if (arg === '--max-traces') args.maxTraces = Number(argv[++i]);
    else if (arg.startsWith('--max-traces=')) args.maxTraces = Number(arg.slice('--max-traces='.length));
    else throw new Error(`Unknown option: ${arg}`);
  }
  return args;
}

function usage(): void {
  console.log(`Usage: npm run retention -- [--days <n>] [--max-traces <n>]

Deletes traces/spans received more than <n> days ago (default 14, env
PULSE_TRACE_RETENTION_DAYS) and trims each project to the newest <n> traces
(default 20000, env PULSE_TRACE_MAX_TRACES_PER_PROJECT).`);
}

async function main(): Promise<void> {
  loadLocalEnv();
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }
  const config = readConfig();
  const retentionDays = args.days && args.days > 0 ? Math.floor(args.days) : config.retentionDays;
  const maxTracesPerProject =
    args.maxTraces !== undefined && args.maxTraces >= 0 ? Math.floor(args.maxTraces) : config.maxTracesPerProject;

  const client = createDbClient(config);
  try {
    await migrate(client);
    const result = await runRetention(client, { retentionDays, maxTracesPerProject });
    console.log(
      `Retention complete: cutoff ${new Date(result.cutoffMs).toISOString()} (${result.retentionDays} days), cap ${result.maxTracesPerProject} traces/project.`,
    );
    console.log(
      `Removed ${result.totalExpiredTraces} expired traces (${result.totalExpiredSpans} spans), ` +
        `${result.totalCappedTraces} over-cap traces (${result.totalCappedSpans} spans), ` +
        `${result.totalOrphanSpansRemoved} orphan spans.`,
    );
    for (const project of result.projects) {
      console.log(
        `  ${project.slug}: expired ${project.expiredTraces} traces/${project.expiredSpans} spans, ` +
          `capped ${project.cappedTraces}/${project.cappedSpans}, orphans ${project.orphanSpansRemoved}`,
      );
    }
  } finally {
    client.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
