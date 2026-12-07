import { COMMAND_DEFS, loadShortcutRemaps, SHORTCUTS_STORAGE_KEY } from './commands.js';
import { findConflicts, parseCombo, resolveBindings } from './shortcuts.js';

describe('command registry invariants', () => {
  it('has unique command ids', () => {
    const ids = COMMAND_DEFS.map((def) => def.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('every default binding parses', () => {
    for (const def of COMMAND_DEFS) expect(parseCombo(def.defaultKey)).not.toBeNull();
  });

  it('default bindings have no conflicts', () => {
    const bindings = resolveBindings(COMMAND_DEFS, {});
    expect(findConflicts(COMMAND_DEFS.map((def) => ({ id: def.id, combo: bindings[def.id] ?? null })))).toEqual([]);
  });

  it('has exactly one page command per main-panel destination, numbered mod+alt+1..9', () => {
    const pageDefs = COMMAND_DEFS.filter((def) => def.id.startsWith('page.'));
    expect(pageDefs).toHaveLength(9);
    expect(pageDefs.map((def) => def.defaultKey)).toEqual([
      'mod+alt+1', 'mod+alt+2', 'mod+alt+3', 'mod+alt+4', 'mod+alt+5',
      'mod+alt+6', 'mod+alt+7', 'mod+alt+8', 'mod+alt+9'
    ]);
    // No two-digit keys: they do not parse and would be "Not bound".
    for (const def of pageDefs) expect(parseCombo(def.defaultKey)?.key).toMatch(/^[1-9]$/);
  });

  it('every command has a label and a handler', () => {
    for (const def of COMMAND_DEFS) {
      expect(def.label.length).toBeGreaterThan(0);
      expect(typeof def.run).toBe('function');
    }
  });
});

describe('loadShortcutRemaps', () => {
  const valid = JSON.stringify({ 'palette.open': 'mod+p', 'chat.stop': null });

  it('loads valid remaps including unassignments', () => {
    expect(loadShortcutRemaps((key) => (key === SHORTCUTS_STORAGE_KEY ? valid : null))).toEqual({ 'palette.open': 'mod+p', 'chat.stop': null });
  });

  it('drops unknown command ids, invalid combos, and non-string values', () => {
    const stored = JSON.stringify({
      'palette.open': 'mod+p',
      'no.such.command': 'mod+q',
      'chat.stop': 'mod+shift+10', // does not parse
      'chat.new': 42,
      'chat.toggleDock': 'garbage key!!'
    });
    expect(loadShortcutRemaps(() => stored)).toEqual({ 'palette.open': 'mod+p' });
  });

  it('returns empty for missing, unparseable, or wrongly shaped storage', () => {
    expect(loadShortcutRemaps(() => null)).toEqual({});
    expect(loadShortcutRemaps(() => 'not json')).toEqual({});
    expect(loadShortcutRemaps(() => '[1,2]')).toEqual({});
    expect(loadShortcutRemaps(null)).toEqual({});
  });
});
