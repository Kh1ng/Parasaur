import { BUILTIN_TOKENS, type CustomTheme } from '../lib/themes.js';
import { storedThemeSelection, STORAGE_ERROR_MESSAGE } from './uiStore.js';

/** The uiStore module, for typing the isolated copy `loadStore` returns. */
type UiStoreModule = typeof import('./uiStore.js');

/** A custom theme as it would come out of storage. */
function storedCustomTheme(): CustomTheme {
  return { id: 'nightfall', label: 'Nightfall', scheme: 'dark', tokens: { ...BUILTIN_TOKENS.dark } };
}

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
  };
}

/** Storage that refuses every write: the quota-full case. */
function fullStorage(initial: Record<string, string> = {}) {
  const base = memoryStorage(initial);
  return { getItem: base.getItem, setItem: () => { throw new Error('QuotaExceededError'); } };
}

type WindowStub = { localStorage: unknown; location: { search: string; href: string } };

function windowWith(storage: unknown): WindowStub {
  return { localStorage: storage, location: { search: '', href: 'http://localhost/' } };
}

/** Load a fresh copy of the store module against a stubbed window, the way
 * the browser would evaluate it at page load. */
function loadStore(windowImpl: WindowStub): UiStoreModule {
  (globalThis as { window?: unknown }).window = windowImpl;
  let module: UiStoreModule | undefined;
  jest.isolateModules(() => {
    module = require('./uiStore.js');
  });
  return module!;
}

describe('storedThemeSelection', () => {
  test('accepts built-in and live custom ids and falls back otherwise', () => {
    const custom = storedCustomTheme();
    expect(storedThemeSelection('gruvbox', [])).toEqual('gruvbox');
    expect(storedThemeSelection('nightfall', [custom])).toEqual('nightfall');
    expect(storedThemeSelection('nightfall', [])).toEqual('dark');
    expect(storedThemeSelection('not-a-theme', [custom])).toEqual('dark');
    expect(storedThemeSelection(null, [custom])).toEqual('dark');
  });
});

describe('uiStore startup and storage failures', () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
    jest.resetModules();
  });

  test('a throwing localStorage getter does not abort startup', () => {
    const blocked = {
      get localStorage(): never { throw new Error('SecurityError'); },
      location: { search: '', href: 'http://localhost/' },
    };
    const store = loadStore(blocked);
    const state = store.useUiStore.getState();
    expect(state.theme).toEqual('dark');
    expect(state.customThemes).toEqual([]);
  });

  test('a persisted custom theme is selected at startup', () => {
    const custom = storedCustomTheme();
    const store = loadStore(windowWith(memoryStorage({
      'gah-theme': 'nightfall',
      'gah-custom-themes': JSON.stringify([custom]),
    })));
    const state = store.useUiStore.getState();
    expect(state.theme).toEqual('nightfall');
    expect(state.customThemes.map((theme) => theme.id)).toEqual(['nightfall']);
  });

  test('a stored selection whose theme was dropped falls back to Dark', () => {
    const store = loadStore(windowWith(memoryStorage({ 'gah-theme': 'ghost' })));
    expect(store.useUiStore.getState().theme).toEqual('dark');
  });

  test('a quota failure on setTheme keeps the store and DOM in step and reports it', () => {
    const store = loadStore(windowWith(fullStorage()));
    const { setTheme } = store.useUiStore.getState();
    expect(() => setTheme('gruvbox')).not.toThrow();
    const state = store.useUiStore.getState();
    // The selection moved even though it could not be persisted.
    expect(state.theme).toEqual('gruvbox');
    expect(state.storageError).toEqual(STORAGE_ERROR_MESSAGE);
  });

  test('a quota failure on saveCustomThemes updates the session and reports it', () => {
    const store = loadStore(windowWith(fullStorage()));
    const { saveCustomThemes } = store.useUiStore.getState();
    expect(() => saveCustomThemes([storedCustomTheme()])).not.toThrow();
    const state = store.useUiStore.getState();
    expect(state.customThemes.map((theme) => theme.id)).toEqual(['nightfall']);
    expect(state.storageError).toEqual(STORAGE_ERROR_MESSAGE);
  });

  test('a quota failure on a preference write reports it without breaking the toggle', () => {
    const store = loadStore(windowWith(fullStorage()));
    const { setNotificationPopups } = store.useUiStore.getState();
    expect(() => setNotificationPopups(false)).not.toThrow();
    expect(store.useUiStore.getState().notificationPopups).toBe(false);
    expect(store.useUiStore.getState().storageError).toEqual(STORAGE_ERROR_MESSAGE);
  });

  test('deleting the applied custom theme reverts to Dark', () => {
    const custom = storedCustomTheme();
    const store = loadStore(windowWith(memoryStorage({
      'gah-theme': 'nightfall',
      'gah-custom-themes': JSON.stringify([custom]),
    })));
    store.useUiStore.getState().saveCustomThemes([]);
    const state = store.useUiStore.getState();
    expect(state.theme).toEqual('dark');
    expect(state.customThemes).toEqual([]);
  });

  test('a refused write clears its error once writes succeed again', () => {
    const storage = {
      failing: true,
      map: new Map<string, string>(),
      getItem(key: string) { return this.map.get(key) ?? null; },
      setItem(key: string, value: string) {
        if (this.failing) throw new Error('QuotaExceededError');
        this.map.set(key, value);
      },
    };
    const store = loadStore(windowWith(storage));
    store.useUiStore.getState().setTheme('gruvbox');
    expect(store.useUiStore.getState().storageError).toEqual(STORAGE_ERROR_MESSAGE);
    storage.failing = false; // the browser frees space
    store.useUiStore.getState().setTheme('light');
    const state = store.useUiStore.getState();
    expect(state.storageError).toBeNull();
    expect(storage.map.get('gah-theme')).toEqual('light');
  });
});
