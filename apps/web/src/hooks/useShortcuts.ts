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
      const modal = document.querySelector('dialog:modal');
      const command = pickCommand({
        event,
        target: event.target,
        commands,
        remaps,
        when: getWhen(),
        modalOwner: modal ? modal.getAttribute('aria-label') : null,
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
