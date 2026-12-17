import { readConfig } from '../src/lib/config';
import { createDbClient } from '../src/lib/db';
import { loadLocalEnv } from '../src/lib/load-env';
import { migrate } from '../src/lib/migrations';

async function main(): Promise<void> {
  loadLocalEnv();
  const config = readConfig();
  const client = createDbClient(config);
  try {
    const ran = await migrate(client);
    if (ran.length === 0) {
      console.log(`Database is up to date (${config.dbUrl}).`);
    } else {
      console.log(`Applied migrations to ${config.dbUrl}: ${ran.join(', ')}`);
    }
  } finally {
    client.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
