import { useEffect, useMemo, useState } from 'react';
import { Keyboard, RotateCcw } from 'lucide-react';
import { COMMAND_DEFS, planOverwrite } from '../lib/commands.js';
import { combosEqual, comboKey, eventToCombo, findConflicts, formatCombo, hasModifier, isMacPlatform, parseCombo, resolveBindings, shouldIgnoreKeyEvent, validateBinding } from '../lib/shortcuts.js';
import { useUiStore } from '../store/uiStore.js';

/**
 * Settings card for remapping shortcuts. Bindings persist in localStorage
 * (`gah-shortcuts`) like the other per-user web settings. Recording captures
 * the next keydown (Escape cancels, a modified Backspace unassigns) and
 * validates before saving: the combo must round-trip through the same parser
 * the loader uses, and it needs a modifier unless the key is on the plain-key
 * allow-list. A conflict with another command is shown with that command's
 * label and confirmed before the binding is saved. Conflicts between current
 * bindings are detected and shown, and each row plus the whole list can be
 * reset to defaults.
 */
export function ShortcutsSettingsSection() {
  const remaps = useUiStore((state) => state.shortcutRemaps);
  const setShortcutBinding = useUiStore((state) => state.setShortcutBinding);
  const setShortcutBindings = useUiStore((state) => state.setShortcutBindings);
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
  const [recordError, setRecordError] = useState<string | null>(null);
  const [pendingConflict, setPendingConflict] = useState<{ id: string; combo: string; otherLabel: string } | null>(null);

  useEffect(() => {
    if (!recordingId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // Same guard as dispatch and the palette, checked before preventing
      // default so an AltGraph character or IME event still reaches the page.
      if (shouldIgnoreKeyEvent(event)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        setRecordingId(null);
        setRecordError(null);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const combo = eventToCombo(event, isMac);
      if (!combo) return;
      const key = comboKey(combo);
      const parsed = parseCombo(key);
      // One validation rule for recorded and stored bindings.
      if (!parsed || !combosEqual(parsed, combo)) {
        setRecordError('That key cannot be saved as a shortcut.');
        setRecordingId(null);
        return;
      }
      const validation = validateBinding(combo);
      if (!validation.ok) {
        setRecordError(validation.reason);
        setRecordingId(null);
        return;
      }
      if (combo.key === 'backspace' && hasModifier(combo)) {
        setShortcutBinding(recordingId, null);
        setRecordingId(null);
        return;
      }
      // Show the conflicting command's label before saving, not after.
      const conflicting = COMMAND_DEFS.find((def) => def.id !== recordingId && bindings[def.id] && combosEqual(bindings[def.id]!, combo));
      if (conflicting) {
        setPendingConflict({ id: recordingId, combo: key, otherLabel: conflicting.label });
        setRecordingId(null);
        return;
      }
      setShortcutBinding(recordingId, key);
      setRecordingId(null);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [recordingId, isMac, bindings, setShortcutBinding]);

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
              {formatCombo(conflict.combo, isMac)} is bound to {conflict.ids.map((id) => COMMAND_DEFS.find((def) => def.id === id)?.label ?? id).join(' and ')}.
            </span>
          ))}
        </p>
      )}
      {pendingConflict && (
        <p role="alert" className="badge-warning mb-3 flex flex-wrap items-center gap-2 px-2.5 py-1.5 text-xs">
          <span>{formatCombo(parseCombo(pendingConflict.combo)!, isMac)} already runs “{pendingConflict.otherLabel}”.</span>
          <button type="button" className="btn-secondary !px-2 !py-0.5 text-[11px]" onClick={() => {
            // One update: assign the new owner and clear every conflicting
            // binding, so the old owner does not keep the chord.
            setShortcutBindings(planOverwrite(COMMAND_DEFS, remaps, pendingConflict.id, pendingConflict.combo));
            setPendingConflict(null);
          }}>Overwrite</button>
          <button type="button" className="btn-secondary !px-2 !py-0.5 text-[11px]" onClick={() => setPendingConflict(null)}>Cancel</button>
        </p>
      )}
      {recordError && <p role="alert" className="badge-warning mb-3 px-2.5 py-1.5 text-xs">{recordError}</p>}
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
                  onClick={() => { setRecordingId(recording ? null : def.id); setRecordError(null); setPendingConflict(null); }}>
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
