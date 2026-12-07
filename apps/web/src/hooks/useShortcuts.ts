import { useEffect, useRef } from 'react';
import { combosEqual, eventToCombo, hasModifier, isEditableTarget, resolveBindings } from '../lib/shortcuts.js';
import type { Command, CommandWhen } from '../lib/commands.js';

/**
 * Global shortcut engine. One window keydown listener resolves the event to a
 * combo (Cmd on Mac, Ctrl elsewhere), skips plain keys while the event target
 * is an editable element, and runs the first registry command whose resolved
 * binding matches and whose `when` condition holds. Registry order breaks
 * conflicts deterministically; conflicts are surfaced in Settings.
 */
export function useShortcuts(options: {
  commands: Command[];
  remaps: Record<string, string | null>;
  getWhen: () => CommandWhen;
  isMac: boolean;
}): void {
  const stateRef = useRef(options);
  stateRef.current = options;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const { commands, remaps, getWhen, isMac } = stateRef.current;
      const combo = eventToCombo(event, isMac);
      if (!combo) return;
      // Shortcuts without a modifier never fire while typing in an input.
      if (isEditableTarget(event.target) && !hasModifier(combo)) return;
      const bindings = resolveBindings(commands, remaps);
      const when = getWhen();
      for (const command of commands) {
        const bound = bindings[command.id];
        if (!bound || !combosEqual(bound, combo)) continue;
        if (command.when && !command.when(when)) continue;
        event.preventDefault();
        command.run();
        return;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
