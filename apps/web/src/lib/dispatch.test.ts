import { pickCommand, type DispatchableCommand, type DispatchInput } from './dispatch.js';
import { parseCombo, type KeyEventLike } from './shortcuts.js';

interface When { turnRunning: boolean }

const baseCommands: DispatchableCommand<When>[] = [
  { id: 'palette.open', defaultKey: 'mod+k', dialog: 'Command palette' },
  { id: 'chat.new', defaultKey: 'mod+alt+n' },
  { id: 'chat.focusComposer', defaultKey: '/' },
  { id: 'chat.stop', defaultKey: 'mod+shift+x', when: (w) => w.turnRunning }
];

function keyEvent(overrides: Partial<KeyEventLike>): KeyEventLike {
  return { key: 'k', code: 'KeyK', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...overrides };
}

function pick(event: KeyEventLike, overrides: Partial<DispatchInput<DispatchableCommand<When>, When>> = {}) {
  return pickCommand<DispatchableCommand<When>, When>({
    event,
    target: null,
    commands: baseCommands,
    remaps: {},
    when: { turnRunning: true },
    modalOpen: false,
    modalOwner: null,
    isMac: false,
    ...overrides
  });
}

const modK = () => keyEvent({ key: 'k', code: 'KeyK', ctrlKey: true });

describe('pickCommand typing guards', () => {
  it('never fires on key repeat', () => {
    expect(pick(modK(), { event: { ...modK(), repeat: true } })).toBeNull();
  });

  it('never fires during IME composition', () => {
    expect(pick({ ...modK(), isComposing: true })).toBeNull();
    expect(pick(keyEvent({ key: 'Process', code: 'Slash', isComposing: true }))).toBeNull();
  });

  it('never fires with AltGraph held (Windows AltGr reports Ctrl+Alt)', () => {
    const altGrN = keyEvent({ key: 'ń', code: 'KeyN', ctrlKey: true, altKey: true, getModifierState: (key) => key === 'AltGraph' });
    expect(pick(altGrN)).toBeNull();
    // Without AltGraph reported, the same flags are a legit mod+alt+n.
    const plainAltN = keyEvent({ key: 'n', code: 'KeyN', ctrlKey: true, altKey: true });
    expect(pick(plainAltN)?.id).toBe('chat.new');
  });
});

describe('pickCommand editable-target guard', () => {
  const textarea = { tagName: 'TEXTAREA' };

  it('blocks plain keys while typing but allows modifier combos', () => {
    expect(pick(keyEvent({ key: '/', code: 'Slash' }), { target: textarea })).toBeNull();
    expect(pick(modK(), { target: textarea })?.id).toBe('palette.open');
  });

  it.each(['INPUT', 'TEXTAREA'])('preserves modified arrow selection inside %s', (tagName) => {
    for (const key of ['ArrowUp', 'ArrowDown']) {
      const event = keyEvent({ key, code: key, ctrlKey: true, shiftKey: true });
      const remaps = { 'chat.new': `mod+shift+${key}` };
      expect(pick(event, { remaps, target: { tagName } })).toBeNull();
      expect(pick(event, { remaps })?.id).toBe('chat.new');
    }
  });

  it('fires plain keys on non-editable targets', () => {
    expect(pick(keyEvent({ key: '/', code: 'Slash' }), { target: { tagName: 'BUTTON' } })?.id).toBe('chat.focusComposer');
  });
});

describe('pickCommand modal scoping', () => {
  it('under an open modal, only the owning command may run', () => {
    expect(pick(modK(), { modalOpen: true, modalOwner: 'Command palette' })?.id).toBe('palette.open');
    expect(pick(keyEvent({ key: 'n', code: 'KeyN', ctrlKey: true, altKey: true }), { modalOpen: true, modalOwner: 'Command palette' })).toBeNull();
    expect(pick(modK(), { modalOpen: true, modalOwner: 'Session: abc' })).toBeNull();
  });

  it('blocks everything under a modal that has no aria-label (aria-labelledby only)', () => {
    expect(pick(modK(), { modalOpen: true, modalOwner: null })).toBeNull();
    expect(pick(keyEvent({ key: 'n', code: 'KeyN', ctrlKey: true, altKey: true }), { modalOpen: true, modalOwner: null })).toBeNull();
  });
});

describe('pickCommand handled-event guards', () => {
  it('ignores events another handler already prevented', () => {
    expect(pick({ ...modK(), defaultPrevented: true })).toBeNull();
  });

  it('ignores keyCode 229 IME boundary events', () => {
    expect(pick({ ...modK(), keyCode: 229 })).toBeNull();
  });
});

describe('pickCommand numbered bindings', () => {
  const pages: DispatchableCommand<When>[] = [{ id: 'page.overview', defaultKey: 'mod+alt+1' }];

  it('matches the physical Digit1 key when the layout produces "&" (AZERTY Ctrl+Alt+1)', () => {
    const azerty = keyEvent({ key: '&', code: 'Digit1', ctrlKey: true, altKey: true });
    expect(pick(azerty, { commands: pages })?.id).toBe('page.overview');
  });

  it('matches a shifted digit that produces "1" (Shift ignored for digit bindings)', () => {
    const shifted = keyEvent({ key: '1', code: 'Digit1', ctrlKey: true, altKey: true, shiftKey: true });
    expect(pick(shifted, { commands: pages })?.id).toBe('page.overview');
  });

  it('ignores keypad digits (Ctrl+Alt+Numpad1 is window tiling on some Linux desktops)', () => {
    const keypad = keyEvent({ key: '1', code: 'Numpad1', ctrlKey: true, altKey: true });
    expect(pick(keypad, { commands: pages })).toBeNull();
  });
});

describe('pickCommand modifier strictness', () => {
  it('rejects extra unsupported modifiers', () => {
    // Ctrl+Cmd+K on a Mac must not match Cmd+K.
    expect(pick(keyEvent({ key: 'k', code: 'KeyK', metaKey: true, ctrlKey: true }), { isMac: true })).toBeNull();
    // Cmd+K on Windows must not match Ctrl+K.
    expect(pick(keyEvent({ key: 'k', code: 'KeyK', metaKey: true }), { isMac: false })).toBeNull();
  });
});

describe('pickCommand resolution', () => {
  it('honors the when condition', () => {
    const stop = keyEvent({ key: 'x', code: 'KeyX', ctrlKey: true, shiftKey: true });
    expect(pick(stop, { when: { turnRunning: true } })?.id).toBe('chat.stop');
    expect(pick(stop, { when: { turnRunning: false } })).toBeNull();
  });

  it('applies remaps over defaults and unassigns on null', () => {
    expect(pick(modK(), { remaps: { 'palette.open': 'mod+p' } })).toBeNull();
    expect(pick(keyEvent({ key: 'p', code: 'KeyP', ctrlKey: true }), { remaps: { 'palette.open': 'mod+p' } })?.id).toBe('palette.open');
    expect(pick(modK(), { remaps: { 'palette.open': null } })).toBeNull();
  });

  it('first match in registry order wins on a binding conflict', () => {
    const conflicting: DispatchableCommand<When>[] = [
      { id: 'first', defaultKey: 'mod+k' },
      { id: 'second', defaultKey: 'mod+k' }
    ];
    expect(pick(modK(), { commands: conflicting })?.id).toBe('first');
  });

  it('returns null when nothing matches', () => {
    expect(pick(keyEvent({ key: 'z', code: 'KeyZ', ctrlKey: true }))).toBeNull();
    expect(pick(keyEvent({ key: 'Meta', metaKey: true }))).toBeNull();
  });
});

describe('parseCombo sanity for dispatch inputs', () => {
  it('every base command default parses', () => {
    for (const command of baseCommands) expect(parseCombo(command.defaultKey)).not.toBeNull();
  });
});
