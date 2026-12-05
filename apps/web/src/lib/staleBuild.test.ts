import { reloadForStaleBuild } from './staleBuild.js';

function store(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
}

test('a missing page file reloads the tab once', () => {
  const kept = store();
  let reloads = 0;
  expect(reloadForStaleBuild(1_000_000, () => kept, () => { reloads += 1; })).toBe(true);
  expect(reloads).toBe(1);
  // The file is still missing straight after the reload: the build is broken, not stale.
  expect(reloadForStaleBuild(1_005_000, () => kept, () => { reloads += 1; })).toBe(false);
  expect(reloads).toBe(1);
});

test('a later upgrade reloads again', () => {
  const kept = store();
  let reloads = 0;
  reloadForStaleBuild(1_000_000, () => kept, () => { reloads += 1; });
  expect(reloadForStaleBuild(1_000_000 + 3_600_000, () => kept, () => { reloads += 1; })).toBe(true);
  expect(reloads).toBe(2);
});

test('without storage the tab is left alone', () => {
  let reloads = 0;
  const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => undefined };
  expect(reloadForStaleBuild(1_000_000, () => broken, () => { reloads += 1; })).toBe(false);
  expect(reloads).toBe(0);
});

test('a blocked sessionStorage getter leaves the tab alone', () => {
  let reloaded = false;
  expect(reloadForStaleBuild(1_000_000, () => {
    throw new Error('blocked');
  }, () => { reloaded = true; })).toBe(false);
  expect(reloaded).toBe(false);
});
