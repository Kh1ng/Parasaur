/**
 * Small UI-preference store: theme, navigation preferences, and an optional
 * profile override.
 *
 * The WebSocket provider reconnects with the selected profile so live status
 * and provider data follow the same profile as the REST-backed pages.
 *
 * Local storage is an unreliable dependency: the getter can throw (blocked
 * storage), the setter can throw (quota full), and it can refuse one key
 * while accepting another. Every access goes through a guard, failures are
 * tracked per key (a success elsewhere must not hide them), a selection is
 * never persisted while its theme definition is session-only, and a theme
 * below the readability floor cannot be selected at all.
 */
import { create } from 'zustand';
import { readNavigation, updateNavigation } from '../lib/navigationState.js';
import { applyThemeSelection, DEFAULT_THEME, isTheme, type CustomTheme, type Theme } from '../lib/themes.js';
import { contrastFloorViolations, readCustomThemes, sanitizeCustomThemes, writeCustomThemes } from '../lib/customThemes.js';
import { loadShortcutRemaps, SHORTCUTS_STORAGE_KEY, type ChatCommandKind } from '../lib/commands.js';

export type { Theme } from '../lib/themes.js';

/** Per-user shortcut remaps, persisted like the other `gah-*` localStorage
 * settings; loaded through the registry's validating loader. */
function persistShortcutRemaps(remaps: Record<string, string | null>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SHORTCUTS_STORAGE_KEY, JSON.stringify(remaps));
  } catch {
    // Storage unavailable: remaps simply do not survive reload.
  }
}

/** A theme selection: a built-in theme id or a custom theme's id. Validated
 * at runtime (`setTheme`), because custom ids are user data, not literals. */
export type ThemeSelection = string;

/** The store module's shape, for tests that load an isolated copy. */
export type UiStoreModule = typeof import('./uiStore.js');

const THEME_KEY = 'gah-theme';
const CUSTOM_THEMES_KEY = 'gah-custom-themes';
const NOTIFICATION_POPUPS_KEY = 'gah-notification-popups';

/** Per-storage-key failure messages, shown by the settings that own them. */
export const STORAGE_MESSAGES: Record<string, string> = {
  [THEME_KEY]: 'The theme choice could not be saved (this browser blocked storage or the quota is full); it applies for this session only.',
  [CUSTOM_THEMES_KEY]: 'Custom themes could not be saved (this browser blocked storage or the quota is full); they apply for this session only.',
  [NOTIFICATION_POPUPS_KEY]: 'The preference could not be saved (this browser blocked storage or the quota is full); it applies for this session only.',
};

/** The selection is deliberately not persisted: its definition is
 * session-only, so persisting would leave a dangling id behind on reload. */
export const SESSION_SELECTION_MESSAGE =
  'The selection is session-only: its theme definition could not be saved, so the selection is not persisted either.';

/** Local storage, or null when the browser blocks it. The getter itself can throw. */
function localStorageOrNull(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function safeGetItem(storage: Storage | null, key: string): string | null {
  if (storage === null) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function withStorageError(errors: Record<string, string>, key: string, message: string | null): Record<string, string> {
  const next = { ...errors };
  if (message === null) delete next[key];
  else next[key] = message;
  return next;
}

/** Resolve a persisted selection before first paint. Missing or unreadable
 * custom themes fall back to the default. */
export function storedThemeSelection(stored: string | null, customThemes: readonly CustomTheme[]): ThemeSelection {
  if (stored === null) return DEFAULT_THEME;
  if (isTheme(stored)) return stored;
  const custom = customThemes.find((theme) => theme.id === stored);
  if (custom && contrastFloorViolations(custom.tokens).length === 0) return stored;
  return DEFAULT_THEME;
}
interface UiStoreState {
  theme: ThemeSelection;
  /** User-defined themes, persisted in localStorage like the theme choice. */
  customThemes: CustomTheme[];
  /** Validate and persist the list, then apply the selected theme's latest
   * colors. Revert to Dark if that theme was removed or became unreadable.
   * Record storage failures per key and persist a pending selection once its
   * definition is durably saved. */
  saveCustomThemes: (themes: CustomTheme[]) => void;
  /** Per-storage-key write failures. A success on one key never clears another. */
  storageErrors: Record<string, string>;
  /** Why the last selection was refused (below the readability floor). */
  themeError: string | null;
  profileOverride: string | null;
  /** Pop a new notification open under the bell for a few seconds. */
  notificationPopups: boolean;
  setNotificationPopups: (enabled: boolean) => void;
  setTheme: (theme: ThemeSelection) => void;
  setProfileOverride: (profile: string | null) => void;
  /** The project switcher asked for a form another view owns: the chat's project rail import, or the Profile sidebar's add. */
  pendingAction: 'import' | 'create' | null;
  requestAction: (action: 'import' | 'create' | null) => void;
  /** A page opened a conversation. A chat already on screen only reads the URL
   * when it mounts, so it takes this instead and clears it. The optional
   * message (the GitLab panel's context actions, #1593) is sent as the
   * conversation's first turn once its history has loaded. */
  chatRequest: { profile: string; sessionId: string; message?: string } | null;
  /** Switch to `profile` and show `sessionId` in the chat; the caller then navigates to it. */
  openChatSession: (profile: string, sessionId: string, message?: string) => void;
  clearChatRequest: () => void;
  /** Shortcut remaps keyed by command id (see lib/commands.ts); null unassigns. */
  shortcutRemaps: Record<string, string | null>;
  setShortcutBinding: (id: string, combo: string | null) => void;
  /** Apply several remaps in one update and one persist (an Overwrite assigns
   * the new owner and clears the conflicting ones together). */
  setShortcutBindings: (updates: Record<string, string | null>) => void;
  /** Drop one remap so the command falls back to its default binding. */
  clearShortcutBinding: (id: string) => void;
  resetShortcuts: () => void;
  /** The shortcuts help view (opened from the `shortcuts.help` command or Settings). */
  shortcutsHelpOpen: boolean;
  setShortcutsHelpOpen: (open: boolean) => void;
  /** A command the app shell forwards into the mounted chat page. Exactly one
   * chat page may claim it (`claimChatCommand`), so a second mounted chat
   * (the GitLab embed view) cannot run the same command twice. */
  chatCommand: { kind: ChatCommandKind; claimed: boolean; /** The project the command was issued for; a chat page on another profile drops it. */ profile: string } | null;
  issueChatCommand: (kind: ChatCommandKind, profile: string) => void;
  /** Atomically mark the pending command claimed; true for the first caller only. */
  claimChatCommand: () => boolean;
  clearChatCommand: () => void;
  /** Whether the chat page currently has a turn in flight; feeds the
   * `chat.stop` command's `when` condition. */
  chatTurnRunning: boolean;
  setChatTurnRunning: (running: boolean) => void;
}

/** Read the persisted preferences once, before the store exists. */
const startingStorage = localStorageOrNull();
const startingCustomThemes = startingStorage === null ? [] : readCustomThemes(startingStorage);

export const useUiStore = create<UiStoreState>((set, get) => {
  /** Try to persist one key; a refused write is recorded for that key only
   * and cleared by a later successful write to the same key. */
  const writeStorage = (key: string, write: () => void): void => {
    try {
      write();
      if (get().storageErrors[key] !== undefined) {
        set({ storageErrors: withStorageError(get().storageErrors, key, null) });
      }
    } catch {
      set({ storageErrors: withStorageError(get().storageErrors, key, STORAGE_MESSAGES[key]) });
    }
  };
  return {
    theme: storedThemeSelection(safeGetItem(startingStorage, THEME_KEY), startingCustomThemes),
    customThemes: startingCustomThemes,
    storageErrors: {},
    themeError: null,
    saveCustomThemes: (themes) => {
      const storage = localStorageOrNull();
      const result = storage === null
        ? { themes: sanitizeCustomThemes(themes), persisted: false }
        : writeCustomThemes(storage, themes);
      set({
        customThemes: result.themes,
        storageErrors: withStorageError(get().storageErrors, CUSTOM_THEMES_KEY, result.persisted ? null : STORAGE_MESSAGES[CUSTOM_THEMES_KEY]),
      });
      const { theme } = get();
      if (isTheme(theme)) return;
      const updated = result.themes.find((entry) => entry.id === theme);
      if (!updated) {
        get().setTheme(DEFAULT_THEME);
        return;
      }
      const violations = contrastFloorViolations(updated.tokens);
      if (violations.length > 0) {
        get().setTheme(DEFAULT_THEME);
        set({ themeError: `Reverted to Dark after editing "${updated.label}": ${violations.join(' ')}` });
        return;
      }
      applyThemeSelection(theme, result.themes);
      // The definition is durably stored now, so a session-only selection
      // can be persisted at last.
      if (result.persisted && storage !== null) {
        writeStorage(THEME_KEY, () => storage.setItem(THEME_KEY, theme));
      }
    },
    profileOverride: typeof window === 'undefined' ? null : readNavigation().profile,
    notificationPopups: safeGetItem(startingStorage, NOTIFICATION_POPUPS_KEY) !== 'false',
    setNotificationPopups: (notificationPopups) => {
      if (typeof window !== 'undefined') {
        writeStorage(NOTIFICATION_POPUPS_KEY, () => window.localStorage.setItem(NOTIFICATION_POPUPS_KEY, String(notificationPopups)));
      }
      set({ notificationPopups });
    },
    setTheme: (theme) => {
      const { customThemes, storageErrors } = get();
      const custom = customThemes.find((entry) => entry.id === theme);
      if (!custom && !isTheme(theme)) return;
      // A theme below the readability floor is never applied or persisted:
      // it cannot take over the app and survive reload.
      if (custom) {
        const violations = contrastFloorViolations(custom.tokens);
        if (violations.length > 0) {
          set({ themeError: `Refused to select "${custom.label}": ${violations.join(' ')}` });
          return;
        }
      }
      applyThemeSelection(theme, customThemes);
      const next: Partial<UiStoreState> = { theme, themeError: null };
      if (typeof window !== 'undefined') {
        if (custom && storageErrors[CUSTOM_THEMES_KEY] !== undefined) {
          // The definition is session-only; keep the selection session-only
          // too, so a reload never sees a dangling id.
          next.storageErrors = withStorageError(storageErrors, THEME_KEY, SESSION_SELECTION_MESSAGE);
        } else {
          writeStorage(THEME_KEY, () => window.localStorage.setItem(THEME_KEY, theme));
        }
      }
      set(next);
    },
    setProfileOverride: (profile) => set({ profileOverride: profile }),
    pendingAction: null,
    requestAction: (pendingAction) => set({ pendingAction }),
    chatRequest: null,
    openChatSession: (profile, sessionId, message) => {
      updateNavigation({ profile, chat: sessionId, epic: null, map: null });
      // One update, so the chat sees the new profile and the session in the same render.
      set({ profileOverride: profile, chatRequest: { profile, sessionId, ...(message ? { message } : {}) } });
    },
    clearChatRequest: () => set({ chatRequest: null }),
    shortcutRemaps: loadShortcutRemaps(startingStorage === null ? null : (key) => safeGetItem(startingStorage, key)),
    setShortcutBinding: (id, combo) => set((state) => {
      const shortcutRemaps = { ...state.shortcutRemaps, [id]: combo };
      persistShortcutRemaps(shortcutRemaps);
      return { shortcutRemaps };
    }),
    setShortcutBindings: (updates) => set((state) => {
      const shortcutRemaps = { ...state.shortcutRemaps, ...updates };
      persistShortcutRemaps(shortcutRemaps);
      return { shortcutRemaps };
    }),
    clearShortcutBinding: (id) => set((state) => {
      if (!Object.prototype.hasOwnProperty.call(state.shortcutRemaps, id)) return state;
      const shortcutRemaps = { ...state.shortcutRemaps };
      delete shortcutRemaps[id];
      persistShortcutRemaps(shortcutRemaps);
      return { shortcutRemaps };
    }),
    resetShortcuts: () => {
      persistShortcutRemaps({});
      set({ shortcutRemaps: {} });
    },
    shortcutsHelpOpen: false,
    setShortcutsHelpOpen: (shortcutsHelpOpen) => set({ shortcutsHelpOpen }),
    chatCommand: null,
    issueChatCommand: (kind, profile) => set({ chatCommand: { kind, claimed: false, profile } }),
    claimChatCommand: () => {
      const current = get().chatCommand;
      if (!current || current.claimed) return false;
      set({ chatCommand: { ...current, claimed: true } });
      return true;
    },
    clearChatCommand: () => set({ chatCommand: null }),
    chatTurnRunning: false,
    setChatTurnRunning: (chatTurnRunning) => set({ chatTurnRunning })
  };
});

// Apply the persisted selection (built-in or custom) before first paint: the
// dashboard entry imports this module before its first render. This is the
// boot application main.tsx used to perform inline; living next to the state
// it resolves, it is also what startup tests can assert without a click.
if (typeof document !== 'undefined') {
  const { theme, customThemes } = useUiStore.getState();
  applyThemeSelection(theme, customThemes);
}
