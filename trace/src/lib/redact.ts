import { INGEST_LIMITS } from './limits';

export type AttributeValue = string | number | boolean | AttributeValue[] | { [key: string]: AttributeValue };

/**
 * Attribute redaction is a fail-safe denylist: anything that looks like a
 * credential, a header carrying credentials, a request/response body, URL
 * query parameters, or raw SQL/DB parameters is dropped before storage.
 * Everything else is truncated to the per-value / per-span caps.
 */

const SENSITIVE_TOKENS = new Set([
  'authorization',
  'cookie',
  'cookies',
  'password',
  'passwd',
  'pwd',
  'secret',
  'secrets',
  'token',
  'tokens',
  'credential',
  'credentials',
  'jwt',
  'bearer',
  'csrf',
  'xsrf',
  'passphrase',
  'body',
  'payload',
  'setcookie',
]);

const SENSITIVE_SUBSTRINGS = [
  'authorization',
  'cookie',
  'password',
  'passwd',
  'passphrase',
  'secret',
  'apikey',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'sessiontoken',
  'sessionid',
  'credential',
  'privatekey',
  'clientsecret',
  'bearer',
  'jwt',
  'csrf',
  'xsrf',
  'token',
  'signature',
  'connectionstring',
];

const SENSITIVE_EXACT = new Set(['auth', 'pwd', 'urlquery', 'queryparams', 'query']);

const SQL_DENYLIST_PREFIXES = [
  'dbstatement',
  'dbquerytext',
  'dbqueryparam',
  'dbstatementparam',
  'dbparams',
  'sqlstatement',
  'sqlquery',
  'sqltext',
  'rawsql',
];

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function tokenizeKey(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Returns true when an attribute key must be dropped before storage. */
export function isSensitiveKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (!normalized) return true;
  if (SENSITIVE_EXACT.has(normalized)) return true;

  const tokens = tokenizeKey(key);
  for (const token of tokens) {
    if (SENSITIVE_TOKENS.has(token)) return true;
  }
  for (const fragment of SENSITIVE_SUBSTRINGS) {
    if (normalized.includes(fragment)) return true;
  }
  for (const prefix of SQL_DENYLIST_PREFIXES) {
    if (normalized.startsWith(prefix)) return true;
  }
  // HTTP/gRPC header containers such as `http.request.header.x-api-key`,
  // `http.response.header.set-cookie` are already caught by token/substring
  // checks above; URL-like attributes are sanitised by redactUrlValue().
  return false;
}

export function isUrlLikeKey(key: string): boolean {
  const normalized = normalizeKey(key);
  return (
    normalized.includes('url') ||
    normalized.includes('uri') ||
    normalized === 'httptarget' ||
    normalized === 'target'
  );
}

/** Strip userinfo, query strings and fragments from URL-like attribute values. */
export function redactUrlValue(value: string): string {
  let out = value.replace(/(\/\/)[^/@\s]+@/, '$1[redacted]@');
  out = out.replace(/\?[^#]*/, '?[redacted]');
  out = out.replace(/#.*$/, '');
  return out;
}

export function truncateString(value: string, maxChars: number): { value: string; truncated: boolean } {
  if (value.length <= maxChars) return { value, truncated: false };
  return { value: value.slice(0, maxChars), truncated: true };
}

/** Truncate a single attribute value to the max characters, keeping primitives intact. */
export function capAttributeValue(
  value: AttributeValue,
  maxChars: number = INGEST_LIMITS.maxAttributeValueChars,
): { value: AttributeValue; truncated: boolean } {
  if (typeof value === 'string') return truncateString(value, maxChars);
  if (typeof value === 'number' || typeof value === 'boolean') return { value, truncated: false };
  const serialized = JSON.stringify(value);
  if (serialized.length <= maxChars) return { value, truncated: false };
  return { value: serialized.slice(0, maxChars), truncated: true };
}
