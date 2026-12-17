import { createHmac } from 'node:crypto';
import { readConfig } from './config';
import { timingSafeStringEqual } from './http';

export const SESSION_COOKIE = 'pulse_trace_session';
const SESSION_MESSAGE = 'pulse-trace-viewer-session-v1';
export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60; // 30 days

/**
 * The viewer session cookie is an HMAC derived from the shared read token.
 * Rotating PULSE_TRACE_READ_TOKEN therefore invalidates every existing session.
 */
export function computeSessionToken(readToken: string): string {
  return createHmac('sha256', readToken).update(SESSION_MESSAGE).digest('base64url');
}

export function verifyReadToken(candidate: string | null | undefined, readToken: string | null | undefined): boolean {
  if (!candidate || !readToken) return false;
  return timingSafeStringEqual(candidate, readToken);
}

export function verifyViewerSession(
  cookieValue: string | null | undefined,
  readToken: string | null | undefined,
): boolean {
  if (!cookieValue || !readToken) return false;
  return timingSafeStringEqual(cookieValue, computeSessionToken(readToken));
}

export function parseCookieHeader(header: string | null | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    const raw = part.slice(index + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}

export function buildSessionCookie(token: string, options: { secure: boolean; maxAgeSeconds?: number }): string {
  const maxAge = options.maxAgeSeconds ?? SESSION_MAX_AGE_SECONDS;
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

export function buildLogoutCookie(options: { secure: boolean }): string {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

/** Only allow same-origin relative redirect targets after login. */
export function safeNextPath(raw: string | null | undefined): string {
  if (!raw) return '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/';
  if (/[\u0000-\u001f]/.test(raw)) return '/';
  return raw;
}

function isSecureRequest(req: Request): boolean {
  const forwarded = req.headers.get('x-forwarded-proto');
  if (forwarded) return forwarded.split(',')[0].trim().toLowerCase() === 'https';
  try {
    return new URL(req.url).protocol === 'https:';
  } catch {
    return false;
  }
}

function redirect(location: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers: { location, ...headers } });
}

export interface LoginHandlerDeps {
  readToken?: string;
  secure?: boolean;
}

/**
 * POST /api/auth/login — form-encoded `password` (or `token`) plus optional `next`.
 * On success sets the HttpOnly session cookie and redirects (303) to `next`.
 */
export async function handleLogin(req: Request, deps: LoginHandlerDeps = {}): Promise<Response> {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed. Use POST.' }), {
      status: 405,
      headers: { 'content-type': 'application/json; charset=utf-8', allow: 'POST' },
    });
  }
  const readToken = deps.readToken ?? readConfig().readToken;
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return redirect('/login?error=invalid', 303);
  }
  const candidate = form.get('password') ?? form.get('token');
  const next = safeNextPath(typeof form.get('next') === 'string' ? (form.get('next') as string) : null);

  if (!readToken) {
    return redirect('/login?error=unconfigured', 303);
  }
  if (typeof candidate !== 'string' || !verifyReadToken(candidate, readToken)) {
    const query = new URLSearchParams({ error: 'invalid' });
    if (next !== '/') query.set('next', next);
    return redirect(`/login?${query.toString()}`, 303);
  }

  const secure = deps.secure ?? isSecureRequest(req);
  return redirect(next, 303, { 'set-cookie': buildSessionCookie(computeSessionToken(readToken), { secure }) });
}

/** POST /api/auth/logout — clears the viewer session cookie. */
export async function handleLogout(req: Request, deps: { secure?: boolean } = {}): Promise<Response> {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed. Use POST.' }), {
      status: 405,
      headers: { 'content-type': 'application/json; charset=utf-8', allow: 'POST' },
    });
  }
  const secure = deps.secure ?? isSecureRequest(req);
  return redirect('/login', 303, { 'set-cookie': buildLogoutCookie({ secure }) });
}
