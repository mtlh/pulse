import { describe, expect, it } from 'vitest';
import { INGEST_LIMITS } from '@/lib/limits';
import {
  OtlpPayloadError,
  normalizeKind,
  normalizeStatus,
  parseOtlpRequest,
} from '@/lib/otlp';
import { attrs, bool, dbl, int, otlpPayload, rawSpan, spanHex, str, T0, traceHex } from './helpers';

describe('OTLP JSON timestamp parsing', () => {
  it('parses 64-bit nanosecond strings beyond Number.MAX_SAFE_INTEGER exactly', () => {
    // 1734444000123456789 > 2^53, so Number() would lose the low digits.
    const start = '1734444000123456789';
    const end = '1734444000268456789'; // +145 ms
    const result = parseOtlpRequest(
      otlpPayload([{ service: 'svc', spans: [rawSpan({ id: spanHex(1), name: 'root', startNano: start, endNano: end })] }]),
    );
    expect(result.rejectedSpans).toBe(0);
    const [trace] = result.traces;
    expect(trace.start_time_ms).toBe(1734444000123);
    expect(trace.duration_ms).toBe(145);
    expect(trace.spans[0].start_time_ms).toBe(1734444000123);
    expect(trace.spans[0].duration_ms).toBe(145);
  });

  it('keeps microsecond precision for sub-millisecond spans', () => {
    const result = parseOtlpRequest(
      otlpPayload([
        {
          service: 'svc',
          spans: [
            rawSpan({ trace: traceHex(1), id: spanHex(1), startNano: '1700000000000000000', endNano: '1700000000000500000' }),
          ],
        },
      ]),
    );
    expect(result.traces[0].spans[0].duration_ms).toBe(0.5);
  });

  it('accepts numeric timestamps and clamps negative durations to zero', () => {
    const result = parseOtlpRequest(
      otlpPayload([
        {
          service: 'svc',
          spans: [rawSpan({ startNano: 1_700_000_000_000_000_000, endNano: 1_700_000_000_000_000_000 - 5 })],
        },
      ]),
    );
    expect(result.traces).toHaveLength(1);
    expect(result.traces[0].spans[0].duration_ms).toBe(0);
    expect(result.traces[0].duration_ms).toBe(0);
  });

  it('rejects spans with missing or malformed timestamps', () => {
    const missing = rawSpan();
    delete missing.startTimeUnixNano;
    const bogus = rawSpan({ id: spanHex(2), startNano: 'soon', endNano: 'later' });
    const negative = rawSpan({ id: spanHex(3), startNano: '-5', endNano: '10' });
    const result = parseOtlpRequest(otlpPayload([{ service: 'svc', spans: [rawSpan({ id: spanHex(1) }), missing, bogus, negative] }]));
    expect(result.acceptedSpans).toBe(1);
    expect(result.rejectedSpans).toBe(3);
    expect(result.errorMessage).toContain('3 malformed');
  });
});

describe('OTLP grouping, roots and trace metadata', () => {
  it('groups by traceId across multiple resourceSpans and scopes', () => {
    const payload = {
      resourceSpans: [
        {
          resource: { attributes: attrs({ 'service.name': str('olantis'), 'deployment.environment': str('production'), 'service.version': str('1.4.2') }) },
          scopeSpans: [
            { scope: { name: 'http' }, spans: [rawSpan({ trace: traceHex(1), id: spanHex(1), name: 'GET /api/items', kind: 2, startMs: 10, durationMs: 100 })] },
            { scope: { name: 'worker' }, spans: [rawSpan({ trace: traceHex(2), id: spanHex(10), name: 'job', startMs: 50, durationMs: 20 })] },
          ],
        },
        {
          resource: { attributes: attrs({ 'service.name': str('orders-worker'), 'deployment.environment': str('staging') }) },
          scopeSpans: [
            {
              scope: { name: 'worker' },
              spans: [
                rawSpan({ trace: traceHex(1), id: spanHex(2), parent: spanHex(1), name: 'orders.process', kind: 5, startMs: 30, durationMs: 40 }),
                rawSpan({ trace: traceHex(2), id: spanHex(11), parent: spanHex(10), name: 'db.update', kind: 3, startMs: 55, durationMs: 10 }),
              ],
            },
          ],
        },
      ],
    };
    const result = parseOtlpRequest(payload);
    expect(result.rejectedSpans).toBe(0);
    expect(result.traces).toHaveLength(2);
    // Sorted by start time ascending.
    expect(result.traces.map((t) => t.trace_id)).toEqual([traceHex(1), traceHex(2)]);
    const [first, second] = result.traces;
    expect(first.service_name).toBe('olantis');
    expect(first.root_name).toBe('GET /api/items');
    expect(first.environment).toBe('production');
    expect(first.start_time_ms).toBe(T0 + 10);
    expect(first.duration_ms).toBe(100);
    expect(first.span_count).toBe(2);
    expect(first.spans.map((s) => s.service_name).sort()).toEqual(['olantis', 'orders-worker']);
    expect(first.spans.find((s) => s.span_id === spanHex(2))?.service_version).toBeNull();
    expect(first.spans.find((s) => s.span_id === spanHex(1))?.service_version).toBe('1.4.2');
    expect(second.service_name).toBe('olantis');
    expect(second.environment).toBe('production');
    expect(second.span_count).toBe(2);
    expect(second.start_time_ms).toBe(T0 + 50);
    expect(second.duration_ms).toBe(20);
    expect(second.spans.find((s) => s.span_id === spanHex(11))?.environment).toBe('staging');
  });

  it('extracts http metadata from the root span and counts errors', () => {
    const result = parseOtlpRequest(
      otlpPayload([
        {
          service: 'olantis',
          env: 'production',
          spans: [
            rawSpan({
              trace: traceHex(1),
              id: spanHex(1),
              name: 'POST /api/orders',
              kind: 2,
              startMs: 0,
              durationMs: 100,
              attributes: attrs({
                'http.request.method': str('post'),
                'http.route': str('/api/orders'),
                'http.response.status_code': int(500),
              }),
              status: { code: 2, message: 'boom' },
            }),
            rawSpan({
              trace: traceHex(1),
              id: spanHex(2),
              parent: spanHex(1),
              name: 'db.insert',
              kind: 3,
              startMs: 10,
              durationMs: 30,
              status: { code: 1 },
            }),
          ],
        },
      ]),
    );
    const trace = result.traces[0];
    expect(trace.http_method).toBe('POST');
    expect(trace.http_route).toBe('/api/orders');
    expect(trace.status_code).toBe(500);
    expect(trace.error_count).toBe(1);
    expect(trace.spans.find((s) => s.span_id === spanHex(1))?.status_message).toBe('boom');
    expect(trace.spans.find((s) => s.span_id === spanHex(2))?.status).toBe('ok');
  });

  it('falls back to the earliest http server span when the root was dropped', () => {
    const result = parseOtlpRequest(
      otlpPayload([
        {
          service: 'svc',
          spans: [
            // Orphan client span (its parent is not in the export), starts earliest.
            rawSpan({ trace: traceHex(1), id: spanHex(1), parent: spanHex(999), name: 'db.query', kind: 3, startMs: 0, durationMs: 80 }),
            // Orphan server span with http metadata: should become the root.
            rawSpan({
              trace: traceHex(1),
              id: spanHex(2),
              parent: spanHex(888),
              name: 'GET /api/items',
              kind: 2,
              startMs: 10,
              durationMs: 100,
              attributes: attrs({ 'http.request.method': str('GET'), 'http.route': str('/api/items'), 'http.response.status_code': int(200) }),
            }),
            rawSpan({ trace: traceHex(1), id: spanHex(3), parent: spanHex(2), name: 'serialize', startMs: 90, durationMs: 10 }),
          ],
        },
      ]),
    );
    const trace = result.traces[0];
    expect(trace.root_name).toBe('GET /api/items');
    expect(trace.http_route).toBe('/api/items');
    expect(trace.http_method).toBe('GET');
    expect(trace.status_code).toBe(200);
    expect(trace.start_time_ms).toBe(T0);
    expect(trace.duration_ms).toBe(110);
  });

  it('prefers the earliest server span when several spans have no parent', () => {
    const result = parseOtlpRequest(
      otlpPayload([
        {
          service: 'svc',
          spans: [
            rawSpan({ trace: traceHex(1), id: spanHex(1), name: 'internal.early', kind: 1, startMs: 0, durationMs: 5 }),
            rawSpan({ trace: traceHex(1), id: spanHex(2), name: 'server.late', kind: 2, startMs: 20, durationMs: 50 }),
            rawSpan({ trace: traceHex(1), id: spanHex(3), name: 'server.early', kind: 2, startMs: 10, durationMs: 80 }),
          ],
        },
      ]),
    );
    expect(result.traces[0].root_name).toBe('server.early');
    // Trace window spans the earliest span start (0) to the latest span end (10 + 80 = 90).
    expect(result.traces[0].duration_ms).toBe(90);
  });

  it('uses the earliest span when there are no server spans and no empty parent', () => {
    const result = parseOtlpRequest(
      otlpPayload([
        {
          service: 'svc',
          spans: [
            rawSpan({ trace: traceHex(1), id: spanHex(1), parent: spanHex(77), name: 'later', startMs: 30, durationMs: 10 }),
            rawSpan({ trace: traceHex(1), id: spanHex(2), parent: spanHex(88), name: 'earlier', startMs: 5, durationMs: 10 }),
          ],
        },
      ]),
    );
    expect(result.traces[0].root_name).toBe('earlier');
  });

  it('treats an all-zero parentSpanId as a root and tolerates a malformed parent id', () => {
    const result = parseOtlpRequest(
      otlpPayload([
        {
          service: 'svc',
          spans: [
            rawSpan({ trace: traceHex(1), id: spanHex(1), parent: '0000000000000000', name: 'root-zero', startMs: 0, durationMs: 20 }),
            rawSpan({ trace: traceHex(1), id: spanHex(2), parent: 'not-hex', name: 'root-malformed', startMs: 1, durationMs: 5 }),
          ],
        },
      ]),
    );
    const trace = result.traces[0];
    expect(trace.span_count).toBe(2);
    expect(trace.root_name).toBe('root-zero');
    expect(trace.spans.every((s) => s.parent_span_id === null)).toBe(true);
  });
});

describe('self time computation', () => {
  it('subtracts the sum of direct children durations and clamps at zero', () => {
    const result = parseOtlpRequest(
      otlpPayload([
        {
          service: 'svc',
          spans: [
            rawSpan({ trace: traceHex(1), id: spanHex(1), name: 'root', startMs: 0, durationMs: 100 }),
            rawSpan({ trace: traceHex(1), id: spanHex(2), parent: spanHex(1), name: 'child-a', startMs: 5, durationMs: 60 }),
            rawSpan({ trace: traceHex(1), id: spanHex(3), parent: spanHex(2), name: 'grandchild', startMs: 10, durationMs: 20 }),
            rawSpan({ trace: traceHex(1), id: spanHex(4), parent: spanHex(1), name: 'child-b', startMs: 40, durationMs: 55 }),
            rawSpan({ trace: traceHex(1), id: spanHex(5), name: 'orphan', startMs: 20, durationMs: 30, parent: spanHex(999) }),
          ],
        },
      ]),
    );
    const spans = new Map(result.traces[0].spans.map((s) => [s.span_id, s]));
    // 100 - (60 + 55) = -15 -> clamped to 0.
    expect(spans.get(spanHex(1))?.self_time_ms).toBe(0);
    // 60 - 20 = 40.
    expect(spans.get(spanHex(2))?.self_time_ms).toBe(40);
    // Leaf spans keep their full duration.
    expect(spans.get(spanHex(3))?.self_time_ms).toBe(20);
    expect(spans.get(spanHex(4))?.self_time_ms).toBe(55);
    // Orphan (parent missing) keeps its full duration.
    expect(spans.get(spanHex(5))?.self_time_ms).toBe(30);
    // Sum of stored self times is 0 + 40 + 20 + 55 + 30 = 145; it exceeds the
    // 100ms root because child-b overlaps child-a and the orphan overlaps the root.
    expect([...spans.values()].reduce((sum, s) => sum + s.self_time_ms, 0)).toBe(145);
  });

  it('ignores spans that reference themselves as parent', () => {
    const result = parseOtlpRequest(
      otlpPayload([{ service: 'svc', spans: [rawSpan({ trace: traceHex(1), id: spanHex(1), parent: spanHex(1), name: 'self-parent', durationMs: 40 })] }]),
    );
    expect(result.traces[0].spans[0].self_time_ms).toBe(40);
  });
});

describe('enum normalisation', () => {
  it('maps proto JSON enum names and numbers for kind', () => {
    expect(normalizeKind(1)).toBe('internal');
    expect(normalizeKind(2)).toBe('server');
    expect(normalizeKind(3)).toBe('client');
    expect(normalizeKind(4)).toBe('producer');
    expect(normalizeKind(5)).toBe('consumer');
    expect(normalizeKind('SPAN_KIND_SERVER')).toBe('server');
    expect(normalizeKind('SPAN_KIND_CLIENT')).toBe('client');
    expect(normalizeKind('SPAN_KIND_UNSPECIFIED')).toBe('unspecified');
    expect(normalizeKind(undefined)).toBe('internal');
    expect(normalizeKind(99)).toBe('internal');
  });

  it('maps proto JSON enum names and numbers for status', () => {
    expect(normalizeStatus(undefined)).toEqual({ status: 'unset', message: null });
    expect(normalizeStatus({ code: 0 })).toEqual({ status: 'unset', message: null });
    expect(normalizeStatus({ code: 1 })).toEqual({ status: 'ok', message: null });
    expect(normalizeStatus({ code: 2, message: 'bad' })).toEqual({ status: 'error', message: 'bad' });
    expect(normalizeStatus({ code: 'STATUS_CODE_ERROR', message: '' })).toEqual({ status: 'error', message: null });
    expect(normalizeStatus({ code: 'STATUS_CODE_OK' })).toEqual({ status: 'ok', message: null });
    const long = normalizeStatus({ code: 2, message: 'm'.repeat(900) }).message;
    expect(long).toHaveLength(INGEST_LIMITS.maxStatusMessageChars);
  });
});

describe('attribute decoding, redaction and caps', () => {
  it('decodes AnyValue variants and drops bytes blobs', () => {
    const result = parseOtlpRequest(
      otlpPayload([
        {
          service: 'svc',
          spans: [
            rawSpan({
              attributes: [
                { key: 'str', value: str('hello') },
                { key: 'int', value: int(42) },
                { key: 'dbl', value: dbl(1.5) },
                { key: 'bool', value: bool(true) },
                { key: 'arr', value: { arrayValue: { values: [str('a'), int(2), bool(false)] } } },
                { key: 'kv', value: { kvlistValue: { values: [{ key: 'inner', value: str('v') }, { key: 'password', value: str('leak') }] } } },
                { key: 'bin', value: { bytesValue: 'c2VjcmV0' } },
              ],
            }),
          ],
        },
      ]),
    );
    const attributes = result.traces[0].spans[0].attributes;
    expect(attributes).toEqual({
      str: 'hello',
      int: 42,
      dbl: 1.5,
      bool: true,
      arr: ['a', 2, false],
      kv: { inner: 'v' },
      bin: '[bytes omitted]',
    });
    expect(JSON.parse(result.traces[0].spans[0].attributes_json)).toEqual(attributes);
  });

  it('drops sensitive attributes, sanitises URLs, truncates values and caps attribute count', () => {
    const spanAttrs: Array<{ key: string; value: unknown }> = [
      { key: 'http.request.header.authorization', value: str('Bearer secret-token') },
      { key: 'http.request.header.cookie', value: str('session=abc') },
      { key: 'db.statement', value: str("SELECT * FROM users WHERE password = 'x'") },
      { key: 'db.query.parameter.id', value: str('42') },
      { key: 'http.request.body', value: str('{"secret":"x"}') },
      { key: 'url.full', value: str('https://user:pw@example.com/api/items?token=abcd&page=2') },
      { key: 'long.value', value: str('x'.repeat(600)) },
      { key: 'huge.object', value: { kvlistValue: { values: [{ key: 'blob', value: str('y'.repeat(600)) }] } } },
    ];
    for (let i = 0; i < 40; i += 1) spanAttrs.push({ key: `extra.${i}`, value: str(`v${i}`) });

    const result = parseOtlpRequest(otlpPayload([{ service: 'svc', spans: [rawSpan({ attributes: spanAttrs })] }]));
    const span = result.traces[0].spans[0];
    const keys = Object.keys(span.attributes);
    expect(keys).toHaveLength(INGEST_LIMITS.maxAttributesPerSpan);
    expect(keys).not.toContain('http.request.header.authorization');
    expect(keys).not.toContain('http.request.header.cookie');
    expect(keys).not.toContain('db.statement');
    expect(keys).not.toContain('db.query.parameter.id');
    expect(keys).not.toContain('http.request.body');
    expect(span.attributes['url.full']).toBe('https://[redacted]@example.com/api/items?[redacted]');
    expect(span.attributes['long.value']).toBe('x'.repeat(INGEST_LIMITS.maxAttributeValueChars));
    expect(typeof span.attributes['huge.object']).toBe('string');
    expect((span.attributes['huge.object'] as string).length).toBe(INGEST_LIMITS.maxAttributeValueChars);
    // The first 32 non-sensitive attributes survive: url.full, long.value, huge.object, extra.0..extra.28.
    expect(keys).toContain('url.full');
    expect(keys).toContain('extra.28');
    expect(keys).not.toContain('extra.29');
    expect(result.notes).toEqual(
      expect.arrayContaining([
        expect.stringContaining('dropped 5 sensitive attribute(s)'),
        expect.stringContaining('truncated 2 attribute value(s)'),
      ]),
    );
    expect(result.notes.join(' ')).toContain('dropped 11 attribute(s) over the 32-attribute cap');
  });

  it('truncates long span names and status messages', () => {
    const result = parseOtlpRequest(
      otlpPayload([
        {
          service: 'svc',
          spans: [rawSpan({ name: 'n'.repeat(400), status: { code: 2, message: 'm'.repeat(900) } })],
        },
      ]),
    );
    expect(result.traces[0].root_name).toHaveLength(INGEST_LIMITS.maxNameChars);
    expect(result.traces[0].spans[0].status_message).toHaveLength(INGEST_LIMITS.maxStatusMessageChars);
  });

  it('uses service.name, deployment.environment(.name) and defaults unknown services', () => {
    const result = parseOtlpRequest({
      resourceSpans: [
        {
          resource: { attributes: attrs({ 'deployment.environment.name': str('prod'), 'service.name': str('  ') }) },
          scopeSpans: [{ spans: [rawSpan({ trace: traceHex(1), id: spanHex(1), startMs: 0, durationMs: 5 })] }],
        },
        {
          scopeSpans: [{ spans: [rawSpan({ trace: traceHex(2), id: spanHex(2), startMs: 0, durationMs: 5 })] }],
        },
      ],
    });
    expect(result.traces[0].service_name).toBe('unknown_service');
    expect(result.traces[0].environment).toBe('prod');
    expect(result.traces[1].service_name).toBe('unknown_service');
    expect(result.traces[1].environment).toBeNull();
  });
});

describe('rejection accounting and request caps', () => {
  it('throws OtlpPayloadError for non-OTLP top-level shapes', () => {
    expect(() => parseOtlpRequest(null)).toThrow(OtlpPayloadError);
    expect(() => parseOtlpRequest([])).toThrow(OtlpPayloadError);
    expect(() => parseOtlpRequest({})).toThrow(OtlpPayloadError);
    expect(() => parseOtlpRequest({ resourceSpans: {} })).toThrow(OtlpPayloadError);
  });

  it('accepts an empty resourceSpans array', () => {
    const result = parseOtlpRequest({ resourceSpans: [] });
    expect(result).toMatchObject({ traces: [], acceptedSpans: 0, rejectedSpans: 0, errorMessage: null });
  });

  it('rejects invalid ids and duplicate span ids within a trace', () => {
    const zeroTrace = rawSpan({ trace: '0'.repeat(32), id: spanHex(90) });
    const badTrace = rawSpan({ trace: 'abc', id: spanHex(91) });
    const badSpan = rawSpan({ trace: traceHex(1), id: 'zz' });
    const result = parseOtlpRequest(
      otlpPayload([
        {
          service: 'svc',
          spans: [
            rawSpan({ trace: traceHex(1), id: spanHex(1), name: 'first', startMs: 0, durationMs: 10 }),
            rawSpan({ trace: traceHex(1), id: spanHex(1), name: 'duplicate', startMs: 5, durationMs: 10 }),
            zeroTrace,
            badTrace,
            badSpan,
            'not-an-object' as unknown as Record<string, unknown>,
          ],
        },
      ]),
    );
    expect(result.acceptedSpans).toBe(1);
    expect(result.rejectedSpans).toBe(5);
    expect(result.traces).toHaveLength(1);
    expect(result.traces[0].root_name).toBe('first');
    expect(result.errorMessage).toBe('Rejected 5 spans: 4 malformed, 1 duplicate span id.');
    expect(result.notes.join(' ')).toContain('4 malformed');
    expect(result.notes.join(' ')).toContain('1 span(s) with duplicate span ids');
  });

  it('allows the same span id in different traces', () => {
    const result = parseOtlpRequest(
      otlpPayload([
        {
          service: 'svc',
          spans: [
            rawSpan({ trace: traceHex(1), id: spanHex(1), name: 'a', startMs: 0, durationMs: 10 }),
            rawSpan({ trace: traceHex(2), id: spanHex(1), name: 'b', startMs: 0, durationMs: 10 }),
          ],
        },
      ]),
    );
    expect(result.acceptedSpans).toBe(2);
    expect(result.rejectedSpans).toBe(0);
    expect(result.traces).toHaveLength(2);
  });

  it('rejects spans beyond the request cap and reports partialSuccess details', () => {
    const spans = Array.from({ length: 7 }, (_, i) =>
      rawSpan({ trace: traceHex(1), id: spanHex(i + 1), name: `span-${i}`, startMs: i, durationMs: 5 }),
    );
    const result = parseOtlpRequest(otlpPayload([{ service: 'svc', spans }]), { maxSpansPerRequest: 5 });
    expect(result.acceptedSpans).toBe(5);
    expect(result.rejectedSpans).toBe(2);
    expect(result.errorMessage).toBe('Rejected 2 spans: 2 over the 5-span request cap.');
    expect(result.traces[0].span_count).toBe(5);
  });

  it('accepts exactly the default 2000-span cap and rejects the 2001st', () => {
    const spans = Array.from({ length: 2001 }, (_, i) =>
      rawSpan({ trace: traceHex(1), id: spanHex(i + 1), name: 's', startMs: 0, durationMs: 1 }),
    );
    const result = parseOtlpRequest(otlpPayload([{ service: 'svc', spans }]));
    expect(result.acceptedSpans).toBe(2000);
    expect(result.rejectedSpans).toBe(1);
    expect(result.errorMessage).toContain('2000-span request cap');
  });
});
