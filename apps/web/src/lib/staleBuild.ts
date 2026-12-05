/**
 * A tab left open across an upgrade still runs the old build. The first page it opens after
 * that asks for a file the server no longer has, and the page stays empty. A reload gets the
 * new build, so do that once. If the file is still missing straight after a reload, the
 * build itself is broken: do not reload again.
 */
const RELOADED_AT_KEY = 'parasaur.staleBuild.reloadedAt';
const RETRY_AFTER_MS = 60_000;

type Store = Pick<Storage, 'getItem' | 'setItem'>;

/** Returns true when it reloaded the page. */
export function reloadForStaleBuild(now: number, getStore: () => Store, reload: () => void): boolean {
  try {
    const store = getStore();
    const last = Number(store.getItem(RELOADED_AT_KEY) ?? 0);
    if (now - last < RETRY_AFTER_MS) return false;
    store.setItem(RELOADED_AT_KEY, String(now));
  } catch {
    // With no storage there is no way to tell a second failure from the first.
    return false;
  }
  reload();
  return true;
}

/** Vite sends this event when a page's file fails to load. */
export function installStaleBuildReload(): void {
  window.addEventListener('vite:preloadError', (event) => {
    if (reloadForStaleBuild(Date.now(), () => window.sessionStorage, () => window.location.reload())) event.preventDefault();
  });
}
