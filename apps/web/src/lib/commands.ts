/**
 * The one central registry of keyboard commands in the web app. Every surface
 * that lists or dispatches commands (the global shortcut engine, the command
 * palette, the Settings remap UI, the shortcuts help view) reads this list;
 * nothing keeps a second copy.
 *
 * Each entry has an id, label, default key, an optional `when` condition
 * evaluated against the live CommandWhen context, and `run`, which receives
 * the app-level CommandActions (navigation, chat panel, chat-page commands).
 */
import { mainItems, type NavItem } from '../components/Navbar.js';
import type { MainPage, Page } from './navigationState.js';

/** Live context a `when` condition can test against. */
export interface CommandWhen {
  paletteOpen: boolean;
  helpOpen: boolean;
  chatOpen: boolean;
  composerFocused: boolean;
  turnRunning: boolean;
}

/** Commands the app shell forwards into the mounted chat page (it owns the
 * composer, the running turn, and the session list). */
export type ChatCommandKind = 'focusComposer' | 'stopTurn' | 'newChat' | 'nextChat' | 'prevChat';

export interface CommandActions {
  togglePalette: () => void;
  openShortcutsHelp: () => void;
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
  when?: (ctx: CommandWhen) => boolean;
  run: (actions: CommandActions) => void;
}

export interface Command extends CommandDef {
  run: () => void;
}

/** One page command per main-panel page, in navbar order, on mod+shift+1…9. */
const pageDefs: CommandDef[] = mainItems.flatMap((group) => [group, ...(group.tabs ?? [])])
  .map((item: NavItem<MainPage>, index) => ({
    id: `page.${item.id}`,
    label: `Go to ${item.label}`,
    hint: 'page navigation',
    defaultKey: `mod+shift+${index + 1}`,
    run: (actions) => actions.navigate(item.id)
  }));

export const COMMAND_DEFS: CommandDef[] = [
  { id: 'palette.open', label: 'Open command palette', hint: 'commands search actions', defaultKey: 'mod+k', run: (actions) => actions.togglePalette() },
  { id: 'shortcuts.help', label: 'Show keyboard shortcuts', hint: 'help bindings keys', defaultKey: 'mod+shift+h', run: (actions) => actions.openShortcutsHelp() },
  { id: 'chat.new', label: 'New chat', hint: 'conversation', defaultKey: 'mod+alt+n', run: (actions) => { actions.ensureChat(); actions.issueChatCommand('newChat'); } },
  { id: 'chat.focusComposer', label: 'Focus chat composer', hint: 'type message input write', defaultKey: '/', run: (actions) => { actions.ensureChat(); actions.issueChatCommand('focusComposer'); } },
  { id: 'chat.stop', label: 'Stop the running turn', hint: 'cancel interrupt abort', defaultKey: 'mod+shift+x', when: (ctx) => ctx.turnRunning, run: (actions) => actions.issueChatCommand('stopTurn') },
  { id: 'chat.toggleDock', label: 'Toggle docked chat panel', hint: 'sidebar panel dock', defaultKey: 'mod+alt+b', run: (actions) => actions.toggleChat() },
  { id: 'chat.next', label: 'Next chat', hint: 'cycle conversation session', defaultKey: 'mod+alt+ArrowDown', run: (actions) => { actions.ensureChat(); actions.issueChatCommand('nextChat'); } },
  { id: 'chat.prev', label: 'Previous chat', hint: 'cycle conversation session', defaultKey: 'mod+alt+ArrowUp', run: (actions) => { actions.ensureChat(); actions.issueChatCommand('prevChat'); } },
  ...pageDefs
];

/** The registry with app actions bound, ready to dispatch or list. */
export function createCommands(actions: CommandActions): Command[] {
  return COMMAND_DEFS.map((def) => ({ ...def, run: () => def.run(actions) }));
}
