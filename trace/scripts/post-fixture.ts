import { readFileSync } from 'node:fs';
import path from 'node:path';

interface Args {
  url: string;
  key?: string;
  file?: string;
  raw: boolean;
  help: boolean;
}

function parseArgs(argv: string[], env: NodeJS.ProcessEnv): Args {
  const args: Args = {
    url: env.PULSE_TRACE_URL ?? 'http://localhost:3000',
    key: env.PULSE_TRACE_INGEST_KEY,
    raw: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--raw') args.raw = true;
    else if (arg === '--url') args.url = argv[++i];
    else if (arg.startsWith('--url=')) args.url = arg.slice('--url='.length);
    else if (arg === '--key') args.key = argv[++i];
    else if (arg.startsWith('--key=')) args.key = arg.slice('--key='.length);
    else if (arg === '--file') args.file = argv[++i];
    else if (arg.startsWith('--file=')) args.file = arg.slice('--file='.length);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return args;
}

function usage(): void {
  console.log(`Usage: npm run post-fixture -- --key <project-ingest-key> [--url http://localhost:3000] [--file fixtures/sample-otlp.json] [--raw]

POSTs an OTLP/HTTP JSON trace fixture to <url>/v1/traces. By default all span
timestamps are shifted so the newest span ends "now", which keeps the sample
trace inside the default 24h hotspot window and recent-range filters.
Use --raw to send the file byte-for-byte (its timestamps are pinned to
2026-12-17T20:30:00Z).`);
}

interface ShiftableSpan {
  startTimeUnixNano?: string | number;
  endTimeUnixNano?: string | number;
  [key: string]: unknown;
}

interface OtlpLike {
  resourceSpans?: Array<{ scopeSpans?: Array<{ spans?: ShiftableSpan[] }> }>;
}

/** Shift every span timestamp so the latest end time lands at `targetEndMs`. */
function shiftTimestampsToNow(payload: OtlpLike, targetEndMs: number): { shiftMs: number; spans: number } {
  let maxEnd = 0n;
  let spans = 0;
  for (const rs of payload.resourceSpans ?? []) {
    for (const ss of rs.scopeSpans ?? []) {
      for (const span of ss.spans ?? []) {
        spans += 1;
        const end = BigInt(String(span.endTimeUnixNano ?? '0'));
        if (end > maxEnd) maxEnd = end;
      }
    }
  }
  if (spans === 0 || maxEnd === 0n) return { shiftMs: 0, spans };
  const targetEndNs = BigInt(targetEndMs) * 1_000_000n;
  const shiftNs = targetEndNs - maxEnd;
  for (const rs of payload.resourceSpans ?? []) {
    for (const ss of rs.scopeSpans ?? []) {
      for (const span of ss.spans ?? []) {
        span.startTimeUnixNano = (BigInt(String(span.startTimeUnixNano)) + shiftNs).toString();
        span.endTimeUnixNano = (BigInt(String(span.endTimeUnixNano)) + shiftNs).toString();
      }
    }
  }
  return { shiftMs: Number(shiftNs / 1_000_000n), spans };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2), process.env);
  if (args.help) {
    usage();
    return;
  }
  if (!args.key) {
    usage();
    console.error('\nMissing --key (or PULSE_TRACE_INGEST_KEY).');
    process.exitCode = 1;
    return;
  }
  const filePath = path.resolve(process.cwd(), args.file ?? 'fixtures/sample-otlp.json');
  const raw = readFileSync(filePath, 'utf8');
  let body = raw;
  let note = 'raw timestamps';

  if (!args.raw) {
    const payload = JSON.parse(raw) as OtlpLike;
    const { shiftMs, spans } = shiftTimestampsToNow(payload, Date.now());
    body = JSON.stringify(payload);
    note = `shifted ${spans} spans by ${shiftMs} ms so the newest ends now`;
  }

  const endpoint = `${args.url.replace(/\/+$/, '')}/v1/traces`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${args.key}`,
      'content-type': 'application/json',
    },
    body,
  });
  const text = await response.text();
  console.log(`POST ${endpoint} -> HTTP ${response.status} (${note})`);
  console.log(text || '(empty body)');
  if (!response.ok) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
