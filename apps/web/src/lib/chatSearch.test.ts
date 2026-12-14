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

  test('matches map back to whole grapheme clusters (multi-mark and Hangul)', () => {
    // Multi combining marks: ệ = e + dot below + circumflex (canonically ordered).
    expect(findTextMatches('\u1ec7 x', 'e\u0323\u0302')).toEqual([{ index: 0, text: '\u1ec7' }]);
    expect(findTextMatches('e\u0323\u0302 x', '\u1ec7')).toEqual([{ index: 0, text: 'e\u0323\u0302' }]);
    // Decomposed Hangul jamo match the composed syllable and vice versa.
    expect(findTextMatches('\uac00', '\u1100\u1161')).toEqual([{ index: 0, text: '\uac00' }]);
    expect(findTextMatches('\u1100\u1161', '\uac00')).toEqual([{ index: 0, text: '\u1100\u1161' }]);
    // The highlight slices whole source clusters too.
    expect(highlightParts('\u1ec7 here', 'e\u0323\u0302')).toEqual([
      { text: '\u1ec7', match: true },
      { text: ' here', match: false }
    ]);
  });

  test('maxMatches caps hit collection while scanning', () => {
    expect(findTextMatches('aaaa', 'a', 2)).toEqual([
      { index: 0, text: 'a' },
      { index: 1, text: 'a' }
    ]);
  });

  test('matches use whole NFC clusters and highlight each source range once', () => {
    expect(findTextMatches('\u1ea1\u0301', '\u1ea1')).toEqual([{ index: 0, text: '\u1ea1\u0301' }]);
    const family = '👩‍👩‍👧‍👦';
    expect(findTextMatches(family, '👩')).toEqual([{ index: 0, text: family }]);
    expect(highlightParts(family + '!', '👩')).toEqual([
      { text: family, match: true },
      { text: '!', match: false }
    ]);
  });

  test('only link syntax is unwrapped, leaving literal brackets searchable', () => {
    const literal = '[cancelled] [error] [permission requested] items[0]';
    expect(searchableMessageText(literal)).toBe(literal);
    expect(searchableMessageText('[literal][missing]')).toBe('[literal][missing]');
  });

  test.each([
    ['unclosed brackets', '['.repeat(50_000) + 'a'],
    ['unclosed emphasis', '**a '.repeat(25_000)]
  ])('extracts searchable text with %s in under 50 ms', (_, text) => {
    const start = performance.now();
    const result = searchableMessageText(text);
    const elapsed = performance.now() - start;
    expect(result).toBe(text);
    expect(elapsed).toBeLessThan(50);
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

  test('searchableMessageText drops markdown the view does not display', () => {
    expect(searchableMessageText('see [the docs](https://example.test/hidden) for the plan'))
      .toBe('see the docs for the plan');
    // Reference-style link: the label renders, the destination and the
    // definition line do not.
    expect(searchableMessageText('see [the docs][d] now\n\n[d]: https://example.test/hidden "Docs"'))
      .toBe('see the docs now\n');
    expect(findTextMatches(searchableMessageText('see [the docs][d] now\n\n[d]: https://example.test/hidden-destination "Docs"'), 'hidden-destination'))
      .toEqual([]);
    expect(findTextMatches(searchableMessageText('see [the docs][d] now\n\n[d]: https://example.test/x "Docs"'), 'the docs'))
      .toEqual([{ index: 4, text: 'the docs' }]);
    // HTML entities decode to the rendered character: '&amp;' renders as '&'.
    expect(searchableMessageText('fish &amp; chips &#9731;')).toBe('fish & chips ☃');
    expect(findTextMatches(searchableMessageText('a &amp; b'), 'amp')).toEqual([]);
    expect(findTextMatches(searchableMessageText('a &amp; b'), '&')).toEqual([{ index: 2, text: '&' }]);
    // Emphasis markers are markup: a phrase spanning them stays searchable,
    // and snake_case underscores are content, not markup.
    expect(searchableMessageText('**bold** plain')).toBe('bold plain');
    expect(findTextMatches(searchableMessageText('**bold** plain'), 'bold plain')).toEqual([{ index: 0, text: 'bold plain' }]);
    expect(searchableMessageText('a *b* c _d_ e ~~f~~ g')).toBe('a b c d e f g');
    expect(searchableMessageText('foo_bar_baz stays')).toBe('foo_bar_baz stays');
    expect(searchableMessageText('__foo_bar__ and **bold with *italic* text**')).toBe('foo_bar and bold with italic text');
    // Code fence lines (with their info string) do not render.
    expect(searchableMessageText('```js\nconst x = 1;\n```')).toBe('\nconst x = 1;\n');
    expect(searchableMessageText('plain message')).toBe('plain message');
  });
});
