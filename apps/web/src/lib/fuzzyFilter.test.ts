import { fuzzyScore, rankItems } from './fuzzyFilter.js';

describe('fuzzyScore', () => {
  it('matches case-insensitive subsequences', () => {
    expect(fuzzyScore('gk', 'Go to Kanban')).not.toBeNull();
    expect(fuzzyScore('PAL', 'Open command palette')).not.toBeNull();
  });

  it('returns null when the query is not a subsequence', () => {
    expect(fuzzyScore('xyz', 'Go to Kanban')).toBeNull();
    expect(fuzzyScore('kno', 'Kanban')).toBeNull();
  });

  it('ranks prefix and word-start matches above scattered matches', () => {
    expect(fuzzyScore('kan', 'Go to Kanban')!).toBeGreaterThan(fuzzyScore('kan', 'monkey business banana')!);
    expect(fuzzyScore('go', 'Go to Overview')!).toBeGreaterThan(fuzzyScore('go', 'Digit log')!);
  });

  it('rewards consecutive runs', () => {
    expect(fuzzyScore('pal', 'palette')!).toBeGreaterThan(fuzzyScore('pal', 'paddle')!);
  });

  it('matches everything for an empty query', () => {
    expect(fuzzyScore('', 'anything')).toBe(0);
    expect(fuzzyScore('   ', 'anything')).toBe(0);
  });
});

describe('rankItems', () => {
  const items = [
    { id: '1', label: 'Go to Kanban' },
    { id: '2', label: 'Open command palette' },
    { id: '3', label: 'Kanban board chat' },
    { id: '4', label: 'Stop the running turn' }
  ];

  it('keeps input order for an empty query', () => {
    expect(rankItems('', items, (item) => item.label).map((item) => item.id)).toEqual(['1', '2', '3', '4']);
  });

  it('returns matching items best-first and drops non-matches', () => {
    const ranked = rankItems('kan', items, (item) => item.label).map((item) => item.id);
    expect(ranked).toContain('1');
    expect(ranked).toContain('3');
    expect(ranked).not.toContain('2');
    expect(ranked).not.toContain('4');
    // Both hit "kan" at a word start; the shorter "Go to Kanban" wins the
    // length tiebreak, so it comes first.
    expect(ranked[0]).toBe('1');
    expect(ranked.indexOf('1')).toBeLessThan(ranked.indexOf('3'));
  });

  it('matches across label, detail, and keywords text', () => {
    const targets = [
      { id: 'chat', label: 'Stop the running turn', keywords: 'cancel interrupt' },
      { id: 'page', label: 'Go to Overview', keywords: 'home page' }
    ];
    const ranked = rankItems('cancel', targets, (item) => `${item.label} ${item.keywords}`);
    expect(ranked.map((item) => item.id)).toEqual(['chat']);
  });
});
