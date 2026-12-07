/**
 * Small UI-preference store: theme, navigation preferences, and an optional
 * profile override.
 *
 * The WebSocket provider reconnects with the selected profile so live status
 * and provider data follow the same profile as the REST-backed pages.
 *
 * Local storage is an unreliable dependency: the getter can throw (blocked
 * storage), the setter can throw (quota full), and none of it may agree with
 * what the store holds. Every access goes through a guard, the store and the
 * DOM never fall out of step, and a refused write surfaces as `storageError`
 * instead of an exception.
 */
import { create } from 'zustand';
import { readNavigation, updateNavigation } from '../lib/navigationState.js';
import { applyThemeSelection, DEFAULT_THEME, isTheme, type CustomTheme, type Theme } from '../lib/themes.js';
import { readCustomThemes, sanitizeCustomThemes, writeCustomThemes } from '../lib/customThemes.js';

export type { Theme } from '../lib/themes.js';

/** A theme selection: a built-in theme id or a custom theme's id. Validated
 * at runtime (`setTheme`), because custom ids are user data, not literals. */
export type ThemeSelection = string;

export const STORAGE_ERROR_MESSAGE =
  'This browser refused to save the change (storage is full or blocked). It applies for this session only.';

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

/** Resolve a persisted selection: a valid built-in id, a live custom id, or
 * the default. A stored custom id whose theme did not survive validation
 * falls back to a built-in theme, so corrupt storage never breaks startup.
 * This is the resolution main.tsx applies before first paint. */
export function storedThemeSelection(stored: string | null, customThemes: readonly CustomTheme[]): ThemeSelection {
  if (stored === null) return DEFAULT_THEME;
  if (isTheme(stored) || customThemes.some((theme) => theme.id === stored)) return stored;
  return DEFAULT_THEME;
}

interface UiStoreState {
  theme: ThemeSelection;
  /** User-defined themes, persisted in localStorage like the theme choice. */
  customThemes: CustomTheme[];
  /** Validate and persist the list, reverting to Dark if the applied theme
   * was removed. Sets `storageError` when the write is refused. */
  saveCustomThemes: (themes: CustomTheme[]) => void;
  /** Non-null when a write was refused: the change applies for this session only. */
  storageError: string | null;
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
}

/** Read the persisted preferences once, before the store exists. */
const startingStorage = localStorageOrNull();
const startingCustomThemes = startingStorage === null ? [] : readCustomThemes(startingStorage);

export const useUiStore = create<UiStoreState>((set, get) => {
  /** Try to persist; a refused write becomes a message, never an exception. */
  const writeStorage = (write: () => void): void => {
    try {
      write();
      if (get().storageError !== null) set({ storageError: null });
    } catch {
      set({ storageError: STORAGE_ERROR_MESSAGE });
    }
  };
  return {
    theme: storedThemeSelection(safeGetItem(startingStorage, 'gah-theme'), startingCustomThemes),
    customThemes: startingCustomThemes,
    storageError: null,
    saveCustomThemes: (themes) => {
      const storage = localStorageOrNull();
      const result = storage === null
        ? { themes: sanitizeCustomThemes(themes), persisted: false }
        : writeCustomThemes(storage, themes);
      set({ customThemes: result.themes, storageError: result.persisted ? null : STORAGE_ERROR_MESSAGE });
      const { theme } = get();
      if (!isTheme(theme) && !result.themes.some((entry) => entry.id === theme)) {
        get().setTheme(DEFAULT_THEME);
      }
    },
    profileOverride: typeof window === 'undefined' ? null : readNavigation().profile,
    notificationPopups: safeGetItem(startingStorage, 'gah-notification-popups') !== 'false',
    setNotificationPopups: (notificationPopups) => {
      if (typeof window !== 'undefined') {
        writeStorage(() => window.localStorage.setItem('gah-notification-popups', String(notificationPopups)));
      }
      set({ notificationPopups });
    },
    setTheme: (theme) => {
      const { customThemes } = get();
      if (!isTheme(theme) && !customThemes.some((entry) => entry.id === theme)) return;
      applyThemeSelection(theme, customThemes);
      if (typeof window !== 'undefined') {
        writeStorage(() => window.localStorage.setItem('gah-theme', theme));
      }
      set({ theme });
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
    clearChatRequest: () => set({ chatRequest: null })
  };
});
