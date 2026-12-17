import { randomUUID } from 'node:crypto';

/**
 * GitHub Actions step outputs.
 *
 * A plain `name=value` line cannot carry a newline: the next line is parsed as
 * another output. Pulse writes paths that come from the repository's own
 * `.pulse.json`, which a pull request can edit, so a value with a newline could
 * otherwise forge `failed=false` or replace `report-path`. GitHub's documented
 * delimiter form carries an arbitrary value without that ambiguity.
 */

// Control characters other than tab and newline would corrupt the output file.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export interface GithubOutput {
  name: string;
  value: string;
}

export function formatGithubOutput(
  name: string,
  value: string,
  delimiter = `ghadelimiter_${randomUUID()}`,
): string {
  // A trailing line break is never part of a value Pulse writes (report paths,
  // counts); GitHub would keep it in the output and later steps would use a
  // path with a stray newline.
  const clean = value.replace(CONTROL_CHARACTERS, '').replace(/(?:\r?\n)+$/, '');
  if (!/[\r\n]/.test(clean)) return `${name}=${clean}`;

  // A delimiter that appears in the value would end the block early. The
  // default is a UUID, so this only matters when a caller injects one.
  let safeDelimiter = delimiter;
  while (clean.includes(safeDelimiter)) safeDelimiter = `_${safeDelimiter}`;

  return `${name}<<${safeDelimiter}\n${clean}\n${safeDelimiter}`;
}

/** Renders a complete set of step outputs, ending with one newline. */
export function formatGithubOutputs(
  outputs: readonly GithubOutput[],
  delimiterFactory: () => string = () => `ghadelimiter_${randomUUID()}`,
): string {
  return `${outputs
    .map((output) => formatGithubOutput(output.name, output.value, delimiterFactory()))
    .join('\n')}\n`;
}
