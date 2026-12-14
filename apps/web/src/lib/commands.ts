/**
 * The one central registry of keyboard commands in the web app. Every surface
 * that lists or dispatches commands (the global shortcut engine, the command
 * palette, the Settings remap UI, the shortcuts help view) reads this list;
 * nothing keeps a second copy.
 *
 * Each entry has an id, label, default key, an optional `when` condition
 * evaluated against the live CommandWhen context, an optional `dialog` marker
 * for the modal it owns, and `run`, which receives the app-level
 * CommandActions (navigation, chat panel, chat-page commands).
 *
 * Default keys avoid chords the OS or browsers take first: no Cmd+Shift+3/4/5
 * (macOS screenshots), no Cmd+Shift+H (Chrome/Edge Home on macOS), no
 * Ctrl+Alt+arrows (Linux workspace switch / Intel rotation), no Cmd+Option+J
 * (DevTools Console), and no Ctrl+Shift+U (Linux Unicode input). `mod+k` stays:
 * unlike mod+l/t/n/w it is delivered to the page and preventDefault-able in
 * Chrome, Edge and Firefox, and the shell also has a visible palette button.
 */
import { mainNavDestinations } from './mainNav.js';
import { combosEqual, parseCombo, resolveBindings, validateBinding } from './shortcuts.js';
import type { Page } from './navigationState.js';

/** Live context a `when` condition can test against. */
export interface CommandWhen {
  turnRunning: boolean;
  /** The standalone GitLab pop-out/context view is showing; commands must not
   * navigate away from it. */
  embedActive: boolean;
}

/** Commands the app shell forwards into the mounted chat page (it owns the
 * composer, the running turn, and the session list). */
export type ChatCommandKind = 'focusComposer' | 'stopTurn' | 'newChat' | 'nextChat' | 'prevChat' | 'togglePlanMode';

export interface CommandActions {
  togglePalette: () => void;
  toggleShortcutsHelp: () => void;
  navigate: (page: Page) => void;
  /** Open the chat if it is neither the main page nor docked. */
  ensureChat: () => void;
  toggleChat: () => void;
  issueChatCommand: (kind: ChatCommandKind) => void;
}

export interface CommandDef {
  id: string;
  label: string;
  /** Extra words the palette filter matches on. */
  hint?: string;
  /** Default combo string, e.g. `mod+k`. */
  defaultKey: string;
  /** Aria-label of the modal dialog this command owns while it is open. */
  dialog?: string;
  when?: (ctx: CommandWhen) => boolean;
  run: (actions: CommandActions) => void;
}

export interface Command extends CommandDef {
  run: () => void;
}

/** One page command per main-panel destination, in navbar order, on mod+alt+1…9. */
const pageDefs: CommandDef[] = mainNavDestinations().map((destination, index) => ({
  id: `page.${destination.id}`,
  label: `Go to ${destination.label}`,
  hint: 'page navigation',
  defaultKey: `mod+alt+${index + 1}`,
  when: (ctx) => !ctx.embedActive,
  run: (actions) => actions.navigate(destination.id)
}));

export const COMMAND_DEFS: CommandDef[] = [
  { id: 'palette.open', label: 'Open command palette', hint: 'commands search actions', defaultKey: 'mod+k', dialog: 'Command palette', run: (actions) => actions.togglePalette() },
  { id: 'shortcuts.help', label: 'Show keyboard shortcuts', hint: 'help bindings keys', defaultKey: 'mod+alt+y', dialog: 'Keyboard shortcuts', run: (actions) => actions.toggleShortcutsHelp() },
  { id: 'chat.new', label: 'New chat', hint: 'conversation', defaultKey: 'mod+alt+n', when: (ctx) => !ctx.embedActive, run: (actions) => { actions.ensureChat(); actions.issueChatCommand('newChat'); } },
  { id: 'chat.focusComposer', label: 'Focus chat composer', hint: 'type message input write', defaultKey: '/', when: (ctx) => !ctx.embedActive, run: (actions) => { actions.ensureChat(); actions.issueChatCommand('focusComposer'); } },
  { id: 'chat.stop', label: 'Stop the running turn', hint: 'cancel interrupt abort', defaultKey: 'mod+shift+x', when: (ctx) => ctx.turnRunning, run: (actions) => actions.issueChatCommand('stopTurn') },
  { id: 'chat.toggleDock', label: 'Toggle docked chat panel', hint: 'sidebar panel dock', defaultKey: 'mod+alt+x', when: (ctx) => !ctx.embedActive, run: (actions) => actions.toggleChat() },
  { id: 'chat.next', label: 'Next chat', hint: 'cycle conversation session', defaultKey: 'mod+shift+ArrowDown', when: (ctx) => !ctx.embedActive, run: (actions) => { actions.ensureChat(); actions.issueChatCommand('nextChat'); } },
  { id: 'chat.prev', label: 'Previous chat', hint: 'cycle conversation session', defaultKey: 'mod+shift+ArrowUp', when: (ctx) => !ctx.embedActive, run: (actions) => { actions.ensureChat(); actions.issueChatCommand('prevChat'); } },
  { id: 'chat.togglePlanMode', label: 'Toggle Plan mode', hint: 'plan build read-only review mode', defaultKey: 'mod+alt+p', when: (ctx) => !ctx.embedActive, run: (actions) => { actions.ensureChat(); actions.issueChatCommand('togglePlanMode'); } },
  ...pageDefs
];

/** The registry with app actions bound, ready to dispatch or list. */
export function createCommands(actions: CommandActions): Command[] {
  return COMMAND_DEFS.map((def) => ({ ...def, run: () => def.run(actions) }));
}

/** localStorage key for per-user shortcut remaps, alongside the other `gah-*`
 * per-user web settings. */
export const SHORTCUTS_STORAGE_KEY = 'gah-shortcuts';

/**
 * Load stored remaps, validating each entry against the registry with the same
 * rule the recorder applies (`validateBinding`): unknown command ids,
 * non-string/non-null values, unparseable combos, bare keys outside the
 * allow-list, and reserved chords are dropped, so a hand-edited or stale file
 * cannot make a row look customized while the resolver falls back to the
 * default. A null remap means "unassigned" and is kept.
 */
export function loadShortcutRemaps(getItem: ((key: string) => string | null) | null): Record<string, string | null> {
  if (!getItem) return {};
  try {
    const raw = getItem(SHORTCUTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const ids = new Set(COMMAND_DEFS.map((def) => def.id));
    const remaps: Record<string, string | null> = {};
    for (const [id, combo] of Object.entries(parsed)) {
      if (!ids.has(id)) continue;
      if (combo === null) remaps[id] = null;
      else if (typeof combo === 'string') {
        const parsedCombo = parseCombo(combo);
        if (parsedCombo && validateBinding(parsedCombo).ok) remaps[id] = combo;
      }
    }
    return remaps;
  } catch {
    return {};
  }
}

/**
 * The one store update an Overwrite makes: assign the chord to the target
 * command and clear every other command currently bound to it (defaults and
 * remaps alike), so the old owner does not keep the chord and win dispatch by
 * registry order.
 */
export function planOverwrite(defs: readonly CommandDef[], remaps: Record<string, string | null>, targetId: string, combo: string): Record<string, string | null> {
  const parsed = parseCombo(combo);
  if (!parsed) return { [targetId]: combo };
  const bindings = resolveBindings(defs, remaps);
  const updates: Record<string, string | null> = { [targetId]: combo };
  for (const def of defs) {
    if (def.id === targetId) continue;
    const bound = bindings[def.id];
    if (bound && combosEqual(bound, parsed)) updates[def.id] = null;
  }
  return updates;
}
