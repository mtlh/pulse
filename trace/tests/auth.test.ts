import { describe, expect, it } from 'vitest';
import {
  SESSION_COOKIE,
  buildLogoutCookie,
  buildSessionCookie,
  computeSessionToken,
  handleLogin,
  handleLogout,
  parseCookieHeader,
  safeNextPath,
  verifyReadToken,
  verifyViewerSession,
} from '@/lib/viewer-auth';

const READ_TOKEN = 'read-token-0123456789abcdef';

function formRequest(fields: Record<string, string>, options: { url?: string; headers?: Record<string, string> } = {}): Request {
  const body = new URLSearchParams(fields);
  return new Request(options.url ?? 'http://localhost:3000/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(options.headers ?? {}) },
    body,
  });
}

describe('viewer session tokens', () => {
  it('derives a deterministic HMAC session token from the read token', () => {
    const a = computeSessionToken(READ_TOKEN);
    const b = computeSessionToken(READ_TOKEN);
    expect(a).toBe(b);
    expect(a).not.toBe(READ_TOKEN);
    expect(computeSessionToken('other-token')).not.toBe(a);
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('verifies sessions only with the matching read token and a non-empty cookie', () => {
    const session = computeSessionToken(READ_TOKEN);
    expect(verifyViewerSession(session, READ_TOKEN)).toBe(true);
    expect(verifyViewerSession(session, 'different-token')).toBe(false);
    expect(verifyViewerSession('garbage', READ_TOKEN)).toBe(false);
    expect(verifyViewerSession('', READ_TOKEN)).toBe(false);
    expect(verifyViewerSession(undefined, READ_TOKEN)).toBe(false);
    // Fail closed when the viewer is not configured.
    expect(verifyViewerSession(session, undefined)).toBe(false);
    expect(verifyViewerSession(session, '')).toBe(false);
  });

  it('compares read tokens without throwing on mismatched lengths', () => {
    expect(verifyReadToken(READ_TOKEN, READ_TOKEN)).toBe(true);
    expect(verifyReadToken('short', READ_TOKEN)).toBe(false);
    expect(verifyReadToken('', READ_TOKEN)).toBe(false);
    expect(verifyReadToken(READ_TOKEN, undefined)).toBe(false);
    expect(verifyReadToken(READ_TOKEN, '')).toBe(false);
  });

  it('parses and builds cookies with HttpOnly, SameSite=Lax and optional Secure', () => {
    const cookie = buildSessionCookie('abc.def-123', { secure: false });
    expect(cookie).toContain(`${SESSION_COOKIE}=abc.def-123`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('Max-Age=2592000');
    expect(cookie).not.toContain('Secure');

    expect(buildSessionCookie('abc', { secure: true, maxAgeSeconds: 60 })).toContain('Secure');
    expect(buildSessionCookie('abc', { secure: true, maxAgeSeconds: 60 })).toContain('Max-Age=60');
    expect(buildLogoutCookie({ secure: true })).toContain('Max-Age=0');
    expect(buildLogoutCookie({ secure: true })).toContain('Secure');

    expect(parseCookieHeader(`foo=bar; ${SESSION_COOKIE}=token%2Fvalue; baz=1`, SESSION_COOKIE)).toBe('token/value');
    expect(parseCookieHeader('foo=bar', SESSION_COOKIE)).toBeUndefined();
    expect(parseCookieHeader(undefined, SESSION_COOKIE)).toBeUndefined();
  });

  it('sanitises post-login redirect targets', () => {
    expect(safeNextPath('/p/olantis?range=24h')).toBe('/p/olantis?range=24h');
    expect(safeNextPath('/')).toBe('/');
    expect(safeNextPath(undefined)).toBe('/');
    expect(safeNextPath('')).toBe('/');
    expect(safeNextPath('https://evil.example/phish')).toBe('/');
    expect(safeNextPath('//evil.example')).toBe('/');
    expect(safeNextPath('/\\evil.example')).toBe('/');
    expect(safeNextPath('/ok\r\nLocation: https://evil.example')).toBe('/');
  });
});

describe('handleLogin', () => {
  it('rejects non-POST methods with 405', async () => {
    const response = await handleLogin(new Request('http://localhost:3000/api/auth/login'), { readToken: READ_TOKEN });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  it('redirects with an error and sets no cookie for a wrong token', async () => {
    const response = await handleLogin(formRequest({ password: 'wrong-token', next: '/p/olantis' }), { readToken: READ_TOKEN });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/login?error=invalid&next=%2Fp%2Folantis');
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('redirects with unconfigured when no read token is set on the server', async () => {
    const response = await handleLogin(formRequest({ password: 'anything' }), { readToken: undefined });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/login?error=unconfigured');
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('sets the session cookie on success and redirects to a safe next path', async () => {
    const response = await handleLogin(formRequest({ password: READ_TOKEN, next: '/p/olantis/traces/abc?sort=total' }), {
      readToken: READ_TOKEN,
    });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/p/olantis/traces/abc?sort=total');
    const cookie = response.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`${SESSION_COOKIE}=${computeSessionToken(READ_TOKEN)}`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).not.toContain('Secure');
  });

  it('accepts the token form field and ignores external next URLs', async () => {
    const response = await handleLogin(formRequest({ token: READ_TOKEN, next: 'https://evil.example/steal' }), {
      readToken: READ_TOKEN,
    });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/');
    expect(response.headers.get('set-cookie')).toContain(SESSION_COOKIE);
  });

  it('marks the cookie Secure behind an HTTPS proxy or on an https URL', async () => {
    const forwarded = await handleLogin(
      formRequest({ password: READ_TOKEN }, { headers: { 'x-forwarded-proto': 'https' } }),
      { readToken: READ_TOKEN },
    );
    expect(forwarded.headers.get('set-cookie')).toContain('Secure');
    const direct = await handleLogin(
      new Request('https://trace.example.com/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ password: READ_TOKEN }),
      }),
      { readToken: READ_TOKEN },
    );
    expect(direct.headers.get('set-cookie')).toContain('Secure');
  });

  it('handles malformed form bodies without crashing', async () => {
    const response = await handleLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"password":"x"}',
      }),
      { readToken: READ_TOKEN },
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/login?error=invalid');
  });
});

describe('handleLogout', () => {
  it('clears the session cookie and redirects to /login', async () => {
    const response = await handleLogout(new Request('http://localhost:3000/api/auth/logout', { method: 'POST' }));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/login');
    const cookie = response.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`${SESSION_COOKIE}=;`);
    expect(cookie).toContain('Max-Age=0');
    expect(cookie).toContain('HttpOnly');
  });

  it('rejects GET with 405', async () => {
    const response = await handleLogout(new Request('http://localhost:3000/api/auth/logout', { method: 'GET' }));
    expect(response.status).toBe(405);
  });
});
