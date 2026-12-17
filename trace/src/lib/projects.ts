import type { Client } from '@libsql/client';
import { generateIngestKey, hashIngestKey, randomId, type GeneratedIngestKey } from './keys';
import type { ProjectRow } from './types';

export const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export interface SeedProjectInput {
  slug: string;
  name?: string;
  now?: number;
}

export interface SeedProjectResult {
  project: ProjectRow;
  key: GeneratedIngestKey;
  projectCreated: boolean;
}

function normalizeSlug(slug: string): string {
  const normalized = slug.trim().toLowerCase();
  if (!PROJECT_SLUG_RE.test(normalized)) {
    throw new Error(
      `Invalid project slug "${slug}". Use 1-40 lowercase letters, digits or hyphens, starting with a letter or digit.`,
    );
  }
  return normalized;
}

export async function getProjectBySlug(client: Client, slug: string): Promise<ProjectRow | null> {
  const result = await client.execute({ sql: 'SELECT * FROM projects WHERE slug = ? LIMIT 1', args: [slug] });
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    created_at: Number(row.created_at),
  };
}

export async function listProjects(client: Client): Promise<ProjectRow[]> {
  const result = await client.execute('SELECT * FROM projects ORDER BY name COLLATE NOCASE ASC, slug ASC');
  return result.rows.map((row) => ({
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    created_at: Number(row.created_at),
  }));
}

/**
 * Add a project (or reuse an existing slug) and mint a new ingest key.
 * Only the SHA-256 hash and a short display prefix are stored; the full key is
 * returned once to the caller and can never be recovered from the database.
 */
export async function seedProjectWithKey(client: Client, input: SeedProjectInput): Promise<SeedProjectResult> {
  const slug = normalizeSlug(input.slug);
  const now = input.now ?? Date.now();
  const existing = await getProjectBySlug(client, slug);
  let project: ProjectRow;
  let projectCreated = false;

  if (existing) {
    project = input.name && input.name !== existing.name ? { ...existing, name: input.name } : existing;
  } else {
    project = {
      id: randomId('prj'),
      slug,
      name: input.name?.trim() || slug,
      created_at: now,
    };
    projectCreated = true;
  }

  const key = generateIngestKey();
  const keyId = randomId('key');

  const statements: Array<{ sql: string; args: Array<string | number | null> }> = [];
  if (projectCreated) {
    statements.push({
      sql: 'INSERT INTO projects (id, slug, name, created_at) VALUES (?, ?, ?, ?)',
      args: [project.id, project.slug, project.name, project.created_at],
    });
  } else if (project.name !== existing?.name) {
    statements.push({ sql: 'UPDATE projects SET name = ? WHERE id = ?', args: [project.name, project.id] });
  }
  statements.push({
    sql: 'INSERT INTO project_keys (id, project_id, key_prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?)',
    args: [keyId, project.id, key.prefix, key.hash, now],
  });
  await client.batch(statements, 'write');

  return { project, key, projectCreated };
}

export interface RevokeKeysInput {
  /** Revoke active keys whose stored display prefix equals this value. */
  prefix?: string;
  /** Revoke the key with this SHA-256 hash. */
  hash?: string;
}

/** Revoke active ingest keys matching a prefix or exact hash. Returns the number revoked. */
export async function revokeKeys(client: Client, input: RevokeKeysInput, now: number = Date.now()): Promise<number> {
  if (input.hash) {
    const result = await client.execute({
      sql: 'UPDATE project_keys SET revoked_at = ? WHERE key_hash = ? AND revoked_at IS NULL',
      args: [now, input.hash],
    });
    return result.rowsAffected;
  }
  if (input.prefix) {
    const result = await client.execute({
      sql: 'UPDATE project_keys SET revoked_at = ? WHERE key_prefix = ? AND revoked_at IS NULL',
      args: [now, input.prefix],
    });
    return result.rowsAffected;
  }
  throw new Error('revokeKeys requires either a prefix or a hash.');
}

/** Revoke by full key (convenience for CLI / tests). */
export async function revokeKeyByValue(client: Client, key: string, now: number = Date.now()): Promise<number> {
  return revokeKeys(client, { hash: hashIngestKey(key) }, now);
}
