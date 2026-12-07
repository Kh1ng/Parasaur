import { findTextMatches, highlightParts, searchableMessageText, snippetAround } from '@git-agent-harness/shared';

// The shared matcher is the single boundary for snippet/highlight behaviour;
// it is tested here once (CONTRIBUTING: test the shared rule at its boundary).
describe('chat search snippet/highlight helper', () => {
  test('findTextMatches is case-insensitive, locale-independent and keeps original casing', () => {
    expect(findTextMatches('Fix the FLAKY test, flaky again', 'flaky')).toEqual([
      { index: 8, text: 'FLAKY' },
      { index: 20, text: 'flaky' }
    ]);
    expect(findTextMatches('nothing', '  ')).toEqual([]);
    expect(findTextMatches('', 'x')).toEqual([]);
    // The query is treated literally, never as a pattern.
    expect(findTextMatches('a.b axb', '.')).toEqual([{ index: 1, text: '.' }]);
    // 'i' flag uses Unicode simple case folding: 'İ' (U+0130) does not match
    // 'i', so offsets can never be shifted by an expanding lowercase.
    expect(findTextMatches('İstanbul', 'i')).toEqual([]);
  });

  test('offsets stay in the original text when characters expand under case folding', () => {
    const text = 'İstanbul İİ fix the bug';
    const hits = findTextMatches(text, 'bug');
    expect(hits).toEqual([{ index: text.indexOf('bug'), text: 'bug' }]);
    // highlightParts slices the original string, so the marks are correct.
    expect(highlightParts(text, 'bug')).toEqual([
      { text: 'İstanbul İİ fix the ', match: false },
      { text: 'bug', match: true }
    ]);
  });

  test('NFC normalisation makes composed and decomposed spellings match', () => {
    const decomposed = 'spelling: cafe\u0301 here'; // e + combining acute
    const hits = findTextMatches(decomposed, 'café');
    expect(hits).toEqual([{ index: 10, text: 'cafe\u0301' }]);
    // And the reverse direction.
    expect(findTextMatches('café', 'cafe\u0301')).toEqual([{ index: 0, text: 'café' }]);
  });

  test('maxMatches caps hit collection while scanning', () => {
    expect(findTextMatches('aaaa', 'a', 2)).toEqual([
      { index: 0, text: 'a' },
      { index: 1, text: 'a' }
    ]);
  });

  test('snippetAround trims with ellipses and never splits a surrogate pair', () => {
    const text = `${'a'.repeat(100)}NEEDLE${'b'.repeat(100)}`;
    expect(snippetAround(text, 100, 6, 10)).toBe(`…${'a'.repeat(10)}NEEDLE${'b'.repeat(10)}…`);
    expect(snippetAround('short needle', 6, 6, 60)).toBe('short needle');
    const emoji = `${'x'.repeat(70)}👍 needle 👍${'y'.repeat(70)}`;
    const snippet = snippetAround(emoji, 74, 6, 10);
    expect(snippet).toContain('👍 needle 👍');
    expect(snippet).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  test('highlightParts splits text into plain and matched parts', () => {
    expect(highlightParts('Fix the FLAKY test', 'flaky')).toEqual([
      { text: 'Fix the ', match: false },
      { text: 'FLAKY', match: true },
      { text: ' test', match: false }
    ]);
    expect(highlightParts('no hits', 'zzz')).toEqual([{ text: 'no hits', match: false }]);
  });

  test('searchableMessageText drops markdown link destinations the view does not display', () => {
    expect(searchableMessageText('see [the docs](https://example.test/hidden) for the plan'))
      .toBe('see the docs for the plan');
    expect(searchableMessageText('plain message')).toBe('plain message');
  });
});
