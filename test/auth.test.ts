import { describe, expect, it } from 'vitest';
import { expandEnv, resolveAuthHeaders, resolveRequestHeaders } from '../src/auth.js';

describe('environment expansion', () => {
  it('replaces ${VAR} placeholders', () => {
    expect(expandEnv('Bearer ${PULSE_TOKEN}', { PULSE_TOKEN: 'abc123' })).toBe('Bearer abc123');
    expect(expandEnv('${PULSE_A}:${PULSE_B}', { PULSE_A: 'one', PULSE_B: 'two' })).toBe('one:two');
  });

  it('leaves values without placeholders alone', () => {
    expect(expandEnv('plain-value', {})).toBe('plain-value');
  });

  it('names the variable when it is missing or empty', () => {
    expect(() => expandEnv('${PULSE_MISSING}', {})).toThrow(/PULSE_MISSING/);
    expect(() => expandEnv('${PULSE_EMPTY}', { PULSE_EMPTY: '' })).toThrow(/PULSE_EMPTY/);
  });

  it('refuses to read variables that do not belong to Pulse', () => {
    expect(() => expandEnv('${GITHUB_TOKEN}', { GITHUB_TOKEN: 'ghs_secret' })).toThrow(
      /not available to Pulse/,
    );
    expect(() => expandEnv('${NPM_TOKEN}', { NPM_TOKEN: 'npm_secret' })).toThrow(
      /add NPM_TOKEN to PULSE_ENV_ALLOW/,
    );
  });

  it('expands names opted in through PULSE_ENV_ALLOW', () => {
    expect(expandEnv('${API_TOKEN}', { API_TOKEN: 'allowed', PULSE_ENV_ALLOW: 'API_TOKEN, OTHER' })).toBe(
      'allowed',
    );
    expect(expandEnv('${PULSE_ENV_ALLOW}', { PULSE_ENV_ALLOW: 'API_TOKEN' })).toBe('API_TOKEN');
    expect(() => expandEnv('${OTHER}', { OTHER: 'x', PULSE_ENV_ALLOW: 'API_TOKEN' })).toThrow(
      /not available to Pulse/,
    );
  });
});

describe('auth headers', () => {
  it('builds a bearer header and expands the token', () => {
    expect(
      resolveAuthHeaders({ type: 'bearer', token: '${PULSE_TOKEN}' }, { PULSE_TOKEN: 's3cret' }),
    ).toEqual({
      Authorization: 'Bearer s3cret',
    });
  });

  it('builds a basic header from username and password', () => {
    const expected = `Basic ${Buffer.from('user:pass').toString('base64')}`;
    expect(
      resolveAuthHeaders(
        { type: 'basic', username: '${PULSE_USER}', password: '${PULSE_PASS}' },
        {
          PULSE_USER: 'user',
          PULSE_PASS: 'pass',
        },
      ),
    ).toEqual({ Authorization: expected });
  });

  it('expands custom headers and lets auth win over a hand-written Authorization', () => {
    const headers = resolveRequestHeaders(
      { type: 'bearer', token: 'real-token' },
      { authorization: 'stale', 'X-Env': '${PULSE_ENV_NAME}' },
      { PULSE_ENV_NAME: 'staging' },
    );

    expect(headers['X-Env']).toBe('staging');
    expect(headers.Authorization).toBe('Bearer real-token');
    expect(headers.authorization).toBeUndefined();
  });
});
