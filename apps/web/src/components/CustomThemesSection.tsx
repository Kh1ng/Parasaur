import { useEffect, useId, useState } from 'react';
import { Check, Copy, Download, Pencil, Plus, AlertTriangle, Trash2, Upload } from 'lucide-react';
import {
  AA_CONTRAST_MIN, exportThemeFile, importThemeFile, MAX_CUSTOM_THEMES, MAX_NAME_LENGTH,
  parseColor, textOnPageContrast, uniqueThemeId,
} from '../lib/customThemes.js';
import { applyCustomTheme, applyThemeSelection, BUILTIN_TOKENS, THEMES, THEME_TOKENS, toTriplet, tripletToHex, type CustomTheme, type ThemeToken } from '../lib/themes.js';
import { useUiStore } from '../store/uiStore.js';

/** Editable tokens with their UI names. */
const TOKEN_GROUPS: { title: string; entries: readonly (readonly [ThemeToken, string])[] }[] = [
  { title: 'Surfaces', entries: [['surface-page', 'Page'], ['surface-card', 'Card'], ['surface-raised', 'Raised'], ['border-subtle', 'Border'], ['overlay', 'Hover tint'], ['scrim', 'Backdrop']] },
  { title: 'Text', entries: [['ink-primary', 'Primary'], ['ink-secondary', 'Secondary'], ['ink-muted', 'Muted']] },
  { title: 'Status', entries: [['status-good', 'Good'], ['status-warning', 'Warning'], ['status-serious', 'Serious'], ['status-critical', 'Critical'], ['status-unknown', 'Unknown']] },
  { title: 'Buttons', entries: [['accent', 'Accent'], ['accent-fill', 'Accent fill'], ['on-fill', 'Text on fill'], ['critical-fill', 'Critical fill']] },
  { title: 'Chart series', entries: THEME_TOKENS.slice(18).map((token) => [token, `Series ${Number(token.slice(7))}`] as const) },
];

interface Draft {
  theme: CustomTheme;
  isNew: boolean;
}

function downloadThemeFile(theme: CustomTheme): void {
  const url = URL.createObjectURL(new Blob([exportThemeFile(theme)], { type: 'application/json' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${theme.id}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
}

/** Create, edit, import and export custom themes. Editing applies the draft
 * live so the Settings page itself is the preview. */
export function CustomThemesSection() {
  const { theme, customThemes, saveCustomThemes, setTheme } = useUiStore();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [baseId, setBaseId] = useState<string>(`builtin:${THEMES[0].id}`);
  const fileInputId = useId();

  // The draft is applied live; closing the editor restores the selection.
  useEffect(() => {
    if (!draft) return;
    applyCustomTheme(draft.theme);
    return () => {
      const { theme: current, customThemes: list } = useUiStore.getState();
      applyThemeSelection(current, list);
    };
  }, [draft]);

  function baseTokens(): { label: string; scheme: 'dark' | 'light'; tokens: Record<ThemeToken, string> } {
    if (baseId.startsWith('custom:')) {
      const custom = customThemes.find((entry) => entry.id === baseId.slice('custom:'.length));
      if (custom) return { label: custom.label, scheme: custom.scheme, tokens: { ...custom.tokens } };
    }
    const builtin = THEMES.find((entry) => `builtin:${entry.id}` === baseId) ?? THEMES[0];
    return { label: builtin.label, scheme: builtin.scheme, tokens: { ...BUILTIN_TOKENS[builtin.id] } };
  }

  function startDuplicate(): void {
    setError(null);
    const base = baseTokens();
    const label = `${base.label} copy`.slice(0, MAX_NAME_LENGTH);
    setDraft({ isNew: true, theme: { id: uniqueThemeId(label, customThemes), label, scheme: base.scheme, tokens: base.tokens } });
  }

  function importFile(file: File): void {
    file.text().then((text) => {
      const result = importThemeFile(text);
      if ('error' in result) {
        setError(result.error);
        return;
      }
      if (customThemes.length >= MAX_CUSTOM_THEMES) {
        setError(`At most ${MAX_CUSTOM_THEMES} custom themes can be stored.`);
        return;
      }
      const theme: CustomTheme = { ...result.theme, id: uniqueThemeId(result.theme.label, customThemes) };
      const list = [...customThemes, theme];
      saveCustomThemes(list);
      setTheme(theme.id);
      setError(null);
    }).catch(() => setError('Could not read the file.'));
  }

  function saveDraft(): void {
    if (!draft) return;
    const label = draft.theme.label.trim();
    if (label.length === 0) {
      setError('The theme needs a name.');
      return;
    }
    if (draft.isNew && customThemes.length >= MAX_CUSTOM_THEMES) {
      setError(`At most ${MAX_CUSTOM_THEMES} custom themes can be stored.`);
      return;
    }
    const saved: CustomTheme = { ...draft.theme, label };
    const list = draft.isNew ? [...customThemes, saved] : customThemes.map((entry) => (entry.id === saved.id ? saved : entry));
    saveCustomThemes(list);
    setDraft(null);
    setError(null);
  }

  function deleteTheme(id: string): void {
    saveCustomThemes(customThemes.filter((entry) => entry.id !== id));
    if (draft?.theme.id === id) setDraft(null);
  }

  function setColor(token: ThemeToken, hex: string): void {
    if (!draft) return;
    const rgb = parseColor(hex);
    if (!rgb) return;
    setDraft({ ...draft, theme: { ...draft.theme, tokens: { ...draft.theme.tokens, [token]: toTriplet(rgb) } } });
  }

  const contrast = draft ? textOnPageContrast(draft.theme) : null;

  return (
    <div className="mt-4 border-t border-subtle pt-3">
      <h4 className="text-sm font-semibold text-primary">Custom themes</h4>
      <p className="mt-0.5 text-xs text-muted">Duplicate a theme, edit its colours, or import a Parasaur or VS Code theme file.</p>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label className="sr-only" htmlFor={`${fileInputId}-base`}>Theme to duplicate</label>
        <select
          id={`${fileInputId}-base`}
          value={baseId}
          onChange={(event) => setBaseId(event.target.value)}
          className="rounded-md border border-subtle bg-card px-2 py-1.5 text-sm text-primary"
        >
          <optgroup label="Built-in">
            {THEMES.map(({ id, label }) => <option key={id} value={`builtin:${id}`}>{label}</option>)}
          </optgroup>
          {customThemes.length > 0 && (
            <optgroup label="Custom">
              {customThemes.map(({ id, label }) => <option key={id} value={`custom:${id}`}>{label}</option>)}
            </optgroup>
          )}
        </select>
        <button
          type="button"
          onClick={startDuplicate}
          className="inline-flex items-center gap-1.5 rounded-md border border-subtle px-3 py-1.5 text-sm text-secondary hover:bg-overlay/5"
        >
          <Plus size={14} aria-hidden="true" />
          Duplicate
        </button>
        <label
          htmlFor={fileInputId}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-subtle px-3 py-1.5 text-sm text-secondary hover:bg-overlay/5"
        >
          <Upload size={14} aria-hidden="true" />
          Import
        </label>
        <input
          id={fileInputId}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) importFile(file);
            event.target.value = '';
          }}
        />
      </div>

      {error && <p role="alert" className="mt-2 text-sm text-critical">{error}</p>}

      {customThemes.length > 0 && (
        <ul className="mt-3 space-y-1.5">
          {customThemes.map((custom) => (
            <li key={custom.id} className="flex items-center justify-between gap-2">
              <button
                type="button"
                aria-pressed={theme === custom.id}
                onClick={() => setTheme(custom.id)}
                className={`flex-1 truncate rounded-md border px-2 py-1.5 text-left text-sm ${theme === custom.id ? 'border-transparent bg-accent-fill text-on-fill' : 'border-subtle text-secondary hover:bg-overlay/5'}`}
              >
                {custom.label}
              </button>
              <button type="button" aria-label={`Edit ${custom.label}`} onClick={() => { setError(null); setDraft({ isNew: false, theme: { ...custom, tokens: { ...custom.tokens } } }); }} className="rounded-md border border-subtle p-1.5 text-secondary hover:bg-overlay/5">
                <Pencil size={14} aria-hidden="true" />
              </button>
              <button type="button" aria-label={`Export ${custom.label}`} onClick={() => downloadThemeFile(custom)} className="rounded-md border border-subtle p-1.5 text-secondary hover:bg-overlay/5">
                <Download size={14} aria-hidden="true" />
              </button>
              <button type="button" aria-label={`Delete ${custom.label}`} onClick={() => deleteTheme(custom.id)} className="rounded-md border border-subtle p-1.5 text-secondary hover:bg-overlay/5">
                <Trash2 size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}

      {draft && (
        <div className="mt-3 rounded-md border border-subtle bg-raised p-3">
          <div className="flex flex-wrap items-center gap-2">
            <label className="sr-only" htmlFor={`${fileInputId}-name`}>Theme name</label>
            <input
              id={`${fileInputId}-name`}
              value={draft.theme.label}
              maxLength={MAX_NAME_LENGTH}
              onChange={(event) => setDraft({ ...draft, theme: { ...draft.theme, label: event.target.value } })}
              className="min-w-0 flex-1 rounded-md border border-subtle bg-card px-2 py-1.5 text-sm text-primary"
            />
            <label className="sr-only" htmlFor={`${fileInputId}-scheme`}>Scheme</label>
            <select
              id={`${fileInputId}-scheme`}
              value={draft.theme.scheme}
              onChange={(event) => setDraft({ ...draft, theme: { ...draft.theme, scheme: event.target.value === 'light' ? 'light' : 'dark' } })}
              className="rounded-md border border-subtle bg-card px-2 py-1.5 text-sm text-primary"
            >
              <option value="dark">Dark</option>
              <option value="light">Light</option>
            </select>
            <button type="button" onClick={saveDraft} className="inline-flex items-center gap-1.5 rounded-md bg-accent-fill px-3 py-1.5 text-sm text-on-fill">
              <Check size={14} aria-hidden="true" />
              Save
            </button>
            <button type="button" onClick={() => setDraft(null)} className="rounded-md border border-subtle px-3 py-1.5 text-sm text-secondary hover:bg-overlay/5">
              Cancel
            </button>
          </div>

          <p className="mt-2 flex items-center gap-1.5 text-xs text-muted">
            <Copy size={12} aria-hidden="true" />
            Live preview: the app shows this theme while you edit.
          </p>
          {contrast !== null && contrast < AA_CONTRAST_MIN && (
            <p role="alert" className="mt-1 flex items-center gap-1.5 text-xs text-warning">
              <AlertTriangle size={12} aria-hidden="true" />
              Primary text on the page is {contrast.toFixed(2)}:1, below the WCAG AA minimum of {AA_CONTRAST_MIN}:1.
            </p>
          )}

          {TOKEN_GROUPS.map((group) => (
            <div key={group.title} className="mt-3">
              <p className="text-xs font-medium text-secondary">{group.title}</p>
              <div className="mt-1 grid grid-cols-2 gap-x-3 gap-y-1.5 sm:grid-cols-3">
                {group.entries.map(([token, label]) => (
                  <label key={token} className="flex items-center justify-between gap-2 text-xs text-secondary">
                    {label}
                    <input
                      type="color"
                      aria-label={`${draft.theme.label}: ${label}`}
                      value={tripletToHex(draft.theme.tokens[token]) ?? '#000000'}
                      onChange={(event) => setColor(token, event.target.value)}
                      className="h-6 w-8 cursor-pointer rounded border border-subtle bg-transparent p-0.5"
                    />
                  </label>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
