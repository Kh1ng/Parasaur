import { describe, expect, it } from '@jest/globals';
import { formatDiffCommentsForMessage, formatLineRange, type DiffComment } from './diffComments.js';

describe('formatLineRange', () => {
  it('formats a single line and a range', () => {
    expect(formatLineRange(12, 12)).toBe('L12');
    expect(formatLineRange(12, 18)).toBe('L12-L18');
  });
});

describe('formatDiffCommentsForMessage', () => {
  const base: DiffComment = {
    path: 'src/app.ts',
    side: 'new',
    startLine: 12,
    endLine: 14,
    lines: ['const a = 1;', 'const b = 2;', 'const c = 3;'],
    text: 'rename b to total'
  };

  it('returns an empty string without comments', () => {
    expect(formatDiffCommentsForMessage([])).toBe('');
  });

  it('quotes file, line range, side, lines and comment text', () => {
    const message = formatDiffCommentsForMessage([base]);
    expect(message).toBe(
      [
        'Diff comments (1):',
        '',
        '[1] src/app.ts L12-L14 (new side):',
        '> const a = 1;',
        '> const b = 2;',
        '> const c = 3;',
        'Comment: rename b to total'
      ].join('\n')
    );
  });

  it('marks old-side selections and collapses a single line to L<n>', () => {
    const message = formatDiffCommentsForMessage([{ ...base, side: 'old', startLine: 7, endLine: 7, lines: ['gone'] }]);
    expect(message).toContain('[1] src/app.ts L7 (old side):');
    expect(message).toContain('> gone');
  });

  it('separates multiple comments and numbers them', () => {
    const other: DiffComment = { path: 'README.md', side: 'new', startLine: 1, endLine: 1, lines: ['x'], text: 'second' };
    const message = formatDiffCommentsForMessage([base, other]);
    expect(message).toContain('Diff comments (2):');
    expect(message).toContain('[1] src/app.ts');
    expect(message).toContain('[2] README.md L1');
  });

  it('caps quoted lines with a remaining-count note', () => {
    const lines = Array.from({ length: 45 }, (_, i) => `line ${i + 1}`);
    const message = formatDiffCommentsForMessage([{ ...base, lines }]);
    expect(message).toContain('> line 40');
    expect(message).not.toContain('> line 41\n');
    expect(message).toContain('> … (5 more lines)');
  });

  it('strips control characters and caps comment text', () => {
    const long = 'x'.repeat(5000);
    const message = formatDiffCommentsForMessage([{ ...base, text: `bad\x00text ${long}` }]);
    expect(message).toContain('Comment: bad text ');
    expect(message).not.toContain('\x00');
    expect(message.length).toBeLessThan(2200);
  });

  it('falls back when the comment text is blank', () => {
    const message = formatDiffCommentsForMessage([{ ...base, text: '   ' }]);
    expect(message).toContain('Comment: (no comment text)');
  });
});
