import { combosEqual, eventToCombo, findConflicts, formatCombo, hasModifier, isEditableTarget, parseCombo, resolveBindings, comboKey, type KeyCombo } from './shortcuts.js';

describe('eventToCombo', () => {
  it('maps Cmd to mod on Mac and Ctrl to mod elsewhere', () => {
    const macEvent = { key: 'k', code: 'KeyK', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false };
    const winEvent = { key: 'k', code: 'KeyK', metaKey: false, ctrlKey: true, shiftKey: false, altKey: false };
    expect(comboKey(eventToCombo(macEvent, true)!)).toBe('mod+k');
    expect(comboKey(eventToCombo(winEvent, false)!)).toBe('mod+k');
  });

  it('does not treat the other platform modifier as mod', () => {
    // Ctrl+K on a Mac is not the mod combo; Cmd+K on Windows is not either.
    const ctrlOnMac = { key: 'k', code: 'KeyK', metaKey: false, ctrlKey: true, shiftKey: false, altKey: false };
    const cmdOnWindows = { key: 'k', code: 'KeyK', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false };
    expect(comboKey(eventToCombo(ctrlOnMac, true)!)).toBe('k');
    expect(comboKey(eventToCombo(cmdOnWindows, false)!)).toBe('k');
  });

  it('normalizes shifted letters via the physical code, not the shifted symbol', () => {
    const cmdShiftK = { key: 'K', code: 'KeyK', metaKey: true, ctrlKey: false, shiftKey: true, altKey: false };
    expect(comboKey(eventToCombo(cmdShiftK, true)!)).toBe('mod+shift+k');
    // macOS Option+N reports key `˜` but code KeyN: the binding still matches.
    const optionN = { key: '˜', code: 'KeyN', metaKey: false, ctrlKey: false, shiftKey: false, altKey: true };
    expect(comboKey(eventToCombo(optionN, true)!)).toBe('alt+n');
    // Arrow keys and digits come out lowercase/normalized.
    expect(comboKey(eventToCombo({ key: 'ArrowDown', code: 'ArrowDown', metaKey: false, ctrlKey: true, shiftKey: false, altKey: true }, false)!)).toBe('mod+alt+arrowdown');
    expect(comboKey(eventToCombo({ key: '1', code: 'Digit1', metaKey: true, ctrlKey: false, shiftKey: true, altKey: false }, true)!)).toBe('mod+shift+1');
  });

  it('ignores bare modifier presses', () => {
    for (const key of ['Meta', 'Control', 'Shift', 'Alt']) {
      expect(eventToCombo({ key, metaKey: true, ctrlKey: true, shiftKey: true, altKey: true }, true)).toBeNull();
    }
  });
});

describe('parseCombo', () => {
  it('parses modifiers and keys with aliases', () => {
    expect(parseCombo('mod+k')).toEqual({ key: 'k', mod: true, shift: false, alt: false });
    expect(parseCombo('Cmd+Shift+K')).toEqual({ key: 'k', mod: true, shift: true, alt: false });
    expect(parseCombo('ctrl+alt+ArrowDown')).toEqual({ key: 'arrowdown', mod: true, shift: false, alt: true });
    expect(parseCombo('/')).toEqual({ key: '/', mod: false, shift: false, alt: false });
    expect(parseCombo('mod+shift+1')).toEqual({ key: '1', mod: true, shift: true, alt: false });
  });

  it('rejects unknown modifiers and modifier-only strings', () => {
    expect(parseCombo('hyper+k')).toBeNull();
    expect(parseCombo('mod')).toBeNull();
    expect(parseCombo('')).toBeNull();
  });

  it('round-trips through comboKey', () => {
    for (const text of ['mod+k', 'mod+alt+n', 'mod+shift+x', '/', 'mod+alt+arrowdown', 'mod+shift+9']) {
      const combo = parseCombo(text)!;
      expect(comboKey(combo)).toBe(text);
      expect(parseCombo(comboKey(combo))).toEqual(combo);
    }
  });
});

describe('combosEqual', () => {
  it('compares key and all modifiers', () => {
    const base = parseCombo('mod+k')!;
    expect(combosEqual(base, parseCombo('cmd+K')!)).toBe(true);
    expect(combosEqual(base, parseCombo('mod+shift+k')!)).toBe(false);
    expect(combosEqual(base, parseCombo('k')!)).toBe(false);
  });
});

describe('hasModifier / isEditableTarget', () => {
  it('counts mod and alt but not shift alone', () => {
    expect(hasModifier(parseCombo('mod+k')!)).toBe(true);
    expect(hasModifier(parseCombo('alt+n')!)).toBe(true);
    expect(hasModifier(parseCombo('shift+k')!)).toBe(false);
    expect(hasModifier(parseCombo('/')!)).toBe(false);
  });

  it('detects editable elements structurally', () => {
    expect(isEditableTarget({ tagName: 'TEXTAREA' })).toBe(true);
    expect(isEditableTarget({ tagName: 'INPUT' })).toBe(true);
    expect(isEditableTarget({ tagName: 'SELECT' })).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', closest: () => ({}) })).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', closest: () => null })).toBe(false);
    expect(isEditableTarget({ tagName: 'BUTTON' })).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});

describe('resolveBindings', () => {
  const defs = [
    { id: 'palette.open', defaultKey: 'mod+k' },
    { id: 'chat.stop', defaultKey: 'mod+shift+x' }
  ];

  it('uses defaults when there are no remaps', () => {
    const bindings = resolveBindings(defs, {});
    expect(comboKey(bindings['palette.open']!)).toBe('mod+k');
    expect(comboKey(bindings['chat.stop']!)).toBe('mod+shift+x');
  });

  it('applies remaps, unassigns on null, and falls back on garbage', () => {
    const bindings = resolveBindings(defs, { 'palette.open': 'mod+p', 'chat.stop': null });
    expect(comboKey(bindings['palette.open']!)).toBe('mod+p');
    expect(bindings['chat.stop']).toBeNull();
    expect(resolveBindings(defs, { 'palette.open': 'not a combo!!' })['palette.open']).toEqual(parseCombo('mod+k'));
  });
});

describe('findConflicts', () => {
  it('reports combos claimed by more than one command, in registry order', () => {
    const entries = [
      { id: 'a', combo: parseCombo('mod+k') },
      { id: 'b', combo: parseCombo('mod+shift+x') },
      { id: 'c', combo: parseCombo('cmd+K') }, // same combo as `a`
      { id: 'd', combo: null }
    ];
    const conflicts = findConflicts(entries);
    expect(conflicts).toHaveLength(1);
    expect(comboKey(conflicts[0].combo)).toBe('mod+k');
    expect(conflicts[0].ids).toEqual(['a', 'c']);
  });

  it('treats platform-equivalent spellings as the same combo', () => {
    const conflicts = findConflicts([
      { id: 'a', combo: parseCombo('ctrl+k') },
      { id: 'b', combo: parseCombo('mod+k') }
    ]);
    expect(conflicts).toHaveLength(1);
  });

  it('returns nothing when bindings are unique or unassigned', () => {
    expect(findConflicts([
      { id: 'a', combo: parseCombo('mod+k') },
      { id: 'b', combo: null },
      { id: 'c', combo: parseCombo('/') }
    ])).toEqual([]);
  });
});

describe('formatCombo', () => {
  it('formats for mac and non-mac', () => {
    const combo: KeyCombo = { key: 'k', mod: true, shift: true, alt: false };
    expect(formatCombo(combo, true)).toBe('⌘⇧K');
    expect(formatCombo(combo, false)).toBe('Ctrl+Shift+K');
    expect(formatCombo(parseCombo('mod+alt+arrowdown')!, true)).toBe('⌘⌥↓');
    expect(formatCombo(parseCombo('/')!, false)).toBe('/');
  });
});
