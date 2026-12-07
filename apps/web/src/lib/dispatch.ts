/**
 * The shortcut dispatch decision, extracted as a pure function so the rules
 * are testable without a DOM: typing guards (AltGraph, IME composition,
 * key repeat), the editable-target guard, modal-dialog scoping, and
 * first-match-wins resolution over remapped bindings.
 */
import { eventToCombo, hasModifier, isEditableTarget, matchesBinding, resolveBindings, shouldIgnoreKeyEvent, type KeyEventLike } from './shortcuts.js';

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
  /** Whether any modal <dialog> is open (even one labelled only via
   * aria-labelledby, which has no aria-label to match an owner against). */
  modalOpen: boolean;
  /** Aria-label of the topmost open modal dialog, or null. */
  modalOwner: string | null;
  isMac: boolean;
}

/**
 * The command a keydown should run, or null. Rules, in order:
 * - never an event another handler already prevented, a key repeat, an IME
 *   composition (incl. the keyCode-229 boundary), or one with AltGraph held
 *   (AltGr reports as Ctrl+Alt on Windows and would otherwise fire mod+alt
 *   bindings while typing a character);
 * - never a plain key or a Shift+arrow selection chord on an editable target;
 * - never underneath an open modal dialog, except the command that owns the
 *   topmost one (a modal labelled only via aria-labelledby owns nothing, so
 *   everything is blocked under it);
 * - the first registry command whose resolved binding matches (numbered
 *   bindings match the physical digit key, see matchesBinding) and whose
 *   `when` condition holds wins (conflicts resolve by registry order).
 */
export function pickCommand<C extends DispatchableCommand<W>, W>(input: DispatchInput<C, W>): C | null {
  const { event, target, commands, remaps, when, modalOpen, modalOwner, isMac } = input;
  if (shouldIgnoreKeyEvent(event)) return null;
  const combo = eventToCombo(event, isMac);
  if (!combo) return null;
  const extendsSelection = combo.shift && combo.key.startsWith('arrow');
  if (isEditableTarget(target) && (!hasModifier(combo) || extendsSelection)) return null;
  const bindings = resolveBindings(commands, remaps);
  for (const command of commands) {
    if (modalOpen && command.dialog !== modalOwner) continue;
    const bound = bindings[command.id];
    if (!bound || !matchesBinding(bound, event, combo)) continue;
    if (command.when && !command.when(when)) continue;
    return command;
  }
  return null;
}
