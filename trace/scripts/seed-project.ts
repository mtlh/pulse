import { readConfig } from '../src/lib/config';
import { createDbClient } from '../src/lib/db';
import { loadLocalEnv } from '../src/lib/load-env';
import { migrate } from '../src/lib/migrations';
import { seedProjectWithKey } from '../src/lib/projects';

interface Args {
  slug?: string;
  name?: string;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { help: false };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--slug') args.slug = argv[++i];
    else if (arg.startsWith('--slug=')) args.slug = arg.slice('--slug='.length);
    else if (arg === '--name') args.name = argv[++i];
    else if (arg.startsWith('--name=')) args.name = arg.slice('--name='.length);
    else if (!arg.startsWith('-')) positional.push(arg);
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!args.slug && positional.length > 0) args.slug = positional[0];
  return args;
}

function usage(): void {
  console.log(`Usage: npm run seed -- --slug <slug> [--name "<Display name>"] [--slug=<slug>] [--name=<name>]

Adds the project if it does not exist (or reuses the existing slug) and mints a
new ingest key. Only the SHA-256 hash and a short display prefix are stored;
the full key is printed once, so copy it somewhere safe.`);
}

async function main(): Promise<void> {
  loadLocalEnv();
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.slug) {
    usage();
    process.exitCode = args.help ? 0 : 1;
    return;
  }
  const config = readConfig();
  const client = createDbClient(config);
  try {
    await migrate(client);
    const result = await seedProjectWithKey(client, { slug: args.slug, name: args.name });
    console.log('');
    console.log(`${result.projectCreated ? 'Created' : 'Updated'} project: ${result.project.name} (${result.project.slug})`);
    console.log(`Project ID: ${result.project.id}`);
    console.log('');
    console.log('Ingest key (shown once - store it now):');
    console.log(`  ${result.key.key}`);
    console.log('');
    console.log(`Key prefix (stored for display): ${result.key.prefix}`);
    console.log(`Key SHA-256 (stored):            ${result.key.hash}`);
    console.log('');
    console.log('Use it as: Authorization: Bearer <key>  on  POST /v1/traces');
    console.log('Revoke it later with: npm run revoke-key -- --prefix ' + result.key.prefix);
    console.log(`Database: ${config.dbUrl}`);
  } finally {
    client.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
