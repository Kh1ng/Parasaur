/**
 * User-defined themes: validation, VS Code import, JSON export, storage and
 * contrast. Everything here treats its input as untrusted — a theme file and
 * the localStorage record it came from are attacker-controlled until every
 * colour passes `parseColor` and every field passes its cap. Nothing is ever
 * written into a style before that.
 */
import {
  BUILTIN_TOKENS, DEFAULT_THEME, isTheme, parseTriplet, THEMES, THEME_TOKENS, toTriplet,
  tripletToHex, type CustomTheme, type Theme, type ThemeToken,
} from './themes.js';

export const MAX_CUSTOM_THEMES = 20;
export const MAX_NAME_LENGTH = 40;
/** Import size cap: a theme file is a few KB; anything bigger is not a theme. */
export const MAX_IMPORT_BYTES = 256 * 1024;
export const AA_CONTRAST_MIN = 4.5;

const STORAGE_KEY = 'gah-custom-themes';
const TRIPLET_PATTERN = /^\d{1,3} \d{1,3} \d{1,3}$/;

/**
 * Validate one colour value. Accepts hex (#rgb, #rgba, #rrggbb, #rrggbbaa),
 * rgb()/rgba() and hsl()/hsla() — and nothing else. `url(...)`, `var(...)`,
 * `expression(...)`, semicolons, braces and unknown functions all fail.
 */
export function parseColor(input: unknown): { r: number; g: number; b: number } | null {
  if (typeof input !== 'string') return null;
  const value = input.trim();
  if (value.length === 0 || value.length > 64) return null;
  if (/["';{}<>]/.test(value)) return null;

  const hex = /^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(value);
  if (hex) {
    const digits = hex[1];
    if (digits.length <= 4) {
      const [r, g, b] = [0, 1, 2].map((i) => Number.parseInt(digits[i] + digits[i], 16));
      return { r, g, b };
    }
    return {
      r: Number.parseInt(digits.slice(0, 2), 16),
      g: Number.parseInt(digits.slice(2, 4), 16),
      b: Number.parseInt(digits.slice(4, 6), 16),
    };
  }

  const channel = String.raw`\d{1,3}`;
  const sep = String.raw`[\s,]+`;
  const alpha = String.raw`(?:,\s*(?:0|1|0?\.\d+)?)?`;
  const rgb = new RegExp(String.raw`^rgba?\(\s*(${channel})${sep}(${channel})${sep}(${channel})\s*${alpha}\s*\)$`).exec(value);
  if (rgb) {
    const [r, g, b] = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
    return [r, g, b].some((c) => c > 255) ? null : { r, g, b };
  }

  const hsl = new RegExp(String.raw`^hsla?\(\s*(\d{1,3})(?:deg)?${sep}(\d{1,3})%${sep}(\d{1,3})%\s*${alpha}\s*\)$`).exec(value);
  if (hsl) {
    const [h, s, l] = [Number(hsl[1]), Number(hsl[2]), Number(hsl[3])];
    if (h > 360 || s > 100 || l > 100) return null;
    return hslToRgb(h, s, l);
  }

  return null;
}

function hslToRgb(h: number, s: number, l: number): { r: number; g: number; b: number } {
  const sat = s / 100;
  const light = l / 100;
  const c = (1 - Math.abs(2 * light - 1)) * sat;
  const hp = h / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const [r1, g1, b1] = hp < 1 ? [c, x, 0] : hp < 2 ? [x, c, 0] : hp < 3 ? [0, c, x]
    : hp < 4 ? [0, x, c] : hp < 5 ? [x, 0, c] : [c, 0, x];
  const m = light - c / 2;
  return {
    r: Math.round((r1 + m) * 255),
    g: Math.round((g1 + m) * 255),
    b: Math.round((b1 + m) * 255),
  };
}

/** A CSS colour string for one token, or null if it is not a safe colour. */
export function tokenColor(value: unknown): string | null {
  const rgb = parseColor(value);
  return rgb ? toTriplet(rgb) : null;
}

/** Index of the first character at or after `from` that is neither whitespace
 * nor a comment. */
function significantIndex(text: string, from: number): number {
  let i = from;
  while (i < text.length) {
    const char = text[i];
    if (/\s/.test(char)) {
      i++;
      continue;
    }
    if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (char === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    return i;
  }
  return text.length;
}

/** Parse JSON with `//` and `/* *\/` comments and trailing commas, which VS
 * Code theme files commonly carry. Returns null when it is not JSON at all. */
export function parseJsonc(text: string): unknown | null {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      out += char;
      if (char === '\\') {
        out += text[i + 1] ?? '';
        i++;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (char === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    // A comma is trailing when only comments and whitespace separate it from
    // the closing bracket, so the lookahead has to skip comments too.
    if (char === ',') {
      const next = text[significantIndex(text, i + 1)];
      if (next === '}' || next === ']') continue;
    }
    out += char;
  }
  try {
    return JSON.parse(out);
  } catch {
    return null;
  }
}

/** The nearest built-in theme to fall back to: Light for light themes, Dark for everything else. */
export function fallbackTheme(scheme: 'dark' | 'light'): Theme {
  return scheme === 'light' ? 'light' : DEFAULT_THEME;
}

/** VS Code theme `colors` keys mapped onto Parasaur tokens. First key whose
 * value is a valid colour wins; tokens without one fall back to the nearest
 * built-in theme. */
const VSCODE_TOKEN_MAP: Record<ThemeToken, readonly string[]> = {
  'surface-page': ['editor.background'],
  'surface-card': ['sideBar.background', 'editorGroup.background'],
  'surface-raised': ['editorWidget.background', 'panel.background'],
  'border-subtle': ['editorGroup.border', 'contrastBorder'],
  'overlay': [],
  'scrim': [],
  'ink-primary': ['editor.foreground', 'foreground'],
  'ink-secondary': ['descriptionForeground', 'sideBarTitle.foreground'],
  'ink-muted': ['descriptionForeground'],
  'status-good': ['gitDecoration.addedResourceForeground', 'terminal.ansiGreen'],
  'status-warning': ['editorWarning.foreground', 'terminal.ansiYellow'],
  'status-serious': ['gitDecoration.modifiedResourceForeground'],
  'status-critical': ['editorError.foreground', 'gitDecoration.deletedResourceForeground'],
  'status-unknown': ['descriptionForeground'],
  'accent': ['focusBorder', 'textLink.foreground'],
  'accent-fill': ['button.background', 'focusBorder'],
  'critical-fill': ['editorError.foreground'],
  'on-fill': ['button.foreground'],
  'series-1': ['terminal.ansiBlue'],
  'series-2': ['terminal.ansiCyan'],
  'series-3': ['terminal.ansiYellow'],
  'series-4': ['terminal.ansiGreen'],
  'series-5': ['terminal.ansiMagenta'],
  'series-6': ['terminal.ansiRed'],
  'series-7': ['terminal.ansiBrightMagenta'],
  'series-8': ['terminal.ansiBrightYellow'],
};

export type ImportResult = { theme: CustomTheme } | { error: string };

function labelFromName(name: unknown): string | null {
  if (typeof name !== 'string' || name.trim().length === 0) return null;
  return name.trim().slice(0, MAX_NAME_LENGTH);
}

function schemeFromValue(value: unknown, fallback: 'dark' | 'light'): 'dark' | 'light' {
  return value === 'light' ? 'light' : fallback;
}

/** Import a VS Code colour theme: map `colors` onto Parasaur tokens, and fill
 * every unmapped token from the nearest built-in theme (by the theme's type). */
export function importVscodeTheme(source: Record<string, unknown>): ImportResult {
  const colors = source.colors;
  const label = labelFromName(source.name) ?? 'Imported theme';
  if (typeof colors !== 'object' || colors === null || Array.isArray(colors)) {
    return { error: 'Not a VS Code theme: no "colors" object.' };
  }
  const scheme = schemeFromValue(source.type, 'dark');
  const fallback = BUILTIN_TOKENS[fallbackTheme(scheme)];
  const table = colors as Record<string, unknown>;
  const tokens = {} as Record<ThemeToken, string>;
  for (const token of THEME_TOKENS) {
    let mapped: string | null = null;
    for (const key of VSCODE_TOKEN_MAP[token]) {
      mapped = tokenColor(table[key]);
      if (mapped) break;
    }
    tokens[token] = mapped ?? fallback[token];
  }
  return { theme: { id: '', label, scheme, tokens } };
}

/** Import Parasaur's own export format. Every explicit colour must validate;
 * missing tokens are filled from the nearest built-in theme. */
export function importParasaurTheme(source: Record<string, unknown>): ImportResult {
  const label = labelFromName(source.label);
  if (!label) return { error: 'Missing or empty theme name.' };
  if (source.scheme !== 'dark' && source.scheme !== 'light') {
    return { error: 'Scheme must be "dark" or "light".' };
  }
  const scheme = source.scheme;
  const raw = source.tokens;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { error: 'Missing "tokens" object.' };
  }
  const table = raw as Record<string, unknown>;
  for (const key of Object.keys(table)) {
    if (!THEME_TOKENS.includes(key as ThemeToken)) continue;
    if (parseColor(table[key]) === null) return { error: `"${key}" is not a valid colour.` };
  }
  const fallback = BUILTIN_TOKENS[fallbackTheme(scheme)];
  const tokens = {} as Record<ThemeToken, string>;
  for (const token of THEME_TOKENS) tokens[token] = tokenColor(table[token]) ?? fallback[token];
  return { theme: { id: '', label, scheme, tokens } };
}

/** Detect which format a theme file is and import it. */
export function importThemeFile(text: string): ImportResult {
  if (text.length > MAX_IMPORT_BYTES) return { error: `File is larger than ${MAX_IMPORT_BYTES} bytes.` };
  const source = parseJsonc(text);
  if (typeof source !== 'object' || source === null || Array.isArray(source)) {
    return { error: 'Not a JSON theme file.' };
  }
  const hasVscodeColors = typeof (source as Record<string, unknown>).colors === 'object';
  return hasVscodeColors
    ? importVscodeTheme(source as Record<string, unknown>)
    : importParasaurTheme(source as Record<string, unknown>);
}

/** Export format: values as `#rrggbb`, readable by hand and re-importable. */
export function exportThemeFile(theme: CustomTheme): string {
  const tokens: Record<string, string> = {};
  for (const token of THEME_TOKENS) tokens[token] = tripletToHex(theme.tokens[token]) ?? '#000000';
  return JSON.stringify({ kind: 'parasaur-theme', id: theme.id, label: theme.label, scheme: theme.scheme, tokens }, null, 2);
}

/** A slug for a new theme id that collides with no built-in or existing id. */
export function uniqueThemeId(label: string, existing: readonly CustomTheme[]): string {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'theme';
  const taken = new Set<string>(existing.map((theme) => theme.id));
  for (const { id } of THEMES) taken.add(id);
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** One stored entry: keep it only if every field is valid. Anything else — a
 * corrupt record, an unknown token, a non-colour — makes the whole theme drop,
 * so a broken store degrades to the built-in themes instead of breaking load. */
export function sanitizeTheme(entry: unknown): CustomTheme | null {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
  const { id, label, scheme } = entry as Record<string, unknown>;
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || isTheme(id)) return null;
  if (typeof label !== 'string' || label.trim().length === 0 || label.length > MAX_NAME_LENGTH) return null;
  if (scheme !== 'dark' && scheme !== 'light') return null;
  const raw = (entry as Record<string, unknown>).tokens;
  if (typeof raw !== 'object' || raw === null) return null;
  const tokens = {} as Record<ThemeToken, string>;
  for (const token of THEME_TOKENS) {
    const value = (raw as Record<string, unknown>)[token];
    if (typeof value !== 'string' || !TRIPLET_PATTERN.test(value.trim())) return null;
    if (parseTriplet(value) === null) return null;
    tokens[token] = value.trim();
  }
  return { id, label: label.trim(), scheme, tokens };
}

/** Read the stored custom themes. Corrupt storage yields an empty list, never an error. */
export function readCustomThemes(storage: Pick<Storage, 'getItem'>): CustomTheme[] {
  let raw: string | null = null;
  try {
    raw = storage.getItem(STORAGE_KEY);
  } catch {
    return [];
  }
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const themes: CustomTheme[] = [];
  const ids = new Set<string>();
  for (const entry of parsed.slice(0, MAX_CUSTOM_THEMES)) {
    const theme = sanitizeTheme(entry);
    if (theme && !ids.has(theme.id)) {
      ids.add(theme.id);
      themes.push(theme);
    }
  }
  return themes;
}

/** Persist custom themes; the stored record is always the sanitized list. */
export function writeCustomThemes(storage: Pick<Storage, 'setItem'>, themes: readonly CustomTheme[]): CustomTheme[] {
  const clean: CustomTheme[] = [];
  const ids = new Set<string>();
  for (const entry of themes.slice(0, MAX_CUSTOM_THEMES)) {
    const theme = sanitizeTheme(entry);
    if (theme && !ids.has(theme.id)) {
      ids.add(theme.id);
      clean.push(theme);
    }
  }
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // A full or blocked store keeps the theme for this session only.
  }
  return clean;
}

/** WCAG relative luminance and contrast ratio. */
export function contrastRatio(foreground: { r: number; g: number; b: number }, background: { r: number; g: number; b: number }): number {
  const luminance = ({ r, g, b }: { r: number; g: number; b: number }) => {
    const channel = (c: number) => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };
  const light = luminance(foreground);
  const dark = luminance(background);
  return (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05);
}

/** The ratio of primary text on the page surface — the pair the contrast warning reports. */
export function textOnPageContrast(theme: Pick<CustomTheme, 'tokens'>): number | null {
  const text = parseTriplet(theme.tokens['ink-primary']);
  const page = parseTriplet(theme.tokens['surface-page']);
  if (!text || !page) return null;
  return contrastRatio(text, page);
}
