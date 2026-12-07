/**
 * Small UI-preference store: theme, navigation preferences, and an optional
 * profile override.
 *
 * The WebSocket provider reconnects with the selected profile so live status
 * and provider data follow the same profile as the REST-backed pages.
 */
import { create } from 'zustand';
import { readNavigation, updateNavigation } from '../lib/navigationState.js';
import { applyThemeSelection, DEFAULT_THEME, isTheme, type CustomTheme, type Theme } from '../lib/themes.js';
import { readCustomThemes, writeCustomThemes } from '../lib/customThemes.js';

export type { Theme } from '../lib/themes.js';

/** A theme selection: a built-in theme id or a custom theme's id. */
export type ThemeSelection = Theme | string;

interface UiStoreState {
  theme: ThemeSelection;
  /** User-defined themes, persisted in localStorage like the theme choice. */
  customThemes: CustomTheme[];
  /** Validate and persist the list; reverting to Dark if the applied theme was removed. */
  saveCustomThemes: (themes: CustomTheme[]) => void;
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

/** Corrupt custom-theme storage degrades to an empty list, never a broken app. */
function initialCustomThemes(): CustomTheme[] {
  if (typeof window === 'undefined') return [];
  return readCustomThemes(window.localStorage);
}

function initialTheme(customThemes: readonly CustomTheme[]): ThemeSelection {
  if (typeof window === 'undefined') return DEFAULT_THEME;
  const stored = window.localStorage.getItem('gah-theme');
  if (stored === null) return DEFAULT_THEME;
  if (isTheme(stored) || customThemes.some((theme) => theme.id === stored)) return stored;
  // The selected custom theme did not survive validation: fall back to a built-in one.
  return DEFAULT_THEME;
}

const startingCustomThemes = initialCustomThemes();

export const useUiStore = create<UiStoreState>((set, get) => ({
  theme: initialTheme(startingCustomThemes),
  customThemes: startingCustomThemes,
  saveCustomThemes: (themes) => {
    const customThemes = typeof window === 'undefined' ? themes : writeCustomThemes(window.localStorage, themes);
    set({ customThemes });
    const { theme } = get();
    if (!isTheme(theme) && !customThemes.some((entry) => entry.id === theme)) {
      get().setTheme(DEFAULT_THEME);
    }
  },
  profileOverride: typeof window === 'undefined' ? null : readNavigation().profile,
  notificationPopups: typeof window === 'undefined' || window.localStorage.getItem('gah-notification-popups') !== 'false',
  setNotificationPopups: (notificationPopups) => {
    if (typeof window !== 'undefined') window.localStorage.setItem('gah-notification-popups', String(notificationPopups));
    set({ notificationPopups });
  },
  setTheme: (theme) => {
    const { customThemes } = get();
    if (!isTheme(theme) && !customThemes.some((entry) => entry.id === theme)) return;
    applyThemeSelection(theme, customThemes);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('gah-theme', theme);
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
}));
