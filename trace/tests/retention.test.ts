import { describe, expect, it } from 'vitest';
import type { Client } from '@libsql/client';
import { handleRetention, runRetention } from '@/lib/retention';
import { MS_PER_DAY } from '@/lib/time';
import {
  createTestDb,
  otlpPayload,
  postTraces,
  rawSpan,
  rowCounts,
  scalar,
  seedProject,
  spanHex,
  T0,
  traceHex,
} from './helpers';

async function ingestSimple(
  db: Client,
  key: string,
  options: { trace: number; startOffsetMs?: number; nowMs: number; childCount?: number; durationMs?: number },
): Promise<void> {
  const start = T0 + (options.startOffsetMs ?? 0);
  const duration = options.durationMs ?? 100;
  const spans = [
    rawSpan({ trace: traceHex(options.trace), id: spanHex(1), name: `root-${options.trace}`, startMs: start, durationMs: duration }),
  ];
  for (let i = 0; i < (options.childCount ?? 1); i += 1) {
    spans.push(
      rawSpan({
        trace: traceHex(options.trace),
        id: spanHex(i + 2),
        parent: spanHex(1),
        name: `child-${i}`,
        startMs: start + 1,
        durationMs: 10,
      }),
    );
  }
  const response = await postTraces(db, otlpPayload([{ service: 'svc', spans }]), { key, nowMs: options.nowMs });
  expect(response.status).toBe(200);
}

describe('runRetention', () => {
  it('deletes traces and spans received before the age cutoff and keeps recent ones', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db);
    const key = seeded.key.key;
    const now = T0 + 15 * MS_PER_DAY;
    const cutoff = now - 14 * MS_PER_DAY; // T0 + 1 day

    await ingestSimple(db, key, { trace: 1, nowMs: T0, childCount: 2 }); // expires (received T0)
    await ingestSimple(db, key, { trace: 2, nowMs: T0 + MS_PER_DAY / 2, childCount: 0 }); // expires
    await ingestSimple(db, key, { trace: 3, nowMs: cutoff, childCount: 2 }); // exactly at cutoff -> kept
    await ingestSimple(db, key, { trace: 4, nowMs: T0 + 2 * MS_PER_DAY, childCount: 1 }); // recent -> kept
    // Spans: 3 + 1 + 3 + 2 = 9.
    expect(await rowCounts(db, seeded.project.id)).toEqual({ traces: 4, spans: 9 });

    const result = await runRetention(db, { retentionDays: 14, maxTracesPerProject: 20_000, now });
    expect(result.cutoffMs).toBe(cutoff);
    expect(result.totalExpiredTraces).toBe(2);
    expect(result.totalExpiredSpans).toBe(4);
    expect(result.totalCappedTraces).toBe(0);
    expect(result.totalOrphanSpansRemoved).toBe(0);
    expect(result.projects).toHaveLength(1);
    expect(result.projects[0]).toMatchObject({ slug: 'olantis', expiredTraces: 2, expiredSpans: 4 });

    const remaining = (await db.execute('SELECT trace_id FROM traces ORDER BY trace_id')).rows.map((r) => String(r.trace_id));
    expect(remaining).toEqual([traceHex(3), traceHex(4)]);
    // Spans of expired traces are gone: trace 3 has 3 spans, trace 4 has 2 spans.
    expect(await rowCounts(db, seeded.project.id)).toEqual({ traces: 2, spans: 5 });
    const oldSpanCount = await scalar(db, 'SELECT COUNT(*) AS n FROM spans WHERE trace_id IN (?, ?)', [traceHex(1), traceHex(2)]);
    expect(oldSpanCount).toBe(0);
  });

  it('enforces the newest-per-project cap using trace start time and leaves other projects with their own cap', async () => {
    const db = await createTestDb();
    const alpha = await seedProject(db, 'alpha', 'Alpha');
    const beta = await seedProject(db, 'beta', 'Beta');
    const now = T0 + 1000;

    // Ingested out of start-time order: A(+300), B(+100), C(+500), D(+200), E(+400).
    for (const [trace, start] of [
      [1, 300],
      [2, 100],
      [3, 500],
      [4, 200],
      [5, 400],
    ] as const) {
      await ingestSimple(db, alpha.key.key, { trace, startOffsetMs: start, nowMs: now, childCount: 2 });
    }
    await ingestSimple(db, beta.key.key, { trace: 10, startOffsetMs: 10, nowMs: now, childCount: 0 });
    await ingestSimple(db, beta.key.key, { trace: 11, startOffsetMs: 20, nowMs: now, childCount: 0 });
    await ingestSimple(db, beta.key.key, { trace: 12, startOffsetMs: 30, nowMs: now, childCount: 0 });

    const result = await runRetention(db, { retentionDays: 14, maxTracesPerProject: 2, now });
    expect(result.totalCappedTraces).toBe(4);
    // alpha: 3 capped traces x 3 spans = 9; beta: 1 capped trace x 1 span = 1.
    expect(result.totalCappedSpans).toBe(10);
    const alphaResult = result.projects.find((p) => p.slug === 'alpha')!;
    const betaResult = result.projects.find((p) => p.slug === 'beta')!;
    expect(alphaResult).toMatchObject({ cappedTraces: 3, cappedSpans: 9, expiredTraces: 0 });
    expect(betaResult).toMatchObject({ cappedTraces: 1, cappedSpans: 1, expiredTraces: 0 });

    const alphaRemaining = (await db.execute({ sql: 'SELECT trace_id FROM traces WHERE project_id = ? ORDER BY trace_id', args: [alpha.project.id] })).rows.map((r) => String(r.trace_id));
    // Newest by start_time_ms: trace 3 (+500) and trace 5 (+400).
    expect(alphaRemaining).toEqual([traceHex(3), traceHex(5)]);
    expect(await rowCounts(db, alpha.project.id)).toEqual({ traces: 2, spans: 6 });

    const betaRemaining = (await db.execute({ sql: 'SELECT trace_id FROM traces WHERE project_id = ? ORDER BY trace_id', args: [beta.project.id] })).rows.map((r) => String(r.trace_id));
    expect(betaRemaining).toEqual([traceHex(11), traceHex(12)]);
    expect(await rowCounts(db, beta.project.id)).toEqual({ traces: 2, spans: 2 });
  });

  it('removes orphan spans left behind without traces', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db);
    await ingestSimple(db, seeded.key.key, { trace: 1, nowMs: T0, childCount: 1 });
    // Remove only the trace row, leaving its spans orphaned.
    await db.execute({ sql: 'DELETE FROM traces WHERE project_id = ? AND trace_id = ?', args: [seeded.project.id, traceHex(1)] });
    expect(await rowCounts(db, seeded.project.id)).toEqual({ traces: 0, spans: 2 });

    const result = await runRetention(db, { retentionDays: 14, maxTracesPerProject: 100, now: T0 + 1000 });
    expect(result.totalOrphanSpansRemoved).toBe(2);
    expect(result.projects[0].orphanSpansRemoved).toBe(2);
    expect(await rowCounts(db, seeded.project.id)).toEqual({ traces: 0, spans: 0 });
  });

  it('supports a zero cap and handles an empty database', async () => {
    const db = await createTestDb();
    const empty = await runRetention(db, { retentionDays: 14, maxTracesPerProject: 20_000, now: T0 });
    expect(empty.projects).toEqual([]);
    expect(empty.totalExpiredTraces).toBe(0);

    const seeded = await seedProject(db);
    await ingestSimple(db, seeded.key.key, { trace: 1, nowMs: T0, childCount: 1 });
    await ingestSimple(db, seeded.key.key, { trace: 2, nowMs: T0, childCount: 0 });
    const cleared = await runRetention(db, { retentionDays: 14, maxTracesPerProject: 0, now: T0 + 1000 });
    expect(cleared.totalCappedTraces).toBe(2);
    expect(cleared.totalCappedSpans).toBe(3);
    expect(await rowCounts(db, seeded.project.id)).toEqual({ traces: 0, spans: 0 });
  });
});

describe('retention admin handler', () => {
  const config = { adminToken: 'admin-secret-token', cronSecret: 'cron-secret-token', retentionDays: 14, maxTracesPerProject: 2 };

  function request(method: string, token?: string): Request {
    const headers = new Headers();
    if (token) headers.set('authorization', `Bearer ${token}`);
    return new Request('http://localhost:3000/api/admin/retention', { method, headers });
  }

  it('fails closed with 503 when no admin token or cron secret is configured', async () => {
    const db = await createTestDb();
    const response = await handleRetention(request('POST', 'anything'), {
      client: db,
      config: { ...config, adminToken: undefined, cronSecret: undefined },
    });
    expect(response.status).toBe(503);
    expect((await response.json()).error).toMatch(/not configured/);
  });

  it('rejects missing or wrong bearer tokens with 401', async () => {
    const db = await createTestDb();
    const missing = await handleRetention(request('GET'), { client: db, config });
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toContain('Bearer');
    const wrong = await handleRetention(request('POST', 'nope'), { client: db, config });
    expect(wrong.status).toBe(401);
  });

  it('accepts the admin token via GET (cron) and the cron secret via POST', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db);
    const now = T0 + 15 * MS_PER_DAY;
    await ingestSimple(db, seeded.key.key, { trace: 1, nowMs: T0, childCount: 1 });
    await ingestSimple(db, seeded.key.key, { trace: 2, nowMs: now, childCount: 0 });

    const viaCron = await handleRetention(request('GET', config.cronSecret), { client: db, config, now: () => now });
    expect(viaCron.status).toBe(200);
    const body = await viaCron.json();
    expect(body).toMatchObject({ retentionDays: 14, maxTracesPerProject: 2, totalExpiredTraces: 1, totalExpiredSpans: 2 });
    expect(body.projects[0].slug).toBe('olantis');
    expect(await rowCounts(db, seeded.project.id)).toEqual({ traces: 1, spans: 1 });

    for (const trace of [3, 4, 5]) {
      await ingestSimple(db, seeded.key.key, { trace, nowMs: now + trace, startOffsetMs: trace * 10, childCount: 0 });
    }
    const viaAdmin = await handleRetention(request('POST', config.adminToken), { client: db, config, now: () => now + 100 });
    expect(viaAdmin.status).toBe(200);
    const body2 = await viaAdmin.json();
    expect(body2.totalCappedTraces).toBe(2);
    expect(await rowCounts(db, seeded.project.id)).toEqual({ traces: 2, spans: 2 });
  });

  it('rejects unsupported methods with 405', async () => {
    const db = await createTestDb();
    const response = await handleRetention(request('DELETE', config.adminToken), { client: db, config });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, POST');
  });
});
