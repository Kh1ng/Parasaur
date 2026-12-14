import { BUILTIN_TOKENS, type CustomTheme } from '../lib/themes.js';
import { contrastFloorViolations } from '../lib/customThemes.js';
import { storedThemeSelection, useUiStore, type UiStoreModule } from './uiStore.js';

describe('chat command queue', () => {
  it('carries the profile it was issued for and exactly one claim wins', () => {
    const store = useUiStore.getState();
    store.issueChatCommand('nextChat', 'proj-a');
    expect(useUiStore.getState().chatCommand).toEqual({ kind: 'nextChat', claimed: false, profile: 'proj-a' });
    expect(useUiStore.getState().claimChatCommand()).toBe(true);
    expect(useUiStore.getState().claimChatCommand()).toBe(false);
    expect(useUiStore.getState().chatCommand?.claimed).toBe(true);
    useUiStore.getState().clearChatCommand();
    expect(useUiStore.getState().chatCommand).toBeNull();
  });

  it('issues a fresh unclaimed command each time', () => {
    useUiStore.getState().issueChatCommand('stopTurn', 'proj-b');
    expect(useUiStore.getState().chatCommand).toEqual({ kind: 'stopTurn', claimed: false, profile: 'proj-b' });
    useUiStore.getState().clearChatCommand();
  });
});

describe('shortcut remap updates', () => {
  it('applies a batch of updates in one persist', () => {
    useUiStore.getState().setShortcutBindings({ 'chat.new': 'mod+k', 'palette.open': null });
    expect(useUiStore.getState().shortcutRemaps['chat.new']).toBe('mod+k');
    expect(useUiStore.getState().shortcutRemaps['palette.open']).toBeNull();
    useUiStore.getState().resetShortcuts();
    expect(useUiStore.getState().shortcutRemaps).toEqual({});
  });
});

/** The storage keys the store owns; mirror of src/lib/customThemes.ts. */
const THEME_KEY = 'gah-theme';
const CUSTOM_THEMES_KEY = 'gah-custom-themes';

/** A custom theme as it would come out of storage. */
function storedCustomTheme(id = 'nightfall', label = 'Nightfall'): CustomTheme {
  return { id, label, scheme: 'dark', tokens: { ...BUILTIN_TOKENS.dark, 'surface-page': '29 32 33' } };
}

/** A theme that fails the readability floor on all three checked pairs. */
function unreadableTheme(): CustomTheme {
  return {
    id: 'whiteout', label: 'Whiteout', scheme: 'dark',
    tokens: { ...BUILTIN_TOKENS.dark, 'surface-page': '255 255 255', 'surface-card': '255 255 255', 'accent-fill': '255 255 255' },
  };
}

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
  };
}

/** Storage that refuses writes to specific keys: the quota-full case. */
function selectiveStorage(reject: string[], initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  const rejected = new Set(reject);
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (rejected.has(key)) throw new Error('QuotaExceededError');
      map.set(key, value);
    },
    allow: () => rejected.clear(),
  };
}

type WindowStub = { localStorage: unknown; location: { search: string; href: string } };

function windowWith(storage: unknown): WindowStub {
  return { localStorage: storage, location: { search: '', href: 'http://localhost/' } };
}

/** A minimal document that records what the theme code does to the root. */
function documentStub(): { attributes: [string, string][]; properties: [string, string][] } {
  const attributes: [string, string][] = [];
  const properties: [string, string][] = [];
  (globalThis as { document?: unknown }).document = {
    documentElement: {
      style: {
        setProperty: (name: string, value: string) => { properties.push([name, value]); },
        removeProperty: (name: string) => { properties.push([name, `«removed ${name}»`]); },
      },
      setAttribute: (name: string, value: string) => { attributes.push([name, value]); },
    },
    querySelector: () => null,
  };
  return { attributes, properties };
}

/** Load a fresh copy of the store module against stubbed globals, the way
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
    delete (globalThis as { document?: unknown }).document;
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
    expect(state.storageErrors).toEqual({});
  });

  test('a persisted custom theme is selected at startup and applied before first paint', () => {
    const seen = documentStub();
    const custom = storedCustomTheme();
    const store = loadStore(windowWith(memoryStorage({
      [THEME_KEY]: 'nightfall',
      [CUSTOM_THEMES_KEY]: JSON.stringify([custom]),
    })));
    const state = store.useUiStore.getState();
    expect(state.theme).toEqual('nightfall');
    expect(state.customThemes.map((theme) => theme.id)).toEqual(['nightfall']);
    // The boot application (what main.tsx used to do inline) is on the
    // document as soon as the module has loaded.
    expect(seen.attributes).toContainEqual(['data-theme', 'nightfall']);
    expect(seen.attributes).toContainEqual(['data-scheme', 'dark']);
    expect(seen.properties).toContainEqual(['--surface-page', '29 32 33']);
  });

  test('a stored selection whose theme was dropped falls back to Dark, applied', () => {
    const seen = documentStub();
    const store = loadStore(windowWith(memoryStorage({ [THEME_KEY]: 'ghost' })));
    expect(store.useUiStore.getState().theme).toEqual('dark');
    expect(seen.attributes).toContainEqual(['data-theme', 'dark']);
  });

  test('a stored custom theme below the readability floor falls back to Dark before first paint', () => {
    const seen = documentStub();
    const custom = unreadableTheme();
    const store = loadStore(windowWith(memoryStorage({
      [THEME_KEY]: custom.id,
      [CUSTOM_THEMES_KEY]: JSON.stringify([custom]),
    })));
    const state = store.useUiStore.getState();
    expect(state.customThemes).toEqual([custom]);
    expect(state.theme).toEqual('dark');
    expect(seen.attributes).toContainEqual(['data-theme', 'dark']);
    expect(seen.properties).not.toContainEqual(['--surface-page', '255 255 255']);
  });

  test('saving an unreadable edit to the active custom theme reverts to Dark through reload', () => {
    const seen = documentStub();
    const custom = storedCustomTheme();
    const storage = memoryStorage({
      [THEME_KEY]: custom.id,
      [CUSTOM_THEMES_KEY]: JSON.stringify([custom]),
    });
    const windowImpl = windowWith(storage);
    const { useUiStore } = loadStore(windowImpl);
    const edited = { ...custom, tokens: unreadableTheme().tokens };
    useUiStore.getState().saveCustomThemes([edited]);

    expect(useUiStore.getState().theme).toEqual('dark');
    expect(useUiStore.getState().themeError).toContain(contrastFloorViolations(edited.tokens)[0]);
    expect(seen.attributes.slice(-2)).toContainEqual(['data-theme', 'dark']);
    expect(seen.properties).toContainEqual(['--surface-page', '«removed --surface-page»']);
    expect(storage.getItem(THEME_KEY)).toEqual('dark');
    expect(loadStore(windowImpl).useUiStore.getState().theme).toEqual('dark');
  });

  test('saving a readable edit to the active custom theme updates the live CSS', () => {
    const seen = documentStub();
    const custom = storedCustomTheme();
    const { useUiStore } = loadStore(windowWith(memoryStorage({
      [THEME_KEY]: custom.id,
      [CUSTOM_THEMES_KEY]: JSON.stringify([custom]),
    })));
    useUiStore.getState().saveCustomThemes([
      { ...custom, tokens: { ...custom.tokens, 'surface-page': '20 24 28' } },
    ]);

    expect(useUiStore.getState().theme).toEqual(custom.id);
    expect(seen.properties.filter(([name]) => name === '--surface-page').pop())
      .toEqual(['--surface-page', '20 24 28']);
  });

  test('refuses to select a theme below the readability floor, with the reason', () => {
    const storage = memoryStorage();
    const store = loadStore(windowWith(storage));
    const { saveCustomThemes } = store.useUiStore.getState();
    saveCustomThemes([storedCustomTheme(), unreadableTheme()]);
    const { setTheme } = store.useUiStore.getState();
    setTheme('whiteout');
    let state = store.useUiStore.getState();
    // The selection did not move and was not persisted.
    expect(state.theme).toEqual('dark');
    expect(storage.map.has(THEME_KEY)).toBe(false);
    expect(state.themeError).toContain('Refused to select');
    expect(state.themeError).toContain(contrastFloorViolations(unreadableTheme().tokens)[0]);
    // A readable theme still selects and clears the refusal.
    setTheme('nightfall');
    state = store.useUiStore.getState();
    expect(state.theme).toEqual('nightfall');
    expect(state.themeError).toBeNull();
  });

  test('a quota failure on setTheme keeps the store and DOM in step and reports per key', () => {
    const storage = selectiveStorage([THEME_KEY]);
    const store = loadStore(windowWith(storage));
    const { setTheme } = store.useUiStore.getState();
    expect(() => setTheme('gruvbox')).not.toThrow();
    const state = store.useUiStore.getState();
    expect(state.theme).toEqual('gruvbox');
    expect(state.storageErrors[THEME_KEY]).toContain('session only');
    // The refused write is not stored.
    expect(storage.map.has(THEME_KEY)).toBe(false);
  });

  test('a quota failure on the custom-themes key is not cleared by another key succeeding', () => {
    const storage = selectiveStorage([CUSTOM_THEMES_KEY]);
    const store = loadStore(windowWith(storage));
    const { saveCustomThemes, setNotificationPopups } = store.useUiStore.getState();
    saveCustomThemes([storedCustomTheme()]);
    expect(store.useUiStore.getState().storageErrors[CUSTOM_THEMES_KEY]).toContain('session only');
    // A successful write to a different key must not hide the customs failure.
    expect(() => setNotificationPopups(false)).not.toThrow();
    expect(store.useUiStore.getState().storageErrors[CUSTOM_THEMES_KEY]).toContain('session only');
    expect(store.useUiStore.getState().storageErrors['gah-notification-popups']).toBeUndefined();
  });

  test('a session-only definition does not get a persisted selection', () => {
    const storage = selectiveStorage([CUSTOM_THEMES_KEY]);
    const store = loadStore(windowWith(storage));
    const { saveCustomThemes, setTheme } = store.useUiStore.getState();
    saveCustomThemes([storedCustomTheme()]);
    setTheme('nightfall');
    const state = store.useUiStore.getState();
    // Selected for this session, but the dangling id is not persisted.
    expect(state.theme).toEqual('nightfall');
    expect(storage.map.has(THEME_KEY)).toBe(false);
    expect(state.storageErrors[THEME_KEY]).toContain('session-only');
  });

  test('a later successful definition save persists the pending selection', () => {
    const storage = selectiveStorage([CUSTOM_THEMES_KEY]);
    const store = loadStore(windowWith(storage));
    const { saveCustomThemes, setTheme } = store.useUiStore.getState();
    saveCustomThemes([storedCustomTheme()]);
    setTheme('nightfall');
    expect(storage.map.has(THEME_KEY)).toBe(false);
    // The browser frees space; saving again persists both records.
    storage.allow();
    saveCustomThemes([storedCustomTheme()]);
    const state = store.useUiStore.getState();
    expect(state.storageErrors[CUSTOM_THEMES_KEY]).toBeUndefined();
    expect(state.storageErrors[THEME_KEY]).toBeUndefined();
    expect(storage.map.get(THEME_KEY)).toEqual('nightfall');
  });

  test('deleting the applied custom theme reverts to Dark', () => {
    const custom = storedCustomTheme();
    const store = loadStore(windowWith(memoryStorage({
      [THEME_KEY]: 'nightfall',
      [CUSTOM_THEMES_KEY]: JSON.stringify([custom]),
    })));
    store.useUiStore.getState().saveCustomThemes([]);
    const state = store.useUiStore.getState();
    expect(state.theme).toEqual('dark');
    expect(state.customThemes).toEqual([]);
  });

  test('a refused write clears its own key once writes succeed again', () => {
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
    expect(store.useUiStore.getState().storageErrors[THEME_KEY]).toContain('session only');
    storage.failing = false; // the browser frees space
    store.useUiStore.getState().setTheme('light');
    const state = store.useUiStore.getState();
    expect(state.storageErrors[THEME_KEY]).toBeUndefined();
    expect(storage.map.get(THEME_KEY)).toEqual('light');
  });
});
