import { describe, expect, it } from 'vitest';
import { capAttributeValue, isSensitiveKey, redactUrlValue, truncateString } from '@/lib/redact';

describe('attribute redaction', () => {
  it.each([
    'authorization',
    'http.request.header.authorization',
    'http.response.header.set-cookie',
    'http.request.header.cookie',
    'Cookie',
    'x-api-key',
    'apiKey',
    'db.password',
    'db.system.password',
    'client_secret',
    'access_token',
    'refreshToken',
    'id_token',
    'auth_token',
    'session.id',
    'csrf.token',
    'XSRF-TOKEN',
    'private_key',
    'user.credential',
    'jwt',
    'passphrase',
    'url.query',
    'http.request.body',
    'http.response.body',
    'http.request.body.size',
    'request_body',
    'messaging.message.payload',
    'db.statement',
    'db.query.text',
    'db.query.parameter.user_id',
    'db.statement.parameters',
    'db.params',
    'sql.query',
    'raw_sql',
  ])('drops sensitive key %s', (key) => {
    expect(isSensitiveKey(key)).toBe(true);
  });

  it.each([
    'http.request.method',
    'http.route',
    'http.response.status_code',
    'url.full',
    'server.address',
    'server.port',
    'service.name',
    'user.id',
    'auth.strategy',
    'db.system',
    'db.operation.name',
    'db.namespace',
    'db.query.summary',
    'db.response.returned_rows',
    'cache.key',
    'cache.hit',
    'error.type',
    'exception.type',
    'code.function',
    'messaging.destination.name',
    'retry.attempt',
    'app.response.bytes',
    'service.version',
  ])('keeps benign key %s', (key) => {
    expect(isSensitiveKey(key)).toBe(false);
  });

  it('strips userinfo and query strings from URL-like values', () => {
    expect(redactUrlValue('https://user:pass@example.com/path?token=abc&x=1#frag')).toBe(
      'https://[redacted]@example.com/path?[redacted]',
    );
    expect(redactUrlValue('https://example.com/path')).toBe('https://example.com/path');
    expect(redactUrlValue('https://example.com/path?x=1')).toBe('https://example.com/path?[redacted]');
  });

  it('truncates strings and composite values at the character cap', () => {
    expect(truncateString('abcdef', 4)).toEqual({ value: 'abcd', truncated: true });
    expect(truncateString('abc', 4)).toEqual({ value: 'abc', truncated: false });
    expect(capAttributeValue('x'.repeat(600), 512)).toEqual({ value: 'x'.repeat(512), truncated: true });
    expect(capAttributeValue(42, 512)).toEqual({ value: 42, truncated: false });
    expect(capAttributeValue(true, 512)).toEqual({ value: true, truncated: false });
    const bigArray = Array.from({ length: 200 }, (_, i) => `item-${i}`);
    const capped = capAttributeValue(bigArray, 64);
    expect(capped.truncated).toBe(true);
    expect(typeof capped.value).toBe('string');
    expect((capped.value as string).length).toBe(64);
  });
});
