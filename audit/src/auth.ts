import type { AuthConfig } from './types.js';

const ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const DEFAULT_PREFIX = 'PULSE_';
const ALLOW_VARIABLE = 'PULSE_ENV_ALLOW';

/**
 * A committed config can name any environment variable, and Pulse would send
 * the value to a URL that config also chooses. In CI that is a way to read
 * unrelated secrets (a registry token, a cloud key) without touching a
 * workflow. Expansion is therefore limited to names that clearly belong to
 * Pulse; anything else has to be opted in through PULSE_ENV_ALLOW, which is
 * set by the workflow rather than by the repository being audited.
 */
function isExpandable(name: string, env: NodeJS.ProcessEnv): boolean {
  if (name.startsWith(DEFAULT_PREFIX)) return true;

  const allowed = (env[ALLOW_VARIABLE] ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  return allowed.includes(name);
}

/**
 * Expands `${VAR}` placeholders from the environment. Expansion happens at run
 * time so a config file can be committed with placeholders instead of secrets.
 */
export function expandEnv(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(ENV_PATTERN, (_match, name: string) => {
    if (!isExpandable(name, env)) {
      throw new Error(
        `Environment variable ${name} is not available to Pulse. ` +
          `Only ${DEFAULT_PREFIX}* variables are expanded; add ${name} to ${ALLOW_VARIABLE} to opt in.`,
      );
    }

    const resolved = env[name];
    if (resolved === undefined || resolved.length === 0) {
      throw new Error(`Environment variable ${name} is not set (or is empty)`);
    }
    return resolved;
  });
}

/**
 * Resolves the `Cookie` header value for cookie auth. A raw `header` value is
 * used as-is (after expansion); a `cookies` list is joined as `name=value`
 * pairs. When both are set, both contribute (header first, then the list).
 */
export function resolveCookieHeader(
  auth: Extract<AuthConfig, { type: 'cookie' }>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const parts: string[] = [];
  if (auth.header) parts.push(expandEnv(auth.header, env));
  for (const cookie of auth.cookies ?? []) {
    parts.push(`${cookie.name}=${expandEnv(cookie.value, env)}`);
  }
  return parts.join('; ');
}

export function resolveAuthHeaders(
  auth: AuthConfig,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  if (auth.type === 'bearer') {
    return { Authorization: `Bearer ${expandEnv(auth.token, env)}` };
  }

  if (auth.type === 'cookie') {
    return { Cookie: resolveCookieHeader(auth, env) };
  }

  const username = expandEnv(auth.username, env);
  const password = expandEnv(auth.password, env);
  return {
    Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
  };
}

/**
 * Expands custom headers and adds the auth header last. An explicit `auth`
 * block therefore wins over a hand-written Authorization header.
 */
export function resolveRequestHeaders(
  auth: AuthConfig | undefined,
  headers: Record<string, string> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    resolved[name] = expandEnv(value, env);
  }

  if (!auth) return resolved;

  // HTTP header names are case-insensitive; drop a hand-written value before
  // the auth block writes the canonical one.
  const authHeader = auth.type === 'cookie' ? 'cookie' : 'authorization';
  const withoutAuthHeader = Object.fromEntries(
    Object.entries(resolved).filter(([name]) => name.toLowerCase() !== authHeader),
  );
  return { ...withoutAuthHeader, ...resolveAuthHeaders(auth, env) };
}
