import { describe, expect, it } from 'vitest';
import {
  canonicalizeFromBase,
  parseBaseUrl,
  rewriteUiActionForBaseUrl,
  rewriteUrlToBase,
} from '../src/base-url.js';
import type { ResolvedAction } from '../src/types.js';

describe('parseBaseUrl', () => {
  it('accepts bare http(s) origins with or without a trailing slash', () => {
    expect(parseBaseUrl('http://127.0.0.1:4173')).toBe('http://127.0.0.1:4173');
    expect(parseBaseUrl('http://127.0.0.1:4173/')).toBe('http://127.0.0.1:4173');
    expect(parseBaseUrl('https://preview.example.com')).toBe('https://preview.example.com');
  });

  it('rejects paths, queries, credentials, hashes and non-http schemes', () => {
    expect(() => parseBaseUrl('http://127.0.0.1:4173/app')).toThrow(/bare origin/);
    expect(() => parseBaseUrl('http://127.0.0.1:4173/?x=1')).toThrow(/bare origin/);
    expect(() => parseBaseUrl('http://user:pass@127.0.0.1:4173')).toThrow(/bare origin/);
    expect(() => parseBaseUrl('http://127.0.0.1:4173/#top')).toThrow(/bare origin/);
    expect(() => parseBaseUrl('ftp://127.0.0.1')).toThrow(/http:\/\/ or https:\/\//);
    expect(() => parseBaseUrl('not a url')).toThrow(/not a valid base URL/);
  });
});

describe('rewriteUrlToBase', () => {
  it('swaps only the origin and keeps path, query and hash', () => {
    expect(rewriteUrlToBase('https://app.example.com/dashboard?tab=1#top', 'http://127.0.0.1:4173')).toBe(
      'http://127.0.0.1:4173/dashboard?tab=1#top',
    );
    expect(rewriteUrlToBase('https://app.example.com', 'http://127.0.0.1:4173')).toBe(
      'http://127.0.0.1:4173/',
    );
  });

  it('rejects non-http targets instead of silently passing them through', () => {
    expect(() => rewriteUrlToBase('file:///tmp/index.html', 'http://127.0.0.1:4173')).toThrow(
      /not an http\(s\) URL/,
    );
  });
});

describe('canonicalizeFromBase', () => {
  it('maps a URL that stayed on the base origin back to the canonical origin', () => {
    expect(
      canonicalizeFromBase(
        'http://127.0.0.1:4173/login?next=%2F',
        'http://127.0.0.1:4173',
        'https://app.example.com/dashboard',
      ),
    ).toBe('https://app.example.com/login?next=%2F');
  });

  it('leaves off-origin redirects untouched', () => {
    expect(
      canonicalizeFromBase(
        'https://sso.example.com/sign-in',
        'http://127.0.0.1:4173',
        'https://app.example.com/dashboard',
      ),
    ).toBe('https://sso.example.com/sign-in');
  });
});

describe('rewriteUiActionForBaseUrl', () => {
  const uiAction: ResolvedAction = {
    name: 'filter',
    label: 'Filter',
    kind: 'ui',
    url: 'https://app.example.com/products',
    preset: 'mobile',
    expect: { finalUrl: 'https://app.example.com/products?sale=1', finalPath: '/products' },
    steps: [
      { action: 'navigate', url: 'https://app.example.com/products?sale=1' },
      { action: 'navigate', url: 'https://sso.example.com/login' },
      { action: 'click', selector: '#filter' },
    ],
    args: [],
    env: {},
    runs: 1,
    retries: 0,
    timeoutMs: 1000,
    budgets: {},
  };

  it('moves same-origin action, step and expectation URLs to the base origin', () => {
    const rewritten = rewriteUiActionForBaseUrl(uiAction, 'http://127.0.0.1:4173');
    expect(rewritten.url).toBe('http://127.0.0.1:4173/products');
    expect(rewritten.expect?.finalUrl).toBe('http://127.0.0.1:4173/products?sale=1');
    expect(rewritten.expect?.finalPath).toBe('/products');
    expect(rewritten.steps?.[0]).toEqual({
      action: 'navigate',
      url: 'http://127.0.0.1:4173/products?sale=1',
    });
  });

  it('leaves off-origin step URLs and non-ui actions alone', () => {
    const rewritten = rewriteUiActionForBaseUrl(uiAction, 'http://127.0.0.1:4173');
    expect(rewritten.steps?.[1]).toEqual({ action: 'navigate', url: 'https://sso.example.com/login' });

    const command: ResolvedAction = {
      name: 'build',
      label: 'Build',
      kind: 'command',
      command: 'npm',
      args: ['run', 'build'],
      env: {},
      runs: 1,
      retries: 0,
      timeoutMs: 1000,
      budgets: {},
    };
    expect(rewriteUiActionForBaseUrl(command, 'http://127.0.0.1:4173')).toBe(command);
  });
});
