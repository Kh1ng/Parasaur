import { useId, useRef, useState } from 'react';
import { Check, Copy, Download, Pencil, Plus, AlertTriangle, Trash2, Upload } from 'lucide-react';
import {
  AA_CONTRAST_MIN, contrastWarnings, exportThemeFile, importThemeFile, MAX_CUSTOM_THEMES, MAX_IMPORT_BYTES,
  MAX_NAME_LENGTH, parseColor, uniqueThemeId,
} from '../lib/customThemes.js';
import { BUILTIN_TOKENS, DEFAULT_THEME, isTheme, THEMES, THEME_TOKENS, toTriplet, tripletToHex, type CustomTheme, type ThemeToken } from '../lib/themes.js';
import { useUiStore } from '../store/uiStore.js';

/** Editable tokens with their UI names. */
const TOKEN_GROUPS: { title: string; entries: readonly (readonly [ThemeToken, string])[] }[] = [
  { title: 'Surfaces', entries: [['surface-page', 'Page'], ['surface-card', 'Card'], ['surface-raised', 'Raised'], ['border-subtle', 'Border'], ['overlay', 'Hover tint'], ['scrim', 'Backdrop']] },
  { title: 'Text', entries: [['ink-primary', 'Primary'], ['ink-secondary', 'Secondary'], ['ink-muted', 'Muted']] },
  { title: 'Status', entries: [['status-good', 'Good'], ['status-warning', 'Warning'], ['status-serious', 'Serious'], ['status-critical', 'Critical'], ['status-unknown', 'Unknown']] },
  { title: 'Buttons', entries: [['accent', 'Accent'], ['accent-fill', 'Accent fill'], ['on-fill', 'Text on fill'], ['critical-fill', 'Critical fill']] },
  { title: 'Chart series', entries: THEME_TOKENS.slice(18).map((token) => [token, `Series ${Number(token.slice(7))}`] as const) },
];

// Fixed colours, independent of the theme being previewed or applied: the
// editor and the reset control must stay readable, focusable and cancellable
// whatever the draft — or an applied custom accent — does elsewhere.
const PANEL_STYLE = { backgroundColor: '#141414', borderColor: '#3a3a3a', color: '#e8e8e2' } as const;
const PANEL_INPUT_STYLE = { backgroundColor: '#0d0d0d', borderColor: '#4a4a4a', color: '#f2f2ec' } as const;
const PANEL_PRIMARY_STYLE = { backgroundColor: '#1e62b4', color: '#ffffff' } as const;
const PANEL_SECONDARY_STYLE = { borderColor: '#4a4a4a', color: '#e8e8e2' } as const;
const WARNING_STYLE = { color: '#fab219' } as const;
/** The focus ring colour for every fixed-colour control: the global focus
 * style follows the theme accent, which a custom accent can hide. */
const FIXED_FOCUS = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1e62b4]';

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

/** Create, edit, import and export custom themes. The draft never touches
 * the document: it is shown in a scoped sample inside the editor, so an
 * unreadable draft cannot hide the app it is being edited in. Selecting a
 * theme below the readability floor is refused by the store and the reason
 * is shown here. */
export function CustomThemesSection() {
  const { theme, customThemes, storageErrors, themeError, saveCustomThemes, setTheme } = useUiStore();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [baseId, setBaseId] = useState<string>(`builtin:${THEMES[0].id}`);
  const controlsId = useId();
  const fileInput = useRef<HTMLInputElement>(null);

  const storageError = Object.values(storageErrors).join(' ');
  const alert = error ?? themeError ?? (storageError.length > 0 ? storageError : null);
  const rgb = (token: ThemeToken): string => `rgb(${draft?.theme.tokens[token] ?? '0 0 0'})`;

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
    // The id is provisional: it is recomputed from the store at save time.
    setDraft({ isNew: true, theme: { id: uniqueThemeId(label, customThemes), label, scheme: base.scheme, tokens: base.tokens } });
  }

  function importFile(file: File): void {
    if (file.size > MAX_IMPORT_BYTES) {
      setError(`File is larger than ${MAX_IMPORT_BYTES} bytes.`);
      return;
    }
    setReading(true);
    file.text().then((text) => {
      const result = importThemeFile(text);
      if ('error' in result) {
        setError(result.error);
        return;
      }
      // Read the store now, not the list this callback was created with:
      // themes deleted meanwhile must not come back with the import.
      const { customThemes: current } = useUiStore.getState();
      if (current.length >= MAX_CUSTOM_THEMES) {
        setError(`At most ${MAX_CUSTOM_THEMES} custom themes can be stored.`);
        return;
      }
      setError(null);
      // Review in the editor rather than applying: the contrast checks are
      // in view, and nothing is saved until Save.
      setDraft({ isNew: true, theme: { ...result.theme, id: uniqueThemeId(result.theme.label, current) } });
    }).catch(() => setError('Could not read the file.'))
      .finally(() => setReading(false));
  }

  function saveDraft(): void {
    if (!draft) return;
    const label = draft.theme.label.trim();
    if (label.length === 0) {
      setError('The theme needs a name.');
      return;
    }
    const { customThemes: current, saveCustomThemes: commit } = useUiStore.getState();
    // Compute the id here, from the store as it is now: a draft whose id was
    // taken while it was open must not be silently dropped by the dedupe.
    const asNew = draft.isNew || !current.some((entry) => entry.id === draft.theme.id);
    if (asNew && current.length >= MAX_CUSTOM_THEMES) {
      setError(`At most ${MAX_CUSTOM_THEMES} custom themes can be stored.`);
      return;
    }
    const saved: CustomTheme = { ...draft.theme, label, id: asNew ? uniqueThemeId(label, current) : draft.theme.id };
    commit(asNew ? [...current, saved] : current.map((entry) => (entry.id === saved.id ? saved : entry)));
    setDraft(null);
    setError(null);
  }

  function deleteTheme(id: string): void {
    const { customThemes: current, saveCustomThemes: commit } = useUiStore.getState();
    commit(current.filter((entry) => entry.id !== id));
    if (draft?.theme.id === id) setDraft(null);
  }

  function setColor(token: ThemeToken, hex: string): void {
    if (!draft) return;
    const rgbColor = parseColor(hex);
    if (!rgbColor) return;
    setDraft({ ...draft, theme: { ...draft.theme, tokens: { ...draft.theme.tokens, [token]: toTriplet(rgbColor) } } });
  }

  const warnings = draft ? contrastWarnings(draft.theme.tokens) : [];

  return (
    <div className="mt-4 border-t border-subtle pt-3">
      <h4 className="text-sm font-semibold text-primary">Custom themes</h4>
      <p className="mt-0.5 text-xs text-muted">Duplicate a theme, edit its colours, or import a Parasaur or VS Code theme file. Imports open here for review before they are saved; a theme whose text is unreadable cannot be selected.</p>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label className="sr-only" htmlFor={`${controlsId}-base`}>Theme to duplicate</label>
        <select
          id={`${controlsId}-base`}
          value={baseId}
          onChange={(event) => setBaseId(event.target.value)}
          className={`rounded-md border border-subtle bg-card px-2 py-1.5 text-sm text-primary ${FIXED_FOCUS}`}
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
          disabled={reading}
          className={`inline-flex items-center gap-1.5 rounded-md border border-subtle px-3 py-1.5 text-sm text-secondary hover:bg-overlay/5 disabled:opacity-50 ${FIXED_FOCUS}`}
        >
          <Plus size={14} aria-hidden="true" />
          Duplicate
        </button>
        {/* A real button drives the hidden input: the import control is a
          keyboard tab stop, unlike a display:none file input behind a label.
          Only one import or preview at a time, so a second file can never
          silently discard the first. */}
        <button
          type="button"
          onClick={() => fileInput.current?.click()}
          disabled={draft !== null || reading}
          className={`inline-flex items-center gap-1.5 rounded-md border border-subtle px-3 py-1.5 text-sm text-secondary hover:bg-overlay/5 disabled:opacity-50 ${FIXED_FOCUS}`}
        >
          <Upload size={14} aria-hidden="true" />
          Import
        </button>
        <input
          ref={fileInput}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) importFile(file);
            event.target.value = '';
          }}
        />
        {!isTheme(theme) && (
          // Always readable: solid fill, fixed colours and its own focus ring.
          <button
            type="button"
            onClick={() => setTheme(DEFAULT_THEME)}
            style={PANEL_PRIMARY_STYLE}
            className={`rounded-md px-3 py-1.5 text-sm ${FIXED_FOCUS}`}
          >
            Use built-in {THEMES[0].label}
          </button>
        )}
      </div>

      {alert && <p role="alert" className="mt-2 text-sm text-critical">{alert}</p>}

      {customThemes.length > 0 && (
        <ul className="mt-3 space-y-1.5">
          {customThemes.map((custom) => (
            <li key={custom.id} className="flex items-center justify-between gap-2">
              <span className="flex-1 truncate rounded-md border border-subtle px-2 py-1.5 text-sm text-secondary">{custom.label}</span>
              <button type="button" aria-label={`Edit ${custom.label}`} onClick={() => { setError(null); setDraft({ isNew: false, theme: { ...custom, tokens: { ...custom.tokens } } }); }} className={`rounded-md border border-subtle p-1.5 text-secondary hover:bg-overlay/5 ${FIXED_FOCUS}`}>
                <Pencil size={14} aria-hidden="true" />
              </button>
              <button type="button" aria-label={`Export ${custom.label}`} onClick={() => downloadThemeFile(custom)} className={`rounded-md border border-subtle p-1.5 text-secondary hover:bg-overlay/5 ${FIXED_FOCUS}`}>
                <Download size={14} aria-hidden="true" />
              </button>
              <button type="button" aria-label={`Delete ${custom.label}`} onClick={() => deleteTheme(custom.id)} className={`rounded-md border border-subtle p-1.5 text-secondary hover:bg-overlay/5 ${FIXED_FOCUS}`}>
                <Trash2 size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}

      {draft && (
        <div className="mt-3 rounded-md border p-3" style={PANEL_STYLE}>
          <div className="flex flex-wrap items-center gap-2">
            <label className="sr-only" htmlFor={`${controlsId}-name`}>Theme name</label>
            <input
              id={`${controlsId}-name`}
              value={draft.theme.label}
              maxLength={MAX_NAME_LENGTH}
              onChange={(event) => setDraft({ ...draft, theme: { ...draft.theme, label: event.target.value } })}
              style={PANEL_INPUT_STYLE}
              className={`min-w-0 flex-1 rounded-md border px-2 py-1.5 text-sm ${FIXED_FOCUS}`}
            />
            <label className="sr-only" htmlFor={`${controlsId}-scheme`}>Scheme</label>
            <select
              id={`${controlsId}-scheme`}
              value={draft.theme.scheme}
              onChange={(event) => setDraft({ ...draft, theme: { ...draft.theme, scheme: event.target.value === 'light' ? 'light' : 'dark' } })}
              style={PANEL_INPUT_STYLE}
              className={`rounded-md border px-2 py-1.5 text-sm ${FIXED_FOCUS}`}
            >
              <option value="dark">Dark</option>
              <option value="light">Light</option>
            </select>
            <button type="button" onClick={saveDraft} style={PANEL_PRIMARY_STYLE} className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm ${FIXED_FOCUS}`}>
              <Check size={14} aria-hidden="true" />
              Save
            </button>
            <button type="button" onClick={() => setDraft(null)} style={PANEL_SECONDARY_STYLE} className={`rounded-md border px-3 py-1.5 text-sm ${FIXED_FOCUS}`}>
              Cancel
            </button>
          </div>

          <p className="mt-2 flex items-center gap-1.5 text-xs">
            <Copy size={12} aria-hidden="true" />
            Preview sample: only this region uses the draft's colours. The app keeps its theme until you save and select; nothing is saved before Save.
          </p>
          {warnings.map((warning) => (
            <p key={warning} role="alert" className="mt-1 flex items-center gap-1.5 text-xs" style={WARNING_STYLE}>
              <AlertTriangle size={12} aria-hidden="true" />
              {warning}
            </p>
          ))}
          {warnings.length === 0 && (
            <p className="mt-1 text-xs">
              Primary text on the page, primary text on cards, and text on buttons all meet the {AA_CONTRAST_MIN}:1 WCAG AA minimum.
            </p>
          )}

          {/* The scoped preview: a sample of the app's surfaces, coloured by
            the draft alone. It cannot take over the document, so even a
            white-on-white draft leaves the editor readable. */}
          <div
            className="mt-2 rounded-md border p-3"
            aria-label="Theme preview sample"
            style={{ backgroundColor: rgb('surface-page'), borderColor: rgb('border-subtle'), color: rgb('ink-primary') }}
          >
            <p className="text-sm font-medium">Primary text on the page</p>
            <p className="text-sm" style={{ color: rgb('ink-secondary') }}>Secondary text</p>
            <p className="text-xs" style={{ color: rgb('ink-muted') }}>Muted text</p>
            <div className="mt-2 rounded-md border p-2" style={{ backgroundColor: rgb('surface-card'), borderColor: rgb('border-subtle') }}>
              <p className="text-sm">Card text</p>
              <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs">
                <span style={{ color: rgb('status-good') }}>Good</span>
                <span style={{ color: rgb('status-warning') }}>Warning</span>
                <span style={{ color: rgb('status-serious') }}>Serious</span>
                <span style={{ color: rgb('status-critical') }}>Critical</span>
              </p>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <span className="rounded px-2 py-1 text-sm" style={{ backgroundColor: rgb('accent-fill'), color: rgb('on-fill') }}>Button</span>
              <span className="rounded px-2 py-1 text-sm" style={{ backgroundColor: rgb('critical-fill'), color: rgb('on-fill') }}>Delete</span>
              {THEME_TOKENS.slice(18).map((token) => (
                <span key={token} title={token} className="inline-block h-4 w-4 rounded-sm" style={{ backgroundColor: rgb(token) }} />
              ))}
            </div>
          </div>

          {TOKEN_GROUPS.map((group) => (
            <div key={group.title} className="mt-3">
              <p className="text-xs font-medium">{group.title}</p>
              <div className="mt-1 grid grid-cols-2 gap-x-3 gap-y-1.5 sm:grid-cols-3">
                {group.entries.map(([token, label]) => (
                  <label key={token} className="flex items-center justify-between gap-2 text-xs">
                    {label}
                    <input
                      type="color"
                      aria-label={`${draft.theme.label}: ${label}`}
                      value={tripletToHex(draft.theme.tokens[token]) ?? '#000000'}
                      onChange={(event) => setColor(token, event.target.value)}
                      style={{ borderColor: '#4a4a4a' }}
                      className={`h-6 w-8 cursor-pointer rounded border bg-transparent p-0.5 ${FIXED_FOCUS}`}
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
