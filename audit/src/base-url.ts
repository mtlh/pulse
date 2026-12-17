import type { ResolvedAction } from './types.js';

/**
 * Origin-independent baselining (`--base-url`).
 *
 * A committed config names the deployed origins, and those canonical URLs are
 * what baseline entries are keyed by (`preset::url`, `api::METHOD::url`). In CI
 * both the baseline job and the PR job point the config at a locally built
 * server instead: the origin is swapped for the fetch URL, while the result —
 * and therefore the baseline key and the report — keeps the canonical URL.
 * A baseline captured from one localhost port (or a per-PR preview host) then
 * compares against an audit run on another.
 */
export function parseBaseUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`"${value}" is not a valid base URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('--base-url must use http:// or https://');
  }
  if (
    parsed.pathname !== '/' ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    parsed.username.length > 0 ||
    parsed.password.length > 0
  ) {
    throw new Error(`--base-url must be a bare origin such as http://127.0.0.1:4173 (got "${value}")`);
  }
  return parsed.origin;
}

/** Swaps the origin of an http(s) URL for `baseUrl`, keeping path, query and hash. */
export function rewriteUrlToBase(url: string, baseUrl: string): string {
  const target = new URL(url);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error(`Cannot rewrite "${url}" for --base-url: not an http(s) URL`);
  }
  const base = new URL(baseUrl);
  target.protocol = base.protocol;
  target.host = base.host;
  return target.toString();
}

/**
 * Maps an observed URL back to the canonical origin after a base-url run. A
 * redirect that stayed on the base origin (for example `/dashboard` -> `/login`)
 * keeps its path on the canonical host so `expect.finalUrl` compares what the
 * config declares; an off-origin redirect is left as observed.
 */
export function canonicalizeFromBase(observed: string, baseUrl: string, canonicalUrl: string): string {
  let seen: URL;
  let base: URL;
  let canonical: URL;
  try {
    seen = new URL(observed);
    base = new URL(baseUrl);
    canonical = new URL(canonicalUrl);
  } catch {
    return observed;
  }
  if (seen.origin !== base.origin) return observed;
  return `${canonical.origin}${seen.pathname}${seen.search}${seen.hash}`;
}

/**
 * Rewrites a UI action for a base-url run: the starting URL and any
 * navigate-step / `expect.finalUrl` target on the same origin as the action's
 * canonical URL move to the base origin. Other origins are left alone.
 */
export function rewriteUiActionForBaseUrl(target: ResolvedAction, baseUrl: string): ResolvedAction {
  if (target.kind !== 'ui' || target.url === undefined) return target;
  const sourceOrigin = new URL(target.url).origin;
  const rewriteSameOrigin = (value: string): string => {
    try {
      return new URL(value).origin === sourceOrigin ? rewriteUrlToBase(value, baseUrl) : value;
    } catch {
      return value;
    }
  };

  const expect =
    target.expect?.finalUrl !== undefined
      ? { ...target.expect, finalUrl: rewriteSameOrigin(target.expect.finalUrl) }
      : target.expect;
  const steps = target.steps?.map((step) =>
    step.action === 'navigate' && step.url !== undefined
      ? { ...step, url: rewriteSameOrigin(step.url) }
      : step,
  );

  return {
    ...target,
    url: rewriteUrlToBase(target.url, baseUrl),
    ...(expect ? { expect } : {}),
    ...(steps ? { steps } : {}),
  };
}
