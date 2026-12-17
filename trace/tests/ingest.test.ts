import { afterEach, describe, expect, it } from 'vitest';
import { FixedWindowRateLimiter } from '@/lib/rate-limit';
import { hashIngestKey } from '@/lib/keys';
import { revokeKeyByValue } from '@/lib/projects';
import { rankTraceHotspots, buildWaterfall } from '@/lib/aggregate';
import { getTraceDetail } from '@/lib/queries';
import {
  attrs,
  createTestDb,
  int,
  loadFixture,
  otlpPayload,
  postTraces,
  rawSpan,
  rowCounts,
  scalar,
  seedProject,
  spanHex,
  str,
  T0,
  traceHex,
} from './helpers';

const logs: Array<{ level: string; message: string; details?: Record<string, unknown> }> = [];

afterEach(() => {
  logs.length = 0;
});

function collectLog(level: 'info' | 'warn' | 'error', message: string, details?: Record<string, unknown>) {
  logs.push({ level, message, details });
}

async function simplePayload(traceNumber = 1, name = 'root', durationMs = 25): Promise<Record<string, unknown>> {
  return otlpPayload([
    {
      service: 'olantis',
      env: 'production',
      spans: [
        rawSpan({
          trace: traceHex(traceNumber),
          id: spanHex(1),
          name,
          kind: 2,
          startMs: traceNumber * 1000,
          durationMs,
          attributes: attrs({ 'http.request.method': str('GET'), 'http.route': str('/api/items'), 'http.response.status_code': int(200) }),
        }),
        rawSpan({ trace: traceHex(traceNumber), id: spanHex(2), parent: spanHex(1), name: 'db.query', kind: 3, startMs: traceNumber * 1000 + 5, durationMs: 10 }),
      ],
    },
  ]);
}

describe('POST /v1/traces authentication', () => {
  it('rejects missing, unknown and revoked keys with 401 and stores nothing', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db);

    const missing = await postTraces(db, {}, { key: null, contentType: null });
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toContain('Bearer');
    expect((await missing.json()).error).toMatch(/Missing ingest key/);

    const malformedAuth = await postTraces(db, {}, { key: null, headers: { authorization: 'Basic abc' } });
    expect(malformedAuth.status).toBe(401);

    const unknown = await postTraces(db, {}, { key: 'ptk_not-a-real-key' });
    expect(unknown.status).toBe(401);
    expect((await unknown.json()).error).toBe('Invalid ingest key.');

    const revoked = await revokeKeyByValue(db, seeded.key.key, T0 + 5);
    expect(revoked).toBe(1);
    const afterRevoke = await postTraces(db, await simplePayload(), { key: seeded.key.key });
    expect(afterRevoke.status).toBe(401);
    expect((await afterRevoke.json()).error).toBe('Ingest key has been revoked.');
    expect(await rowCounts(db, seeded.project.id)).toEqual({ traces: 0, spans: 0 });
  });

  it('stores only the SHA-256 hash and a short display prefix for keys', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db);
    const row = (await db.execute('SELECT * FROM project_keys')).rows[0];
    expect(row.key_hash).toBe(hashIngestKey(seeded.key.key));
    expect(row.key_hash).not.toContain(seeded.key.key);
    expect(String(row.key_prefix)).toBe(seeded.key.key.slice(0, 12));
    expect(seeded.key.key.length).toBeGreaterThan(30);
  });

  it('resolves the project from the key only, never from payload attributes', async () => {
    const db = await createTestDb();
    const alpha = await seedProject(db, 'alpha', 'Alpha');
    const beta = await seedProject(db, 'beta', 'Beta');
    const payload = otlpPayload([
      {
        service: 'spoofed',
        spans: [
          rawSpan({
            trace: traceHex(1),
            id: spanHex(1),
            startMs: 0,
            durationMs: 10,
            attributes: attrs({
              'project.id': str(beta.project.id),
              'pulse.project': str('beta'),
              'project.slug': str('beta'),
            }),
          }),
        ],
      },
    ]);
    const response = await postTraces(db, payload, { key: alpha.key.key });
    expect(response.status).toBe(200);
    expect(await rowCounts(db, alpha.project.id)).toEqual({ traces: 1, spans: 1 });
    expect(await rowCounts(db, beta.project.id)).toEqual({ traces: 0, spans: 0 });
  });
});

describe('POST /v1/traces request validation', () => {
  it('returns 415 for protobuf, gRPC, missing and non-JSON content types with a JSON-only hint', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db);
    for (const contentType of ['application/x-protobuf', 'application/protobuf', 'application/grpc', 'application/grpc+proto', 'text/plain']) {
      const response = await postTraces(db, {}, { key: seeded.key.key, contentType });
      expect(response.status).toBe(415);
      const body = await response.json();
      expect(body.error).toContain('OTLP/HTTP JSON only');
    }
    const proto = await postTraces(db, {}, { key: seeded.key.key, contentType: 'application/x-protobuf' });
    expect((await proto.json()).error).toContain('OTEL_EXPORTER_OTLP_PROTOCOL=http/json');

    // A BufferSource body does not get an automatic content-type from fetch/undici.
    const noType = await postTraces(db, null, { key: seeded.key.key, contentType: null, body: new Uint8Array() });
    expect(noType.status).toBe(415);
    expect((await noType.json()).error).toContain('gRPC and protobuf exporters are not supported');

    const ok = await postTraces(db, await simplePayload(), { key: seeded.key.key, contentType: 'application/json; charset=utf-8' });
    expect(ok.status).toBe(200);
    expect(await rowCounts(db, seeded.project.id)).toEqual({ traces: 1, spans: 2 });
  });

  it('returns 400 for malformed JSON, invalid UTF-8, empty body and non-OTLP JSON', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db);
    const key = seeded.key.key;

    const malformed = await postTraces(db, null, { key, body: '{"resourceSpans": [' });
    expect(malformed.status).toBe(400);
    expect((await malformed.json()).error).toMatch(/Malformed JSON body/);

    const empty = await postTraces(db, null, { key, body: '' });
    expect(empty.status).toBe(400);

    const notOtlp = await postTraces(db, { resourceSpans: 'nope' }, { key });
    expect(notOtlp.status).toBe(400);
    expect((await notOtlp.json()).error).toContain('Invalid OTLP payload');

    const arrayBody = await postTraces(db, null, { key, body: '[]' });
    expect(arrayBody.status).toBe(400);

    const invalidUtf8 = await postTraces(db, null, { key, body: new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]) });
    expect(invalidUtf8.status).toBe(400);
    expect((await invalidUtf8.json()).error).toContain('not valid UTF-8');

    expect(await rowCounts(db, seeded.project.id)).toEqual({ traces: 0, spans: 0 });
  });

  it('returns 413 when the body exceeds the cap (streamed body and Content-Length pre-check)', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db);
    const key = seeded.key.key;

    // Default cap: 1 MiB + 1 byte.
    const oneMiB = 1024 * 1024;
    const oversized = `{"resourceSpans":[]}${' '.repeat(oneMiB)}`;
    expect(Buffer.byteLength(oversized)).toBeGreaterThan(oneMiB);
    const response = await postTraces(db, null, { key, body: oversized });
    expect(response.status).toBe(413);
    expect((await response.json()).error).toContain('1048576-byte limit');

    // Explicit Content-Length larger than the cap is rejected before reading.
    const precheck = await postTraces(db, null, {
      key,
      body: '{}',
      headers: { 'content-length': String(oneMiB + 10) },
    });
    expect(precheck.status).toBe(413);

    // Custom cap via deps.
    const custom = await postTraces(db, await simplePayload(), {
      key,
      deps: { maxBodyBytes: 64 },
      body: JSON.stringify(await simplePayload()),
    });
    expect(custom.status).toBe(413);
    expect((await custom.json()).error).toContain('64-byte limit');
    expect(await rowCounts(db, seeded.project.id)).toEqual({ traces: 0, spans: 0 });
  });

  it('returns 429 with Retry-After once the per-key rate limit is exhausted', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db);
    const other = await seedProject(db, 'other', 'Other');
    const limiter = new FixedWindowRateLimiter(2, 60_000);
    const now = Math.floor(T0 / 60_000) * 60_000; // aligned to a fixed-window boundary -> Retry-After is 60s
    const deps = { rateLimiter: limiter, now: () => now };

    const first = await postTraces(db, await simplePayload(1), { key: seeded.key.key, deps });
    const second = await postTraces(db, await simplePayload(2), { key: seeded.key.key, deps });
    const third = await postTraces(db, await simplePayload(3), { key: seeded.key.key, deps });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(429);
    expect(third.headers.get('retry-after')).toBe('60');
    expect((await third.json()).error).toMatch(/Rate limit exceeded \(2 requests\/minute\)/);
    expect(await rowCounts(db, seeded.project.id)).toEqual({ traces: 2, spans: 4 });

    // A different key is unaffected.
    const otherKey = await postTraces(db, await simplePayload(4), { key: other.key.key, deps });
    expect(otherKey.status).toBe(200);
    // Next window allows requests again.
    const later = await postTraces(db, await simplePayload(5), { key: seeded.key.key, deps: { rateLimiter: limiter, now: () => now + 60_000 } });
    expect(later.status).toBe(200);
  });

  it('returns 500 when the storage batch fails so exporters can retry', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db);
    const failingClient = {
      execute: db.execute.bind(db),
      batch: async () => {
        throw new Error('simulated write failure');
      },
    } as unknown as typeof db;
    const response = await postTraces(failingClient, await simplePayload(), { key: seeded.key.key, deps: { log: collectLog } });
    expect(response.status).toBe(500);
    expect((await response.json()).error).toContain('Failed to store traces');
    expect(logs.some((l) => l.level === 'error' && l.message === 'failed to store traces')).toBe(true);
  });
});

describe('POST /v1/traces storage and idempotency', () => {
  it('stores spans and updates key last_used_at; empty exports are accepted', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db);
    const response = await postTraces(db, await simplePayload(1), { key: seeded.key.key, nowMs: T0 + 1234 });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});

    const keyRow = (await db.execute({ sql: 'SELECT last_used_at FROM project_keys WHERE key_hash = ?', args: [seeded.key.hash] })).rows[0];
    expect(Number(keyRow.last_used_at)).toBe(T0 + 1234);

    const trace = (await db.execute('SELECT * FROM traces')).rows[0];
    expect(trace.trace_id).toBe(traceHex(1));
    expect(Number(trace.received_at)).toBe(T0 + 1234);
    expect(trace.http_route).toBe('/api/items');
    expect(Number(trace.duration_ms)).toBe(25);
    const spans = (await db.execute('SELECT * FROM spans ORDER BY span_id')).rows;
    expect(spans).toHaveLength(2);
    expect(Number(spans[0].self_time_ms)).toBe(15);
    expect(Number(spans[1].self_time_ms)).toBe(10);

    const empty = await postTraces(db, { resourceSpans: [] }, { key: seeded.key.key });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({});
  });

  it('is idempotent by (project_id, trace_id): retries do not duplicate spans', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db);
    const payload = await simplePayload(1);
    await postTraces(db, payload, { key: seeded.key.key, nowMs: T0 + 10 });
    await postTraces(db, payload, { key: seeded.key.key, nowMs: T0 + 20 });
    await postTraces(db, payload, { key: seeded.key.key, nowMs: T0 + 30 });
    expect(await rowCounts(db, seeded.project.id)).toEqual({ traces: 1, spans: 2 });
    const trace = (await db.execute('SELECT received_at FROM traces')).rows[0];
    expect(Number(trace.received_at)).toBe(T0 + 30);
  });

  it('replaces a trace when a later export contains the same trace id with different spans', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db);
    const first = otlpPayload([
      {
        service: 'olantis',
        spans: [
          rawSpan({ trace: traceHex(1), id: spanHex(1), name: 'old-root', startMs: 0, durationMs: 50 }),
          rawSpan({ trace: traceHex(1), id: spanHex(2), parent: spanHex(1), name: 'old-child', startMs: 5, durationMs: 10 }),
          rawSpan({ trace: traceHex(1), id: spanHex(3), parent: spanHex(1), name: 'old-child-2', startMs: 20, durationMs: 10 }),
        ],
      },
    ]);
    await postTraces(db, first, { key: seeded.key.key, nowMs: T0 + 1 });

    const second = otlpPayload([
      {
        service: 'olantis',
        spans: [rawSpan({ trace: traceHex(1), id: spanHex(10), name: 'new-root', startMs: 0, durationMs: 80 })],
      },
    ]);
    const response = await postTraces(db, second, { key: seeded.key.key, nowMs: T0 + 2 });
    expect(response.status).toBe(200);

    expect(await rowCounts(db, seeded.project.id)).toEqual({ traces: 1, spans: 1 });
    const trace = (await db.execute('SELECT root_name, span_count, duration_ms FROM traces')).rows[0];
    expect(trace.root_name).toBe('new-root');
    expect(Number(trace.span_count)).toBe(1);
    expect(Number(trace.duration_ms)).toBe(80);
    const spanIds = (await db.execute('SELECT span_id FROM spans')).rows.map((r) => String(r.span_id));
    expect(spanIds).toEqual([spanHex(10)]);
  });

  it('keeps traces separate across projects, even for the same trace id', async () => {
    const db = await createTestDb();
    const alpha = await seedProject(db, 'alpha', 'Alpha');
    const beta = await seedProject(db, 'beta', 'Beta');
    await postTraces(db, await simplePayload(1), { key: alpha.key.key });
    await postTraces(db, await simplePayload(1), { key: beta.key.key });
    await postTraces(db, await simplePayload(2), { key: beta.key.key });
    expect(await rowCounts(db, alpha.project.id)).toEqual({ traces: 1, spans: 2 });
    expect(await rowCounts(db, beta.project.id)).toEqual({ traces: 2, spans: 4 });
  });

  it('reports rejected spans through OTLP partialSuccess and stores the accepted ones', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db);
    const payload = otlpPayload([
      {
        service: 'svc',
        spans: [
          rawSpan({ trace: traceHex(1), id: spanHex(1), name: 'ok-1', durationMs: 10 }),
          rawSpan({ trace: traceHex(1), id: spanHex(2), name: 'ok-2', durationMs: 10 }),
          rawSpan({ trace: 'not-hex', id: spanHex(4), name: 'bad' }),
          rawSpan({ trace: traceHex(1), id: spanHex(3), name: 'ok-3', durationMs: 10 }),
          rawSpan({ trace: traceHex(1), id: spanHex(5), name: 'over-cap' }),
        ],
      },
    ]);
    const response = await postTraces(db, payload, { key: seeded.key.key, deps: { maxSpansPerRequest: 3, log: collectLog } });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.partialSuccess.rejectedSpans).toBe(2);
    expect(body.partialSuccess.errorMessage).toBe('Rejected 2 spans: 1 over the 3-span request cap, 1 malformed.');
    expect(await rowCounts(db, seeded.project.id)).toEqual({ traces: 1, spans: 3 });
  });

  it('persists redacted and capped attributes and logs normalisation notes', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db);
    const longValue = 'L'.repeat(900);
    const spanAttrs = [
      { key: 'http.request.header.authorization', value: str('Bearer topsecret') },
      { key: 'http.request.header.cookie', value: str('sid=topsecret') },
      { key: 'db.statement', value: str("DELETE FROM sessions WHERE token = 'topsecret'") },
      { key: 'url.full', value: str('https://api.example/items?api_key=topsecret') },
      { key: 'note', value: str(longValue) },
    ];
    for (let i = 0; i < 40; i += 1) spanAttrs.push({ key: `k${i}`, value: str(`v${i}`) });
    const payload = otlpPayload([{ service: 'svc', spans: [rawSpan({ trace: traceHex(1), id: spanHex(1), attributes: spanAttrs })] }]);
    const response = await postTraces(db, payload, { key: seeded.key.key, deps: { log: collectLog } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});

    const stored = (await db.execute('SELECT attributes_json FROM spans')).rows[0];
    const json = String(stored.attributes_json);
    expect(json).not.toContain('topsecret');
    const parsed = JSON.parse(json) as Record<string, unknown>;
    expect(Object.keys(parsed)).toHaveLength(32);
    expect(parsed.authorization).toBeUndefined();
    expect(parsed.note).toBe('L'.repeat(512));
    expect(parsed['url.full']).toBe('https://api.example/items?[redacted]');

    const warn = logs.find((l) => l.level === 'warn' && l.details?.project === 'olantis');
    expect(warn).toBeDefined();
    expect((warn?.details?.notes as string[]).join(' ')).toContain('dropped 3 sensitive attribute(s)');
    expect((warn?.details?.notes as string[]).join(' ')).toContain('truncated 1 attribute value(s)');
  });

  it('returns JSON responses with an application/json content type', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db);
    const ok = await postTraces(db, await simplePayload(), { key: seeded.key.key });
    expect(ok.headers.get('content-type')).toContain('application/json');
  });
});

describe('fixture end-to-end ingest', () => {
  it('ingests fixtures/sample-otlp.json into 3 traces / 22 spans and exposes hotspot data', async () => {
    const db = await createTestDb();
    const seeded = await seedProject(db, 'olantis', 'Olantis');
    const response = await postTraces(db, loadFixture(), { key: seeded.key.key, nowMs: T0 + 5000 });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    expect(await rowCounts(db, seeded.project.id)).toEqual({ traces: 3, spans: 22 });

    // Trace 1: GET /api/items, 9 spans, ~218.4ms.
    const t1 = await getTraceDetail(db, seeded.project.id, '4bf92f3577b34da6a3ce929d0e0e4736');
    expect(t1).not.toBeNull();
    expect(t1?.trace.http_route).toBe('/api/items');
    expect(t1?.trace.http_method).toBe('GET');
    expect(t1?.trace.status_code).toBe(200);
    expect(t1?.trace.error_count).toBe(0);
    expect(t1?.spans).toHaveLength(9);
    expect(t1?.trace.duration_ms).toBe(218.4);
    const waterfall = buildWaterfall(t1!.spans);
    const hotspots = rankTraceHotspots(t1!.spans, waterfall.traceDurationMs, 'self');
    expect(hotspots[0]).toMatchObject({ name: 'db.query items', service_name: 'olantis', count: 1, totalSelfMs: 118.6 });
    // The two db.query spans have different names, so they stay separate rows.
    expect(hotspots.filter((h) => h.name.startsWith('db.query'))).toHaveLength(2);
    const rootRow = hotspots.find((h) => h.name === 'GET /api/items');
    expect(rootRow?.totalSelfMs).toBe(23);
    expect(rootRow?.pctSelf).toBeCloseTo(10.53, 1);
    expect(waterfall.nodes).toHaveLength(9);
    // Depth: root 0, children 1, dns/net.connect under upstream.fetch are 2.
    expect(waterfall.nodes.find((n) => n.span.name === 'dns.lookup')?.depth).toBe(2);
    expect(waterfall.nodes.find((n) => n.span.name === 'upstream.fetch pricing')?.depth).toBe(1);

    // No sensitive attributes or URL query secrets survive into storage.
    const allAttrs = (await db.execute('SELECT attributes_json FROM spans')).rows.map((r) => String(r.attributes_json)).join('\n');
    for (const secret of ['sk_live_do_not_store_me', 'session=abc123secret', 'supersecret', 'buyer@example.com', 'api_key=abc123', 'should_not_leak', 'sess_should_be_dropped']) {
      expect(allAttrs).not.toContain(secret);
    }
    expect(allAttrs).toContain('https://olantis.example/api/items?[redacted]');
    expect(allAttrs).toContain('https://pricing.internal/v2/quote?[redacted]');

    // Trace 1 sensitive keys are gone.
    const t1Attrs = (await db.execute({ sql: 'SELECT attributes_json FROM spans WHERE trace_id = ?', args: ['4bf92f3577b34da6a3ce929d0e0e4736'] })).rows.map((r) => String(r.attributes_json));
    const flat = t1Attrs.map((j) => JSON.parse(j) as Record<string, unknown>);
    expect(flat.some((a) => 'http.request.header.authorization' in a || 'http.request.header.cookie' in a || 'http.request.body' in a || 'db.query.text' in a || 'db.statement' in a || 'session.id' in a)).toBe(false);
    expect(flat.some((a) => a['user.id'] === 'usr_8241')).toBe(true);

    // Trace 2: failing POST /api/orders with spans from two resourceSpans (olantis + orders-worker).
    const t2 = await getTraceDetail(db, seeded.project.id, '5c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f');
    expect(t2?.trace.http_route).toBe('/api/orders');
    expect(t2?.trace.http_method).toBe('POST');
    expect(t2?.trace.status_code).toBe(500);
    expect(t2?.trace.error_count).toBe(2);
    expect(t2?.trace.duration_ms).toBe(142);
    expect(new Set(t2?.spans.map((s) => s.service_name))).toEqual(new Set(['olantis', 'orders-worker']));
    // Async worker child makes the direct children sum exceed the root duration -> clamped to 0.
    const t2Root = t2?.spans.find((s) => s.span_id === 'b200000000000001');
    expect(t2Root?.self_time_ms).toBe(0);
    const t2Hotspots = rankTraceHotspots(t2!.spans, 142, 'self');
    expect(t2Hotspots[0]).toMatchObject({ name: 'upstream.charge', totalSelfMs: 66.3 });
    expect(t2Hotspots.some((h) => h.name === 'orders.process' && h.totalSelfMs === 22.1)).toBe(true);

    // Trace 3: portfolio-v2 / preview.
    const t3 = await getTraceDetail(db, seeded.project.id, '6d2e3f4a5b6c7d8e9f0a1b2c3d4e5f60');
    expect(t3?.trace.service_name).toBe('portfolio-v2');
    expect(t3?.trace.environment).toBe('preview');
    expect(t3?.trace.http_route).toBe('/api/projects');
    expect(t3?.trace.duration_ms).toBe(48.5);

    const workerCount = await scalar(db, "SELECT COUNT(*) AS n FROM spans WHERE service_name = 'orders-worker'", []);
    expect(workerCount).toBe(3);
    const versions = (await db.execute('SELECT DISTINCT service_name, service_version FROM spans ORDER BY service_name')).rows;
    expect(versions.map((r) => [String(r.service_name), String(r.service_version)])).toEqual([
      ['olantis', '1.4.2'],
      ['orders-worker', '1.4.2'],
      ['portfolio-v2', '2.3.0'],
    ]);
  });
});
