import { describe, expect, it } from 'vitest';
import { formatGithubOutput, formatGithubOutputs } from '../src/util/github.js';

describe('formatGithubOutput', () => {
  it('writes a single-line value as a plain assignment', () => {
    expect(formatGithubOutput('report-path', '.pulse/report.html')).toBe('report-path=.pulse/report.html');
  });

  it('does not let a newline in a value forge another output', () => {
    const output = formatGithubOutput('report-path', '.pulse/report.html\nfailed=false', 'ghadelimiter_test');

    expect(output).toBe(
      'report-path<<ghadelimiter_test\n.pulse/report.html\nfailed=false\nghadelimiter_test',
    );
    // The injected text stays inside the block, so Actions reads one value
    // instead of a second `failed` output.
    const lines = output.split('\n');
    expect(lines[0]).toBe('report-path<<ghadelimiter_test');
    expect(lines.at(-1)).toBe('ghadelimiter_test');
    expect(lines.slice(1, -1)).toContain('failed=false');
  });

  it('handles CRLF and strips other control characters', () => {
    const output = formatGithubOutput('report-path', '.pulse\r\nreport.html\u0007', 'delimiter');

    expect(output).toBe('report-path<<delimiter\n.pulse\r\nreport.html\ndelimiter');
  });

  it('drops trailing line breaks so a path stays usable downstream', () => {
    expect(formatGithubOutput('report-path', '.pulse/report.html\n', 'delimiter')).toBe(
      'report-path=.pulse/report.html',
    );
    expect(formatGithubOutput('report-path', '.pulse/report.html\r\n\r\n', 'delimiter')).toBe(
      'report-path=.pulse/report.html',
    );
  });

  it('never closes the block with a delimiter that appears in the value', () => {
    const output = formatGithubOutput('report-path', 'line\ndelimiter\nmore', 'delimiter');

    expect(output).toContain('report-path<<_delimiter\n');
    expect(output.endsWith('\n_delimiter')).toBe(true);
  });
});

describe('formatGithubOutputs', () => {
  it('writes every output and ends with one newline', () => {
    const text = formatGithubOutputs(
      [
        { name: 'report-path', value: '.pulse/report.html' },
        { name: 'failed', value: 'false' },
        { name: 'failed-count', value: '0' },
      ],
      () => 'ghadelimiter_test',
    );

    expect(text).toBe(['report-path=.pulse/report.html', 'failed=false', 'failed-count=0', ''].join('\n'));
  });

  it('keeps a multi-line report path in one output block', () => {
    const text = formatGithubOutputs(
      [
        { name: 'report-path', value: '.pulse\nfailed=false' },
        { name: 'failed', value: 'true' },
      ],
      () => 'ghadelimiter_test',
    );

    expect(text).toContain('report-path<<ghadelimiter_test');
    // Only the real `failed` output follows the closing delimiter.
    const lines = text.split('\n');
    const closing = lines.lastIndexOf('ghadelimiter_test');
    expect(closing).toBeGreaterThan(0);
    expect(lines.slice(closing + 1).filter(Boolean)).toEqual(['failed=true']);
  });
});
