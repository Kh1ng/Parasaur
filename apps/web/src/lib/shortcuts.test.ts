import { combosEqual, eventToCombo, findConflicts, formatCombo, hasModifier, isEditableTarget, parseCombo, resolveBindings, comboKey, type KeyCombo } from './shortcuts.js';

describe('eventToCombo', () => {
  it('maps Cmd to mod on Mac and Ctrl to mod elsewhere', () => {
    const macEvent = { key: 'k', code: 'KeyK', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false };
    const winEvent = { key: 'k', code: 'KeyK', metaKey: false, ctrlKey: true, shiftKey: false, altKey: false };
    expect(comboKey(eventToCombo(macEvent, true)!)).toBe('mod+k');
    expect(comboKey(eventToCombo(winEvent, false)!)).toBe('mod+k');
  });

  it('rejects the non-platform modifier instead of dropping it', () => {
    // Ctrl+Cmd+K on a Mac must not match Cmd+K; Ctrl+/ on a Mac is not plain "/".
    const ctrlCmdK = { key: 'k', code: 'KeyK', metaKey: true, ctrlKey: true, shiftKey: false, altKey: false };
    expect(eventToCombo(ctrlCmdK, true)).toBeNull();
    const cmdOnWindows = { key: 'k', code: 'KeyK', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false };
    expect(eventToCombo(cmdOnWindows, false)).toBeNull();
    const ctrlSlashOnMac = { key: '/', code: 'Slash', metaKey: false, ctrlKey: true, shiftKey: false, altKey: false };
    expect(eventToCombo(ctrlSlashOnMac, true)).toBeNull();
  });

  it('matches the produced character first, so labels match the pressed key on any layout', () => {
    // Dvorak: the key labelled T sits at code KeyK; Ctrl+T-position must be "t", not "k".
    const dvorak = { key: 't', code: 'KeyK', metaKey: false, ctrlKey: true, shiftKey: false, altKey: false };
    expect(comboKey(eventToCombo(dvorak, false)!)).toBe('mod+t');
    // German layout: "/" is Shift+7 — the symbol wins and Shift is ignored for symbols.
    const germanSlash = { key: '/', code: 'Digit7', metaKey: false, ctrlKey: false, shiftKey: true, altKey: false };
    expect(comboKey(eventToCombo(germanSlash, false)!)).toBe('/');
    // US Shift+/ produces "?" and must not match a plain "/" binding.
    const usQuestion = { key: '?', code: 'Slash', metaKey: false, ctrlKey: false, shiftKey: true, altKey: false };
    expect(comboKey(eventToCombo(usQuestion, false)!)).toBe('?');
  });

  it('uses the physical digit for macOS Option+digit, where key is a symbol', () => {
    // Cmd+Option+1 reports key `¡` but code Digit1: the binding is mod+alt+1.
    const cmdOption1 = { key: '¡', code: 'Digit1', metaKey: true, ctrlKey: false, shiftKey: false, altKey: true };
    expect(comboKey(eventToCombo(cmdOption1, true)!)).toBe('mod+alt+1');
    // Character-first elsewhere: Ctrl+Shift+1 on Windows reports "!" and stays "!".
    const ctrlShift1 = { key: '!', code: 'Digit1', metaKey: false, ctrlKey: true, shiftKey: true, altKey: false };
    expect(comboKey(eventToCombo(ctrlShift1, false)!)).toBe('mod+!');
  });

  it('recovers the physical key for macOS Option symbols', () => {
    // Option+N reports key `˜` but code KeyN: the binding still matches alt+n.
    const optionN = { key: '˜', code: 'KeyN', metaKey: false, ctrlKey: false, shiftKey: false, altKey: true };
    expect(comboKey(eventToCombo(optionN, true)!)).toBe('alt+n');
  });

  it('uses the produced key on macOS Option only when it is usable ASCII; falls back to code otherwise', () => {
    // Dvorak: Option at the physical KeyT position produces ASCII "k" — the produced key wins.
    const dvorakOption = { key: 'k', code: 'KeyT', metaKey: false, ctrlKey: false, shiftKey: false, altKey: true };
    expect(comboKey(eventToCombo(dvorakOption, true)!)).toBe('alt+k');
    // Option+N produces non-ASCII "˜" — fall back to the physical key.
    const optionN = { key: '˜', code: 'KeyN', metaKey: false, ctrlKey: false, shiftKey: false, altKey: true };
    expect(comboKey(eventToCombo(optionN, true)!)).toBe('alt+n');
  });

  it('normalizes named keys and ignores IME Process keys and bare modifiers', () => {
    expect(comboKey(eventToCombo({ key: 'ArrowDown', code: 'ArrowDown', metaKey: true, ctrlKey: false, shiftKey: true, altKey: false }, true)!)).toBe('mod+shift+arrowdown');
    expect(eventToCombo({ key: 'Process', code: 'Slash', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: true }, false)).toBeNull();
    for (const key of ['Meta', 'Control', 'Shift', 'Alt']) {
      expect(eventToCombo({ key, metaKey: true, ctrlKey: true, shiftKey: true, altKey: true }, true)).toBeNull();
    }
  });
});

describe('parseCombo', () => {
  it('parses canonical modifier+key strings', () => {
    expect(parseCombo('mod+k')).toEqual({ key: 'k', mod: true, shift: false, alt: false });
    expect(parseCombo('mod+shift+K')).toEqual({ key: 'k', mod: true, shift: true, alt: false });
    expect(parseCombo('mod+alt+ArrowDown')).toEqual({ key: 'arrowdown', mod: true, shift: false, alt: true });
    expect(parseCombo('/')).toEqual({ key: '/', mod: false, shift: false, alt: false });
    expect(parseCombo('mod+alt+1')).toEqual({ key: '1', mod: true, shift: false, alt: true });
  });

  it('rejects aliases, unknown modifiers, multi-digit keys, and modifier-only strings', () => {
    expect(parseCombo('ctrl+k')).toBeNull();
    expect(parseCombo('cmd+k')).toBeNull();
    expect(parseCombo('option+n')).toBeNull();
    expect(parseCombo('hyper+k')).toBeNull();
    expect(parseCombo('mod+shift+10')).toBeNull();
    expect(parseCombo('mod')).toBeNull();
    expect(parseCombo('')).toBeNull();
  });

  it('round-trips through comboKey', () => {
    for (const text of ['mod+k', 'mod+alt+n', 'mod+shift+x', '/', 'mod+alt+arrowdown', 'mod+shift+arrowup', 'mod+alt+9']) {
      const combo = parseCombo(text)!;
      expect(comboKey(combo)).toBe(text);
      expect(parseCombo(comboKey(combo))).toEqual(combo);
    }
  });
});

describe('combosEqual', () => {
  it('compares key and all modifiers', () => {
    const base = parseCombo('mod+k')!;
    expect(combosEqual(base, parseCombo('mod+K')!)).toBe(true);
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
      { id: 'c', combo: parseCombo('mod+K') }, // same combo as `a`
      { id: 'd', combo: null }
    ];
    const conflicts = findConflicts(entries);
    expect(conflicts).toHaveLength(1);
    expect(comboKey(conflicts[0].combo)).toBe('mod+k');
    expect(conflicts[0].ids).toEqual(['a', 'c']);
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
