import {
  DEFAULT_MAX_TRACES_PER_PROJECT,
  DEFAULT_RATE_LIMIT_PER_MINUTE,
  DEFAULT_RETENTION_DAYS,
} from './limits';

export interface AppConfig {
  dbUrl: string;
  dbAuthToken: string | undefined;
  readToken: string | undefined;
  adminToken: string | undefined;
  cronSecret: string | undefined;
  retentionDays: number;
  maxTracesPerProject: number;
  rateLimitPerMinute: number;
}

export const LOCAL_DB_URL = 'file:.data/pulse-trace.db';

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) return fallback;
  return n;
}

function optional(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    // TURSO_DATABASE_URL / TURSO_AUTH_TOKEN are the names the Turso Vercel integration sets.
    dbUrl: optional(env.PULSE_TRACE_DB_URL) ?? optional(env.TURSO_DATABASE_URL) ?? LOCAL_DB_URL,
    dbAuthToken: optional(env.PULSE_TRACE_DB_AUTH_TOKEN) ?? optional(env.TURSO_AUTH_TOKEN),
    readToken: optional(env.PULSE_TRACE_READ_TOKEN),
    adminToken: optional(env.PULSE_TRACE_ADMIN_TOKEN),
    cronSecret: optional(env.CRON_SECRET),
    retentionDays: parsePositiveInt(env.PULSE_TRACE_RETENTION_DAYS, DEFAULT_RETENTION_DAYS),
    maxTracesPerProject: parsePositiveInt(env.PULSE_TRACE_MAX_TRACES_PER_PROJECT, DEFAULT_MAX_TRACES_PER_PROJECT),
    rateLimitPerMinute: parsePositiveInt(env.PULSE_TRACE_RATE_LIMIT_PER_MINUTE, DEFAULT_RATE_LIMIT_PER_MINUTE),
  };
}
