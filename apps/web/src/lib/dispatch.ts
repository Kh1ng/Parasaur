/**
 * The shortcut dispatch decision, extracted as a pure function so the rules
 * are testable without a DOM: typing guards (AltGraph, IME composition,
 * key repeat), the editable-target guard, modal-dialog scoping, and
 * first-match-wins resolution over remapped bindings.
 */
import { combosEqual, eventToCombo, hasModifier, isEditableTarget, resolveBindings, type KeyEventLike } from './shortcuts.js';

export interface DispatchableCommand<W> {
  id: string;
  defaultKey: string;
  /** Aria-label of the modal dialog this command owns (and may toggle while
   * it is open); all other commands are suppressed underneath a modal. */
  dialog?: string;
  when?: (when: W) => boolean;
}

export interface DispatchInput<C extends DispatchableCommand<W>, W> {
  event: KeyEventLike;
  target: unknown;
  commands: readonly C[];
  remaps: Record<string, string | null>;
  when: W;
  /** Aria-label of the currently open modal dialog, or null. */
  modalOwner: string | null;
  isMac: boolean;
}

/**
 * The command a keydown should run, or null. Rules, in order:
 * - never on key repeat, during IME composition, or with AltGraph held
 *   (AltGr reports as Ctrl+Alt on Windows and would otherwise fire mod+alt
 *   bindings while typing a character);
 * - never a plain key while the target is an editable element;
 * - never underneath an open modal dialog, except the command that owns it;
 * - the first registry command whose resolved binding matches and whose
 *   `when` condition holds wins (conflicts resolve by registry order).
 */
export function pickCommand<C extends DispatchableCommand<W>, W>(input: DispatchInput<C, W>): C | null {
  const { event, target, commands, remaps, when, modalOwner, isMac } = input;
  if (event.repeat) return null;
  if (event.isComposing) return null;
  if (event.getModifierState?.('AltGraph')) return null;
  const combo = eventToCombo(event, isMac);
  if (!combo) return null;
  if (isEditableTarget(target) && !hasModifier(combo)) return null;
  const bindings = resolveBindings(commands, remaps);
  for (const command of commands) {
    if (modalOwner !== null && command.dialog !== modalOwner) continue;
    const bound = bindings[command.id];
    if (!bound || !combosEqual(bound, combo)) continue;
    if (command.when && !command.when(when)) continue;
    return command;
  }
  return null;
}
