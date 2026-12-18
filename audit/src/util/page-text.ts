/**
 * Runs inside the browser page via `page.evaluate`; must stay self-contained
 * (no imports or outer-scope references) because Puppeteer serializes it.
 * Returns the visible body text capped so a huge page cannot bloat a result.
 */
export function bodyText(): string {
  const globals = globalThis as unknown as {
    document?: { body?: { innerText?: string } | null };
  };
  return (globals.document?.body?.innerText ?? '').slice(0, 20_000);
}
