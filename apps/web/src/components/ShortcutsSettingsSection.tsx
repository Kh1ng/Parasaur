import { useEffect, useMemo, useState } from 'react';
import { Keyboard, RotateCcw } from 'lucide-react';
import { COMMAND_DEFS } from '../lib/commands.js';
import { comboKey, eventToCombo, findConflicts, formatCombo, hasModifier, isMacPlatform, resolveBindings } from '../lib/shortcuts.js';
import { useUiStore } from '../store/uiStore.js';

/**
 * Settings card for remapping shortcuts. Bindings persist in localStorage
 * (`gah-shortcuts`) like the other per-user web settings. Recording captures
 * the next keydown (Escape cancels, a modified Backspace unassigns); conflicts
 * between current bindings are detected and shown, and each row plus the
 * whole list can be reset to defaults.
 */
export function ShortcutsSettingsSection() {
  const remaps = useUiStore((state) => state.shortcutRemaps);
  const setShortcutBinding = useUiStore((state) => state.setShortcutBinding);
  const clearShortcutBinding = useUiStore((state) => state.clearShortcutBinding);
  const resetShortcuts = useUiStore((state) => state.resetShortcuts);
  const setShortcutsHelpOpen = useUiStore((state) => state.setShortcutsHelpOpen);
  const isMac = useMemo(() => isMacPlatform(), []);
  const bindings = useMemo(() => resolveBindings(COMMAND_DEFS, remaps), [remaps]);
  const conflicts = useMemo(
    () => findConflicts(COMMAND_DEFS.map((def) => ({ id: def.id, combo: bindings[def.id] ?? null }))),
    [bindings]
  );
  const [recordingId, setRecordingId] = useState<string | null>(null);

  useEffect(() => {
    if (!recordingId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        setRecordingId(null);
        return;
      }
      const combo = eventToCombo(event, isMac);
      if (!combo) return;
      setShortcutBinding(recordingId, combo.key === 'backspace' && hasModifier(combo) ? null : comboKey(combo));
      setRecordingId(null);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [recordingId, isMac, setShortcutBinding]);

  return (
    <section className="card-padded max-w-2xl" aria-labelledby="shortcuts-settings-title">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 id="shortcuts-settings-title" className="flex items-center gap-2 text-sm font-semibold text-primary">
          <Keyboard size={15} className="text-muted" aria-hidden="true" /> Keyboard shortcuts
        </h3>
        <div className="flex items-center gap-2">
          <button type="button" className="btn-secondary !px-2.5 text-xs" onClick={() => setShortcutsHelpOpen(true)}>View shortcuts</button>
          <button type="button" className="btn-secondary !px-2.5 text-xs" onClick={resetShortcuts} disabled={Object.keys(remaps).length === 0}>
            <RotateCcw size={13} aria-hidden="true" /> Reset all to defaults
          </button>
        </div>
      </div>
      <p className="mb-3 text-xs text-secondary">
        Remaps are stored on this device. Shortcuts without a modifier (such as <kbd className="font-mono">/</kbd>) do not fire while typing in an input.
        When two commands claim the same keys, the one listed first wins.
      </p>
      {conflicts.length > 0 && (
        <p role="alert" className="badge-warning mb-3 px-2.5 py-1.5 text-xs">
          {conflicts.map((conflict) => (
            <span key={comboKey(conflict.combo)} className="block">
              {formatCombo(conflict.combo, isMac)} is bound to {conflict.ids.join(' and ')}.
            </span>
          ))}
        </p>
      )}
      <ul className="divide-y divide-subtle rounded-md border border-subtle">
        {COMMAND_DEFS.map((def) => {
          const binding = bindings[def.id];
          const customized = Object.prototype.hasOwnProperty.call(remaps, def.id);
          const recording = recordingId === def.id;
          return (
            <li key={def.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
              <span className="text-sm text-primary">{def.label}</span>
              <span className="flex items-center gap-1.5">
                <kbd className="rounded border border-subtle bg-raised px-1.5 py-0.5 font-mono text-[11px] text-secondary">
                  {recording ? 'Press keys…' : binding ? formatCombo(binding, isMac) : 'Not bound'}
                </kbd>
                <button type="button" className="btn-secondary !px-2 !py-0.5 text-[11px]"
                  aria-label={recording ? `Cancel recording for ${def.label}` : `Change shortcut for ${def.label}`}
                  onClick={() => setRecordingId(recording ? null : def.id)}>
                  {recording ? 'Cancel' : 'Change'}
                </button>
                {customized && (
                  <button type="button" className="btn-secondary !px-2 !py-0.5 text-[11px]"
                    aria-label={`Reset ${def.label} to its default shortcut`}
                    onClick={() => { setRecordingId(null); clearShortcutBinding(def.id); }}>
                    Reset
                  </button>
                )}
              </span>
            </li>
          );
        })}
      </ul>
      {recordingId && <p className="mt-2 text-xs text-muted">Press the new shortcut for this command. Escape cancels; {isMac ? '⌘⌫' : 'Ctrl+Backspace'} unassigns.</p>}
    </section>
  );
}
