import { useEffect, useMemo, useRef } from 'react';
import { X } from 'lucide-react';
import { formatCombo, isMacPlatform, resolveBindings } from '../lib/shortcuts.js';
import type { Command } from '../lib/commands.js';

const GROUP_TITLES: Record<string, string> = { palette: 'Commands', shortcuts: 'Commands', chat: 'Chat', page: 'Pages' };

/**
 * Shortcuts help view: every registered command with its current binding
 * (remaps applied), grouped by command family. Native modal dialog, so focus
 * is trapped and Escape closes it; always mounted and closed via close() so
 * focus returns to the opener.
 */
export function ShortcutsHelpDialog({ open, onClose, commands, remaps }: { open: boolean; onClose: () => void; commands: Command[]; remaps: Record<string, string | null> }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open) {
      if (!element.open) element.showModal();
    } else if (element.open) {
      element.close();
    }
  }, [open]);
  const isMac = useMemo(() => isMacPlatform(), []);
  const bindings = useMemo(() => resolveBindings(commands, remaps), [commands, remaps]);

  const groups = useMemo(() => {
    const map = new Map<string, Command[]>();
    for (const command of commands) {
      const family = command.id.split('.')[0] ?? 'other';
      const list = map.get(family) ?? [];
      list.push(command);
      map.set(family, list);
    }
    return [...map.entries()].map(([family, list]) => ({ title: GROUP_TITLES[family] ?? family, commands: list }));
  }, [commands]);

  return (
    <dialog ref={dialog} onClose={onClose} aria-label="Keyboard shortcuts"
      className="card w-[min(30rem,calc(100vw-2rem-env(safe-area-inset-left)-env(safe-area-inset-right)))] max-h-[80dvh] p-0 backdrop:bg-scrim/70">
      <div className="flex max-h-[80dvh] flex-col">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-subtle p-4">
          <h2 className="text-sm font-semibold text-primary">Keyboard shortcuts</h2>
          <button type="button" onClick={() => dialog.current?.close()} aria-label="Close shortcuts help" className="inline-flex min-h-11 min-w-11 items-center justify-center text-muted hover:text-primary">
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <p className="mb-3 text-xs text-secondary">
            {isMac ? 'Cmd is ⌘, Option is ⌥, Shift is ⇧.' : 'Mod is Ctrl.'} Remap any binding in Settings → General → Keyboard shortcuts. Shortcuts without a modifier do not fire while typing.
          </p>
          {groups.map((group) => (
            <section key={group.title} className="mb-4 last:mb-0" aria-label={group.title}>
              <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted">{group.title}</h3>
              <ul className="divide-y divide-subtle rounded-md border border-subtle">
                {group.commands.map((command) => {
                  const binding = bindings[command.id];
                  return (
                    <li key={command.id} className="flex items-center justify-between gap-3 px-3 py-2">
                      <span className="text-sm text-primary">{command.label}</span>
                      <kbd className="shrink-0 rounded border border-subtle bg-raised px-1.5 py-0.5 font-mono text-[11px] text-secondary">
                        {binding ? formatCombo(binding, isMac) : 'Not bound'}
                      </kbd>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </dialog>
  );
}
