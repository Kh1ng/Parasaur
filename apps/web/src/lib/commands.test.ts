import { COMMAND_DEFS, loadShortcutRemaps, planOverwrite, SHORTCUTS_STORAGE_KEY } from './commands.js';
import { comboKey, findConflicts, parseCombo, resolveBindings } from './shortcuts.js';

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

  it('avoids the macOS DevTools console and Linux Unicode input chords', () => {
    const defaults = COMMAND_DEFS.map((def) => def.defaultKey);
    expect(defaults).not.toContain('mod+alt+j');
    expect(defaults).not.toContain('mod+shift+u');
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
  const valid = JSON.stringify({ 'palette.open': 'mod+alt+p', 'chat.stop': null });

  it('loads valid remaps including unassignments', () => {
    expect(loadShortcutRemaps((key) => (key === SHORTCUTS_STORAGE_KEY ? valid : null))).toEqual({ 'palette.open': 'mod+alt+p', 'chat.stop': null });
  });

  it('drops unknown command ids, invalid combos, and non-string values', () => {
    const stored = JSON.stringify({
      'palette.open': 'mod+alt+p',
      'no.such.command': 'mod+q',
      'chat.stop': 'mod+shift+10', // does not parse
      'chat.new': 42,
      'chat.toggleDock': 'garbage key!!'
    });
    expect(loadShortcutRemaps(() => stored)).toEqual({ 'palette.open': 'mod+alt+p' });
  });

  it('returns empty for missing, unparseable, or wrongly shaped storage', () => {
    expect(loadShortcutRemaps(() => null)).toEqual({});
    expect(loadShortcutRemaps(() => 'not json')).toEqual({});
    expect(loadShortcutRemaps(() => '[1,2]')).toEqual({});
    expect(loadShortcutRemaps(null)).toEqual({});
  });

  it('rejects bare non-allowlisted keys and reserved chords the recorder would reject', () => {
    const stored = JSON.stringify({
      'palette.open': 'enter',   // bare key outside the allow-list
      'chat.new': 'mod+t',       // browser-reserved
      'chat.stop': 'mod+shift+3', // macOS screenshot
      'chat.toggleDock': 'mod+alt+j' // valid
    });
    expect(loadShortcutRemaps(() => stored)).toEqual({ 'chat.toggleDock': 'mod+alt+j' });
  });
});

describe('planOverwrite', () => {
  it('clears every conflicting binding and assigns the new owner in one update', () => {
    // Assigning mod+k to chat.new must also unassign palette.open, or the
    // palette keeps the chord and wins dispatch by registry order.
    const updates = planOverwrite(COMMAND_DEFS, {}, 'chat.new', 'mod+k');
    expect(updates).toEqual({ 'chat.new': 'mod+k', 'palette.open': null });
    const bindings = resolveBindings(COMMAND_DEFS, updates);
    expect(comboKey(bindings['chat.new']!)).toBe('mod+k');
    expect(bindings['palette.open']).toBeNull();
  });

  it('leaves unrelated bindings alone when there is no conflict', () => {
    expect(planOverwrite(COMMAND_DEFS, {}, 'chat.new', 'mod+alt+z')).toEqual({ 'chat.new': 'mod+alt+z' });
  });

  it('clears conflicts introduced by remaps, not just defaults', () => {
    const remaps = { 'chat.stop': 'mod+k' };
    const updates = planOverwrite(COMMAND_DEFS, remaps, 'chat.new', 'mod+k');
    expect(updates).toEqual({ 'chat.new': 'mod+k', 'palette.open': null, 'chat.stop': null });
  });
});
