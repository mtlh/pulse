import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Minimal .env loader for CLI scripts (Next.js loads these files itself for the
 * app). Reads `.env.local` then `.env`, never overriding variables that are
 * already set in the process environment.
 */
export function loadLocalEnv(cwd: string = process.cwd()): string[] {
  const loaded: string[] = [];
  for (const file of ['.env.local', '.env']) {
    const filePath = path.join(cwd, file);
    if (!existsSync(filePath)) continue;
    loaded.push(file);
    const content = readFileSync(filePath, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
      if (!match) continue;
      const key = match[1];
      if (process.env[key] !== undefined) continue;
      let value = match[2].trim();
      if (
        (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
        (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
      ) {
        value = value.slice(1, -1);
      } else {
        const commentIndex = value.indexOf(' #');
        if (commentIndex >= 0) value = value.slice(0, commentIndex).trim();
      }
      process.env[key] = value;
    }
  }
  return loaded;
}
