import { createHash, randomBytes } from 'node:crypto';

export const INGEST_KEY_PREFIX = 'ptk_';

export interface GeneratedIngestKey {
  /** Full secret. Shown to the operator once and never stored. */
  key: string;
  /** Short non-secret prefix stored for display in the UI/CLI. */
  prefix: string;
  /** SHA-256 hex of the full key; this is what the database stores. */
  hash: string;
}

export function hashIngestKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

export function generateIngestKey(): GeneratedIngestKey {
  // 24 random bytes -> 32 base64url chars, 192 bits of entropy.
  const key = `${INGEST_KEY_PREFIX}${randomBytes(24).toString('base64url')}`;
  return {
    key,
    prefix: key.slice(0, 12),
    hash: hashIngestKey(key),
  };
}

export function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}
