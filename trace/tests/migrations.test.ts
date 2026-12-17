import { describe, expect, it } from 'vitest';
import { createClient } from '@libsql/client';
import { MIGRATIONS, migrate } from '@/lib/migrations';
import { hashIngestKey } from '@/lib/keys';
import { getProjectBySlug, listProjects, revokeKeyByValue, revokeKeys, seedProjectWithKey } from '@/lib/projects';

describe('migration runner', () => {
  it('applies all migrations once and is idempotent on re-run', async () => {
    const db = createClient({ url: ':memory:' });
    const first = await migrate(db);
    expect(first).toEqual(MIGRATIONS.map((m) => m.id));
    expect(first).toEqual(['0001_init', '0002_span_service_version']);

    const second = await migrate(db);
    expect(second).toEqual([]);

    const applied = (await db.execute('SELECT id FROM pulse_trace_migrations ORDER BY id')).rows.map((r) => String(r.id));
    expect(applied).toEqual(['0001_init', '0002_span_service_version']);
  });

  it('creates the expected tables, columns and indexes', async () => {
    const db = createClient({ url: ':memory:' });
    await migrate(db);

    const tables = (await db.execute("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")).rows.map((r) => String(r.name));
    expect(tables).toEqual(expect.arrayContaining(['projects', 'project_keys', 'traces', 'spans', 'pulse_trace_migrations']));

    const traceCols = (await db.execute('PRAGMA table_info(traces)')).rows.map((r) => String(r.name));
    expect(traceCols).toEqual(
      expect.arrayContaining([
        'project_id',
        'trace_id',
        'service_name',
        'root_name',
        'http_method',
        'http_route',
        'status_code',
        'environment',
        'start_time_ms',
        'duration_ms',
        'span_count',
        'error_count',
        'received_at',
      ]),
    );
    const spanCols = (await db.execute('PRAGMA table_info(spans)')).rows.map((r) => String(r.name));
    expect(spanCols).toEqual(
      expect.arrayContaining([
        'project_id',
        'trace_id',
        'span_id',
        'parent_span_id',
        'service_name',
        'service_version',
        'name',
        'kind',
        'start_time_ms',
        'duration_ms',
        'self_time_ms',
        'status',
        'status_message',
        'attributes_json',
      ]),
    );

    const traceIndexes = (await db.execute('PRAGMA index_list(traces)')).rows.map((r) => String(r.name));
    expect(traceIndexes).toEqual(expect.arrayContaining(['traces_recent', 'traces_route', 'traces_trace', 'traces_received']));
    const spanIndexes = (await db.execute('PRAGMA index_list(spans)')).rows.map((r) => String(r.name));
    expect(spanIndexes).toEqual(expect.arrayContaining(['spans_trace', 'spans_recent']));

    const keyIndexes = (await db.execute('PRAGMA index_list(project_keys)')).rows.map((r) => String(r.name));
    expect(keyIndexes).toContain('project_keys_project');
  });

  it('can upgrade a database that only has the first migration applied', async () => {
    const db = createClient({ url: ':memory:' });
    await db.execute('CREATE TABLE pulse_trace_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
    await db.batch(
      [
        ...MIGRATIONS[0].statements.map((sql) => ({ sql, args: [] })),
        { sql: 'INSERT INTO pulse_trace_migrations (id, applied_at) VALUES (?, ?)', args: ['0001_init', 1] },
      ],
      'write',
    );
    const before = (await db.execute('PRAGMA table_info(spans)')).rows.map((r) => String(r.name));
    expect(before).not.toContain('service_version');

    const ran = await migrate(db);
    expect(ran).toEqual(['0002_span_service_version']);
    const after = (await db.execute('PRAGMA table_info(spans)')).rows.map((r) => String(r.name));
    expect(after).toContain('service_version');
  });
});

describe('projects and ingest keys', () => {
  it('seeds a project, mints a hashed key, and reuses an existing slug', async () => {
    const db = createClient({ url: ':memory:' });
    await migrate(db);

    const first = await seedProjectWithKey(db, { slug: 'olantis', name: 'Olantis', now: 1000 });
    expect(first.projectCreated).toBe(true);
    expect(first.project).toMatchObject({ slug: 'olantis', name: 'Olantis', created_at: 1000 });
    expect(first.key.key).toMatch(/^ptk_[A-Za-z0-9_-]{32}$/);
    expect(first.key.prefix).toBe(first.key.key.slice(0, 12));
    expect(first.key.hash).toBe(hashIngestKey(first.key.key));
    expect(first.key.prefix).not.toContain(first.key.key.slice(12));

    const second = await seedProjectWithKey(db, { slug: 'Olantis', name: 'Olantis API', now: 2000 });
    expect(second.projectCreated).toBe(false);
    expect(second.project.id).toBe(first.project.id);
    expect(second.project.name).toBe('Olantis API');
    expect(second.project.created_at).toBe(1000);
    expect(second.key.key).not.toBe(first.key.key);
    expect(second.key.hash).not.toBe(first.key.hash);

    const keys = (await db.execute('SELECT * FROM project_keys ORDER BY created_at')).rows;
    expect(keys).toHaveLength(2);
    expect(keys.map((k) => String(k.key_prefix))).toEqual([first.key.prefix, second.key.prefix]);
    expect(keys.map((k) => String(k.key_hash))).toEqual([first.key.hash, second.key.hash]);
    // The plaintext key never appears in any stored column.
    for (const row of keys) {
      for (const value of Object.values(row)) {
        expect(String(value)).not.toContain(first.key.key.slice(12));
        expect(String(value)).not.toContain(second.key.key.slice(12));
      }
    }
  });

  it('rejects invalid project slugs', async () => {
    const db = createClient({ url: ':memory:' });
    await migrate(db);
    for (const slug of ['', 'UPPER CASE', '-leading', 'has_underscore', 'a'.repeat(41), 'sl/ash']) {
      await expect(seedProjectWithKey(db, { slug })).rejects.toThrow(/Invalid project slug/);
    }
  });

  it('lists projects sorted by name and looks them up by slug', async () => {
    const db = createClient({ url: ':memory:' });
    await migrate(db);
    await seedProjectWithKey(db, { slug: 'zeta', name: 'Zeta' });
    await seedProjectWithKey(db, { slug: 'alpha', name: 'alpha app' });
    const projects = await listProjects(db);
    expect(projects.map((p) => p.slug)).toEqual(['alpha', 'zeta']);
    expect((await getProjectBySlug(db, 'alpha'))?.name).toBe('alpha app');
    expect(await getProjectBySlug(db, 'missing')).toBeNull();
  });

  it('revokes active keys by hash, value or prefix without touching other keys', async () => {
    const db = createClient({ url: ':memory:' });
    await migrate(db);
    const a = await seedProjectWithKey(db, { slug: 'a', name: 'A', now: 1 });
    const b = await seedProjectWithKey(db, { slug: 'b', name: 'B', now: 2 });

    expect(await revokeKeyByValue(db, a.key.key, 500)).toBe(1);
    expect(await revokeKeyByValue(db, a.key.key, 600)).toBe(0); // already revoked
    expect(await revokeKeys(db, { prefix: b.key.prefix }, 700)).toBe(1);
    expect(await revokeKeys(db, { prefix: 'ptk_unknown' }, 800)).toBe(0);
    await expect(revokeKeys(db, {})).rejects.toThrow(/requires either a prefix or a hash/);

    const rows = (await db.execute('SELECT key_prefix, revoked_at, last_used_at FROM project_keys ORDER BY created_at')).rows;
    expect(rows.map((r) => [String(r.key_prefix), Number(r.revoked_at)])).toEqual([
      [a.key.prefix, 500],
      [b.key.prefix, 700],
    ]);
    expect(rows.every((r) => r.last_used_at === null)).toBe(true);
  });
});
