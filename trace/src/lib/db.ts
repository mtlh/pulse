import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createClient, type Client } from '@libsql/client';
import { readConfig, type AppConfig } from './config';

/**
 * Create a libSQL client for the configured database. For local `file:` URLs the
 * parent directory is created so a fresh checkout works with no setup.
 */
export function createDbClient(config: Pick<AppConfig, 'dbUrl' | 'dbAuthToken'> = readConfig()): Client {
  const url = config.dbUrl;
  if (!url.startsWith('http://') && !url.startsWith('https://') && !url.startsWith('ws://') && !url.startsWith('wss://')) {
    if (url.startsWith('file:')) {
      const rawPath = url.slice('file:'.length).split('?')[0];
      if (rawPath && rawPath !== ':memory:' && !rawPath.startsWith(':')) {
        // Runtime-only local file path (never present on serverless hosts); the
        // ignore hint stops Turbopack from tracing the whole project for it.
        const fsPath = path.resolve(/* turbopackIgnore: true */ process.cwd(), rawPath);
        mkdirSync(/* turbopackIgnore: true */ path.dirname(fsPath), { recursive: true });
      }
    }
  }
  return createClient({ url, authToken: config.dbAuthToken });
}

const globalForDb = globalThis as unknown as { __pulseTraceDb?: Client };

/** Process-wide singleton client used by Next.js route handlers and pages. */
export function getDb(): Client {
  if (!globalForDb.__pulseTraceDb) {
    globalForDb.__pulseTraceDb = createDbClient();
  }
  return globalForDb.__pulseTraceDb;
}

export type DbClient = Client;
