import { useEffect, useRef } from 'react';
import { pickCommand } from '../lib/dispatch.js';
import type { Command, CommandWhen } from '../lib/commands.js';

/**
 * Global shortcut engine. One window keydown listener; the decision itself
 * lives in the pure `pickCommand` (lib/dispatch.ts): typing guards, the
 * editable-target guard, modal scoping (under an open modal `<dialog>` only
 * the command that owns it may run), and first-match-wins dispatch over the
 * remapped bindings.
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
      // Modal presence is tracked separately from ownership: a modal labelled
      // only via aria-labelledby has no aria-label, but still blocks every
      // command. The topmost modal is the last one in the :modal list.
      const modals = Array.from(document.querySelectorAll('dialog:modal'));
      const top = modals[modals.length - 1] ?? null;
      const command = pickCommand({
        event,
        target: event.target,
        commands,
        remaps,
        when: getWhen(),
        modalOpen: modals.length > 0,
        modalOwner: top ? top.getAttribute('aria-label') : null,
        isMac
      });
      if (!command) return;
      event.preventDefault();
      command.run();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
