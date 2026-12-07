/**
 * Fuzzy filter for the command palette: case-insensitive subsequence match
 * with scoring that rewards prefix hits, word starts, and consecutive runs, so
 * `gc` ranks "Go to Kanban" above a scattered match. Pure and testable.
 */

/** Match score, or null when the query is not a subsequence of the text. */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const t = text.toLowerCase();
  let score = 0;
  let qi = 0;
  let lastMatch = -2;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      const wordStart = ti === 0 || t[ti - 1] === ' ' || t[ti - 1] === '-' || t[ti - 1] === '/';
      score += 1 + (wordStart ? 3 : 0) + (lastMatch === ti - 1 ? 2 : 0);
      lastMatch = ti;
      qi++;
    }
  }
  return qi === q.length ? score - t.length * 0.01 : null;
}

/** Items matching the query, best first. An empty query keeps the input order. */
export function rankItems<T>(query: string, items: T[], getText: (item: T) => string): T[] {
  if (!query.trim()) return items;
  return items
    .map((item) => ({ item, score: fuzzyScore(query, getText(item)) }))
    .filter((entry): entry is { item: T; score: number } => entry.score !== null)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.item);
}
