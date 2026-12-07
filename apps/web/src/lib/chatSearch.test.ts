import { findTextMatches, highlightParts, snippetAround } from '@git-agent-harness/shared';

describe('chat search snippet/highlight helper', () => {
  test('findTextMatches is case-insensitive and keeps original casing', () => {
    expect(findTextMatches('Fix the FLAKY test, flaky again', 'flaky')).toEqual([
      { index: 8, text: 'FLAKY' },
      { index: 20, text: 'flaky' }
    ]);
    expect(findTextMatches('nothing', '  ')).toEqual([]);
    expect(findTextMatches('', 'x')).toEqual([]);
  });

  test('snippetAround trims with ellipses only where the window cuts', () => {
    const text = `${'a'.repeat(100)}NEEDLE${'b'.repeat(100)}`;
    expect(snippetAround(text, 100, 6, 10)).toBe(`…${'a'.repeat(10)}NEEDLE${'b'.repeat(10)}…`);
    expect(snippetAround('short needle', 6, 6, 60)).toBe('short needle');
  });

  test('highlightParts marks every match and treats the query literally', () => {
    expect(highlightParts('Fix the FLAKY test', 'flaky')).toEqual([
      { text: 'Fix the ', match: false },
      { text: 'FLAKY', match: true },
      { text: ' test', match: false }
    ]);
    expect(highlightParts('a.b axb', '.')).toEqual([
      { text: 'a', match: false },
      { text: '.', match: true },
      { text: 'b axb', match: false }
    ]);
    expect(highlightParts('no hits', 'zzz')).toEqual([{ text: 'no hits', match: false }]);
  });
});
