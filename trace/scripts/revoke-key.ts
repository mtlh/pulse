import { readConfig } from '../src/lib/config';
import { createDbClient } from '../src/lib/db';
import { hashIngestKey } from '../src/lib/keys';
import { loadLocalEnv } from '../src/lib/load-env';
import { migrate } from '../src/lib/migrations';
import { revokeKeys } from '../src/lib/projects';

interface Args {
  key?: string;
  prefix?: string;
  hash?: string;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--key') args.key = argv[++i];
    else if (arg.startsWith('--key=')) args.key = arg.slice('--key='.length);
    else if (arg === '--prefix') args.prefix = argv[++i];
    else if (arg.startsWith('--prefix=')) args.prefix = arg.slice('--prefix='.length);
    else if (arg === '--hash') args.hash = argv[++i];
    else if (arg.startsWith('--hash=')) args.hash = arg.slice('--hash='.length);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return args;
}

function usage(): void {
  console.log(`Usage: npm run revoke-key -- (--prefix <ptk_xxxxxxx> | --key <full-ingest-key> | --hash <sha256>)

Revokes matching active ingest keys (sets revoked_at). Revoked keys get HTTP 401
on POST /v1/traces. --prefix revokes every active key with that display prefix.`);
}

async function main(): Promise<void> {
  loadLocalEnv();
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.key && !args.prefix && !args.hash)) {
    usage();
    process.exitCode = args.help ? 0 : 1;
    return;
  }
  const config = readConfig();
  const client = createDbClient(config);
  try {
    await migrate(client);
    const revoked = await revokeKeys(client, {
      prefix: args.prefix,
      hash: args.hash ?? (args.key ? hashIngestKey(args.key) : undefined),
    });
    if (revoked === 0) {
      console.error('No active ingest keys matched.');
      process.exitCode = 1;
      return;
    }
    console.log(`Revoked ${revoked} ingest key${revoked === 1 ? '' : 's'}.`);
  } finally {
    client.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
