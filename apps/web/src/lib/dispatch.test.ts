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

  it('fires plain keys on non-editable targets', () => {
    expect(pick(keyEvent({ key: '/', code: 'Slash' }), { target: { tagName: 'BUTTON' } })?.id).toBe('chat.focusComposer');
  });
});

describe('pickCommand modal scoping', () => {
  it('under an open modal, only the owning command may run', () => {
    expect(pick(modK(), { modalOwner: 'Command palette' })?.id).toBe('palette.open');
    expect(pick(keyEvent({ key: 'n', code: 'KeyN', ctrlKey: true, altKey: true }), { modalOwner: 'Command palette' })).toBeNull();
    expect(pick(modK(), { modalOwner: 'Session: abc' })).toBeNull();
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
