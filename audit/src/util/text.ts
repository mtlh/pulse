// The ESC control character is the prefix of the escape sequence, so this
// regex intentionally matches it.
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;

// Control characters other than tab and newline; page text is collapsed to one
// line before it is rendered.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/**
 * Right-pads a table cell. ANSI colour escapes are ignored when measuring the
 * visible width, so coloured and plain cells line up in the same column.
 */
export function padRight(value: string, width: number): string {
  const visible = value.replace(ANSI_ESCAPE, '');
  return value + ' '.repeat(Math.max(0, width - visible.length));
}

/** Shortens text to `width`, marking the cut with an ellipsis. */
export function truncate(value: string, width: number): string {
  if (value.length <= width) return value;
  return `${value.slice(0, Math.max(0, width - 1)).trimEnd()}…`;
}

/**
 * Escapes the characters Markdown gives meaning to. Used for text that came
 * from the audited page or from a config file: rendered in a PR summary, an
 * unescaped `![...](...)` would load a remote image and a raw `<...>` or `#`
 * could spoof report content.
 */
export function escapeMarkdownInline(value: string): string {
  return value.replace(/[\\`*_[\]()<>#!|~]/g, (character) => `\\${character}`);
}

/**
 * One line of untrusted text, safe inside a Markdown paragraph or bullet.
 * Control characters and line breaks are removed before escaping so the text
 * cannot start a heading, table row or HTML block, and the length is capped so
 * one page cannot dominate the summary.
 */
export function markdownText(value: string, limit = 300): string {
  const oneLine = value.replace(CONTROL_CHARACTERS, ' ').replace(/\s+/g, ' ').trim();
  return escapeMarkdownInline(truncate(oneLine, limit));
}

/** `1 run` / `3 runs` — the one pluralisation every reporter and CLI line shares. */
export function plural(count: number, singular: string, pluralForm?: string): string {
  return `${count} ${count === 1 ? singular : (pluralForm ?? `${singular}s`)}`;
}
