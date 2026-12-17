import type { Client } from '@libsql/client';
import { readConfig, type AppConfig } from './config';
import { extractBearerToken, jsonResponse, timingSafeStringEqual } from './http';
import { DEFAULT_MAX_TRACES_PER_PROJECT, DEFAULT_RETENTION_DAYS } from './limits';
import { listProjects } from './projects';
import { MS_PER_DAY } from './time';

export interface RetentionOptions {
  /** Traces received more than this many days ago are deleted. */
  retentionDays: number;
  /** Newest N traces per project are kept; older ones beyond the cap are deleted. */
  maxTracesPerProject: number;
  now?: number;
}

export interface ProjectRetentionResult {
  projectId: string;
  slug: string;
  expiredTraces: number;
  expiredSpans: number;
  cappedTraces: number;
  cappedSpans: number;
  orphanSpansRemoved: number;
}

export interface RetentionResult {
  ranAt: number;
  cutoffMs: number;
  retentionDays: number;
  maxTracesPerProject: number;
  projects: ProjectRetentionResult[];
  totalExpiredTraces: number;
  totalExpiredSpans: number;
  totalCappedTraces: number;
  totalCappedSpans: number;
  totalOrphanSpansRemoved: number;
}

const DELETE_CHUNK = 400;

/**
 * Enforce age-based retention and the per-project newest-trace cap.
 *
 * - Age cutoff uses `received_at` (server clock at ingest), so clock skew in an
 *   app's span timestamps can never make rows immortal.
 * - The cap keeps the newest `maxTracesPerProject` traces per project ordered
 *   by trace start time (then received_at, then trace_id as tie-breakers).
 * - Spans are deleted explicitly with their traces, and a final sweep removes
 *   any orphan spans left behind by earlier failures or manual deletes.
 */
export async function runRetention(client: Client, options: RetentionOptions): Promise<RetentionResult> {
  const now = options.now ?? Date.now();
  const retentionDays = options.retentionDays > 0 ? options.retentionDays : DEFAULT_RETENTION_DAYS;
  const maxTraces = options.maxTracesPerProject >= 0 ? options.maxTracesPerProject : DEFAULT_MAX_TRACES_PER_PROJECT;
  const cutoffMs = now - retentionDays * MS_PER_DAY;

  const projects = await listProjects(client);
  const results: ProjectRetentionResult[] = [];

  for (const project of projects) {
    const [expiredSpansRes, expiredTracesRes] = await client.batch(
      [
        {
          sql: `DELETE FROM spans WHERE project_id = ? AND trace_id IN (
                  SELECT trace_id FROM traces WHERE project_id = ? AND received_at < ?
                )`,
          args: [project.id, project.id, cutoffMs],
        },
        {
          sql: 'DELETE FROM traces WHERE project_id = ? AND received_at < ?',
          args: [project.id, cutoffMs],
        },
      ],
      'write',
    );

    let cappedTraces = 0;
    let cappedSpans = 0;
    const excess = await client.execute({
      sql: `SELECT trace_id FROM traces
            WHERE project_id = ?
            ORDER BY start_time_ms DESC, received_at DESC, trace_id DESC
            LIMIT -1 OFFSET ?`,
      args: [project.id, maxTraces],
    });
    const excessIds = excess.rows.map((row) => String(row.trace_id));
    for (let i = 0; i < excessIds.length; i += DELETE_CHUNK) {
      const chunk = excessIds.slice(i, i + DELETE_CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      const [spanRes, traceRes] = await client.batch(
        [
          {
            sql: `DELETE FROM spans WHERE project_id = ? AND trace_id IN (${placeholders})`,
            args: [project.id, ...chunk],
          },
          {
            sql: `DELETE FROM traces WHERE project_id = ? AND trace_id IN (${placeholders})`,
            args: [project.id, ...chunk],
          },
        ],
        'write',
      );
      cappedSpans += Number(spanRes.rowsAffected);
      cappedTraces += Number(traceRes.rowsAffected);
    }

    const orphanRes = await client.execute({
      sql: `DELETE FROM spans WHERE project_id = ? AND NOT EXISTS (
              SELECT 1 FROM traces t WHERE t.project_id = spans.project_id AND t.trace_id = spans.trace_id
            )`,
      args: [project.id],
    });

    results.push({
      projectId: project.id,
      slug: project.slug,
      expiredTraces: Number(expiredTracesRes.rowsAffected),
      expiredSpans: Number(expiredSpansRes.rowsAffected),
      cappedTraces,
      cappedSpans,
      orphanSpansRemoved: Number(orphanRes.rowsAffected),
    });
  }

  const sum = (pick: (r: ProjectRetentionResult) => number) => results.reduce((acc, r) => acc + pick(r), 0);
  return {
    ranAt: now,
    cutoffMs,
    retentionDays,
    maxTracesPerProject: maxTraces,
    projects: results,
    totalExpiredTraces: sum((r) => r.expiredTraces),
    totalExpiredSpans: sum((r) => r.expiredSpans),
    totalCappedTraces: sum((r) => r.cappedTraces),
    totalCappedSpans: sum((r) => r.cappedSpans),
    totalOrphanSpansRemoved: sum((r) => r.orphanSpansRemoved),
  };
}

export interface RetentionHandlerDeps {
  client: Client;
  config?: Pick<AppConfig, 'adminToken' | 'cronSecret' | 'retentionDays' | 'maxTracesPerProject'>;
  now?: () => number;
}

function isAuthorized(req: Request, deps: RetentionHandlerDeps): 'ok' | 'unauthorized' | 'unconfigured' {
  const config = deps.config ?? readConfig();
  const accepted = [config.adminToken, config.cronSecret].filter((t): t is string => typeof t === 'string' && t.length > 0);
  if (accepted.length === 0) return 'unconfigured';
  const token = extractBearerToken(req.headers.get('authorization'));
  if (!token) return 'unauthorized';
  for (const candidate of accepted) {
    if (timingSafeStringEqual(token, candidate)) return 'ok';
  }
  return 'unauthorized';
}

/**
 * Admin retention handler. Protected by `Authorization: Bearer <PULSE_TRACE_ADMIN_TOKEN>`
 * (or `CRON_SECRET`, which Vercel Cron sends automatically when configured).
 * Accepts GET (Vercel Cron) and POST (GitHub Action / manual curl).
 */
export async function handleRetention(req: Request, deps: RetentionHandlerDeps): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed. Use GET or POST.' }, 405, { allow: 'GET, POST' });
  }
  const auth = isAuthorized(req, deps);
  if (auth === 'unconfigured') {
    return jsonResponse(
      { error: 'Retention endpoint is not configured. Set PULSE_TRACE_ADMIN_TOKEN (and/or CRON_SECRET).' },
      503,
    );
  }
  if (auth !== 'ok') {
    return jsonResponse({ error: 'Unauthorized.' }, 401, { 'www-authenticate': 'Bearer realm="pulse-trace-admin"' });
  }

  const config = deps.config ?? readConfig();
  const now = deps.now ?? (() => Date.now());
  try {
    const result = await runRetention(deps.client, {
      retentionDays: config.retentionDays,
      maxTracesPerProject: config.maxTracesPerProject,
      now: now(),
    });
    return jsonResponse(result, 200);
  } catch (error) {
    console.error('[pulse-trace retention] failed', error);
    return jsonResponse({ error: 'Retention run failed.' }, 500);
  }
}
