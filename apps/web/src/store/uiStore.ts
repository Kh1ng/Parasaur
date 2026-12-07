/**
 * Small UI-preference store: theme, navigation preferences, and an optional
 * profile override.
 *
 * The WebSocket provider reconnects with the selected profile so live status
 * and provider data follow the same profile as the REST-backed pages.
 */
import { create } from 'zustand';
import { readNavigation, updateNavigation } from '../lib/navigationState.js';
import { applyTheme, DEFAULT_THEME, isTheme, type Theme } from '../lib/themes.js';
import type { ChatCommandKind } from '../lib/commands.js';

export type { Theme } from '../lib/themes.js';

/** Per-user shortcut remaps, persisted like the other `gah-*` localStorage
 * settings. Maps command id to a combo string (`mod+k`), or null for
 * "unassigned"; an absent id means the default binding. */
const SHORTCUTS_KEY = 'gah-shortcuts';

function initialShortcutRemaps(): Record<string, string | null> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(SHORTCUTS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const remaps: Record<string, string | null> = {};
    for (const [id, combo] of Object.entries(parsed)) {
      if (typeof id === 'string' && (combo === null || typeof combo === 'string')) remaps[id] = combo;
    }
    return remaps;
  } catch {
    return {};
  }
}

function persistShortcutRemaps(remaps: Record<string, string | null>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SHORTCUTS_KEY, JSON.stringify(remaps));
  } catch {
    // Storage unavailable: remaps simply do not survive reload.
  }
}

interface UiStoreState {
  theme: Theme;
  profileOverride: string | null;
  /** Pop a new notification open under the bell for a few seconds. */
  notificationPopups: boolean;
  setNotificationPopups: (enabled: boolean) => void;
  setTheme: (theme: Theme) => void;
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
  /** Drop one remap so the command falls back to its default binding. */
  clearShortcutBinding: (id: string) => void;
  resetShortcuts: () => void;
  /** The shortcuts help view (opened from the `shortcuts.help` command or Settings). */
  shortcutsHelpOpen: boolean;
  setShortcutsHelpOpen: (open: boolean) => void;
  /** A command the app shell forwards into the mounted chat page. The seq
   * makes each issue a fresh value so the page's effect fires every time. */
  chatCommand: { kind: ChatCommandKind; seq: number } | null;
  issueChatCommand: (kind: ChatCommandKind) => void;
  clearChatCommand: () => void;
  /** Whether the chat page currently has a turn in flight; feeds the
   * `chat.stop` command's `when` condition. */
  chatTurnRunning: boolean;
  setChatTurnRunning: (running: boolean) => void;
}

function initialTheme(): Theme {
  if (typeof window === 'undefined') return DEFAULT_THEME;
  const stored = window.localStorage.getItem('gah-theme');
  return isTheme(stored) ? stored : DEFAULT_THEME;
}

export const useUiStore = create<UiStoreState>((set) => ({
  theme: initialTheme(),
  profileOverride: typeof window === 'undefined' ? null : readNavigation().profile,
  notificationPopups: typeof window === 'undefined' || window.localStorage.getItem('gah-notification-popups') !== 'false',
  setNotificationPopups: (notificationPopups) => {
    if (typeof window !== 'undefined') window.localStorage.setItem('gah-notification-popups', String(notificationPopups));
    set({ notificationPopups });
  },
  setTheme: (theme) => {
    applyTheme(theme);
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
  clearChatRequest: () => set({ chatRequest: null }),
  shortcutRemaps: initialShortcutRemaps(),
  setShortcutBinding: (id, combo) => set((state) => {
    const shortcutRemaps = { ...state.shortcutRemaps, [id]: combo };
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
  issueChatCommand: (kind) => set((state) => ({ chatCommand: { kind, seq: (state.chatCommand?.seq ?? 0) + 1 } })),
  clearChatCommand: () => set({ chatCommand: null }),
  chatTurnRunning: false,
  setChatTurnRunning: (chatTurnRunning) => set({ chatTurnRunning })
}));
