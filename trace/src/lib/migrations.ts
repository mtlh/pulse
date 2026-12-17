import type { Client } from '@libsql/client';

export interface Migration {
  id: string;
  statements: string[];
}

export const MIGRATIONS: Migration[] = [
  {
    id: '0001_init',
    statements: [
      `CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS project_keys (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        key_prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        revoked_at INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS project_keys_project ON project_keys (project_id)`,
      `CREATE TABLE IF NOT EXISTS traces (
        project_id TEXT NOT NULL REFERENCES projects(id),
        trace_id TEXT NOT NULL,
        service_name TEXT NOT NULL,
        root_name TEXT NOT NULL,
        http_method TEXT,
        http_route TEXT,
        status_code INTEGER,
        environment TEXT,
        start_time_ms INTEGER NOT NULL,
        duration_ms REAL NOT NULL,
        span_count INTEGER NOT NULL,
        error_count INTEGER NOT NULL DEFAULT 0,
        received_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, trace_id)
      )`,
      `CREATE INDEX IF NOT EXISTS traces_recent ON traces (project_id, start_time_ms DESC)`,
      `CREATE INDEX IF NOT EXISTS traces_route ON traces (project_id, http_route, start_time_ms DESC)`,
      `CREATE INDEX IF NOT EXISTS traces_trace ON traces (project_id, trace_id)`,
      `CREATE INDEX IF NOT EXISTS traces_received ON traces (project_id, received_at)`,
      `CREATE TABLE IF NOT EXISTS spans (
        project_id TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        span_id TEXT NOT NULL,
        parent_span_id TEXT,
        service_name TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        start_time_ms INTEGER NOT NULL,
        duration_ms REAL NOT NULL,
        self_time_ms REAL NOT NULL,
        status TEXT,
        status_message TEXT,
        attributes_json TEXT,
        PRIMARY KEY (project_id, trace_id, span_id)
      )`,
      `CREATE INDEX IF NOT EXISTS spans_trace ON spans (project_id, trace_id)`,
      `CREATE INDEX IF NOT EXISTS spans_recent ON spans (project_id, start_time_ms)`,
    ],
  },
  {
    id: '0002_span_service_version',
    statements: [`ALTER TABLE spans ADD COLUMN service_version TEXT`],
  },
];

/**
 * Apply pending migrations in order. Safe to call repeatedly and concurrently
 * enough for a personal instance: every statement is idempotent and each
 * migration is recorded in `pulse_trace_migrations` in the same write batch.
 */
export async function migrate(client: Client): Promise<string[]> {
  await client.execute(`CREATE TABLE IF NOT EXISTS pulse_trace_migrations (
    id TEXT PRIMARY KEY,
    applied_at INTEGER NOT NULL
  )`);
  const result = await client.execute('SELECT id FROM pulse_trace_migrations');
  const applied = new Set(result.rows.map((row) => String(row.id)));
  const ran: string[] = [];
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.id)) continue;
    const now = Date.now();
    await client.batch(
      [
        ...migration.statements.map((sql) => ({ sql, args: [] })),
        { sql: 'INSERT INTO pulse_trace_migrations (id, applied_at) VALUES (?, ?)', args: [migration.id, now] },
      ],
      'write',
    );
    ran.push(migration.id);
  }
  return ran;
}
