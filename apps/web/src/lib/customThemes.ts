/**
 * User-defined themes: validation, VS Code import, JSON export, storage and
 * contrast. Everything here treats its input as untrusted — a theme file and
 * the localStorage record it came from are attacker-controlled until every
 * colour passes `parseColor` and every field passes its cap. Nothing is ever
 * written into a style before that.
 */
import {
  BUILTIN_TOKENS, DEFAULT_THEME, isTheme, parseTriplet, THEMES, THEME_TOKENS, toTriplet,
  tripletToHex, type CustomTheme, type Rgb, type Theme, type ThemeToken,
} from './themes.js';

export const MAX_CUSTOM_THEMES = 20;
export const MAX_NAME_LENGTH = 40;
/** Import size cap, counted in encoded bytes: a theme file is a few KB. */
export const MAX_IMPORT_BYTES = 256 * 1024;
/** Stored-record cap: 20 sanitized themes are ~30 KB; anything bigger is not ours. */
export const MAX_STORED_BYTES = 512 * 1024;
export const AA_CONTRAST_MIN = 4.5;

const STORAGE_KEY = 'gah-custom-themes';

/** A colour with its alpha, as parsed from CSS. */
export interface ParsedColor extends Rgb {
  a: number;
}

/** A leading dot is valid and common in theme files: rgba(0, 0, 0, .5). */
const ALPHA = String.raw`(?:0(?:\.\d+)?|1(?:\.0+)?|\.\d+)`;
const CHANNEL = String.raw`\d{1,3}`;
const HUE = String.raw`\d{1,3}(?:\.\d+)?`;

/**
 * Validate one colour value. Accepts hex (#rgb, #rgba, #rrggbb, #rrggbbaa),
 * comma- and space-separated rgb()/rgba() and hsl()/hsla(), with the alpha
 * optional in the comma forms — and nothing else. `url(...)`, `var(...)`,
 * `expression(...)`, semicolons, braces and unknown or malformed functions
 * all fail. Returns the colour with its alpha; callers decide what a
 * translucent value means.
 */
export function parseColor(input: unknown): ParsedColor | null {
  if (typeof input !== 'string') return null;
  const value = input.trim();
  if (value.length === 0 || value.length > 64) return null;
  if (/["';{}<>]/.test(value)) return null;

  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value);
  if (hex) {
    const digits = hex[1];
    if (digits.length <= 4) {
      const [r, g, b] = [0, 1, 2].map((i) => Number.parseInt(digits[i] + digits[i], 16));
      const a = digits.length === 4 ? Number.parseInt(digits[3] + digits[3], 16) / 255 : 1;
      return { r, g, b, a };
    }
    const a = digits.length === 8 ? Number.parseInt(digits.slice(6, 8), 16) / 255 : 1;
    return {
      r: Number.parseInt(digits.slice(0, 2), 16),
      g: Number.parseInt(digits.slice(2, 4), 16),
      b: Number.parseInt(digits.slice(4, 6), 16),
      a,
    };
  }

  // Strict separators: exactly one comma (or one run of spaces) between
  // channels, so `rgb(1,,2,3,)` is rejected instead of parsed.
  const rgbComma = new RegExp(String.raw`^rgba?\(\s*(${CHANNEL})\s*,\s*(${CHANNEL})\s*,\s*(${CHANNEL})\s*(?:,\s*(${ALPHA})\s*)?\)$`, 'i').exec(value);
  if (rgbComma) {
    const [r, g, b] = [Number(rgbComma[1]), Number(rgbComma[2]), Number(rgbComma[3])];
    if ([r, g, b].some((c) => c > 255)) return null;
    return { r, g, b, a: rgbComma[4] !== undefined ? Number(rgbComma[4]) : 1 };
  }

  const rgbSpace = new RegExp(String.raw`^rgba?\(\s*(${CHANNEL})\s+(${CHANNEL})\s+(${CHANNEL})(?:\s*\/\s*(${ALPHA}))?\s*\)$`, 'i').exec(value);
  if (rgbSpace) {
    const [r, g, b] = [Number(rgbSpace[1]), Number(rgbSpace[2]), Number(rgbSpace[3])];
    if ([r, g, b].some((c) => c > 255)) return null;
    return { r, g, b, a: rgbSpace[4] !== undefined ? Number(rgbSpace[4]) : 1 };
  }

  const hslComma = new RegExp(String.raw`^hsla?\(\s*(${HUE})(?:deg)?\s*,\s*(${HUE})%\s*,\s*(${HUE})%\s*(?:,\s*(${ALPHA})\s*)?\)$`, 'i').exec(value);
  const hslSpace = hslComma ?? new RegExp(String.raw`^hsla?\(\s*(${HUE})(?:deg)?\s+(${HUE})%\s+(${HUE})%(?:\s*\/\s*(${ALPHA}))?\s*\)$`, 'i').exec(value);
  if (hslSpace) {
    const [h, s, l] = [Number(hslSpace[1]), Number(hslSpace[2]), Number(hslSpace[3])];
    if (h > 360 || s > 100 || l > 100) return null;
    const a = hslSpace[4] !== undefined ? Number(hslSpace[4]) : 1;
    return { ...hslToRgb(h, s, l), a };
  }

  return null;
}

function hslToRgb(h: number, s: number, l: number): Rgb {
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

/** The token value for one colour: opaque triplets only. A fully transparent
 * colour carries no information (VS Code themes use it to mean "absent"), so
 * it reads as missing; partial alpha composites over `page`, the surface
 * every mapped colour is painted on. The stored value is what the browser
 * will actually render, so contrast is computed on it. */
export function tokenColor(value: unknown, page: Rgb): string | null {
  const color = parseColor(value);
  if (!color || color.a === 0) return null;
  if (color.a >= 1) return toTriplet(color);
  return toTriplet({
    r: Math.round(color.r * color.a + page.r * (1 - color.a)),
    g: Math.round(color.g * color.a + page.g * (1 - color.a)),
    b: Math.round(color.b * color.a + page.b * (1 - color.a)),
  });
}

/** Parse JSON with `//` and `/* *\/` comments and trailing commas, which VS
 * Code theme files commonly carry. A comment is a space, never a splice: it
 * must not join the tokens on either side of it. Returns null when it is
 * not JSON at all or a comment or string is left unclosed. */
export function parseJsonc(text: string): unknown | null {
  let out = '';
  let inString = false;
  // Index in `out` of the last comma emitted outside a string; a closing
  // bracket removes it when only whitespace (or stripped comments) follows.
  let pendingComma = -1;
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (inString) {
      if (char === '\\' && i + 1 < text.length) {
        out += text.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (char === '"') inString = false;
      out += char;
      i++;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      pendingComma = -1;
      i++;
      continue;
    }
    if (char === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
      out += ' ';
      continue;
    }
    if (char === '/' && text[i + 1] === '*') {
      i += 2;
      let closed = false;
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return null;
      out += ' ';
      continue;
    }
    if (char === ',') {
      out += char;
      pendingComma = out.length - 1;
      i++;
      continue;
    }
    if (char === '}' || char === ']') {
      if (pendingComma >= 0 && out.slice(pendingComma + 1).trim() === '') {
        out = out.slice(0, pendingComma);
      }
      pendingComma = -1;
      out += char;
      i++;
      continue;
    }
    if (char.trim() !== '') pendingComma = -1;
    out += char;
    i++;
  }
  if (inString) return null;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Import a VS Code colour theme. `type` is optional in the wild (the scheme
 * usually lives in the extension's package.json), so when it is missing the
 * scheme comes from the luminance of the mapped editor background: a light
 * theme must not inherit Dark's black-on-near-black fallbacks. Unmapped
 * tokens fall back to the nearest built-in theme. */
export function importVscodeTheme(source: Record<string, unknown>): ImportResult {
  const colors = source.colors;
  if (!isPlainObject(colors)) {
    return { error: 'Not a VS Code theme: no "colors" object.' };
  }
  const table = colors;
  const explicit: 'dark' | 'light' | null =
    source.type === 'light' ? 'light' : source.type === 'dark' ? 'dark' : null;
  // Until the scheme is known, translucent colours composite over Dark's page.
  const detectBase = parseTriplet(BUILTIN_TOKENS[explicit === 'light' ? 'light' : DEFAULT_THEME]['surface-page'])!;
  const page = firstMapped('surface-page', table, detectBase) ?? toTriplet(detectBase);
  const scheme = explicit ?? (relativeLuminance(parseTriplet(page)!) > 0.5 ? 'light' : 'dark');
  const fallback = BUILTIN_TOKENS[fallbackTheme(scheme)];
  const tokens = {} as Record<ThemeToken, string>;
  tokens['surface-page'] = page;
  for (const token of THEME_TOKENS) {
    if (token === 'surface-page') continue;
    tokens[token] = firstMapped(token, table, parseTriplet(page)!) ?? fallback[token];
  }
  const label = labelFromName(source.name) ?? 'Imported theme';
  return { theme: { id: '', label, scheme, tokens } };
}

function firstMapped(token: ThemeToken, table: Record<string, unknown>, page: Rgb): string | null {
  for (const key of VSCODE_TOKEN_MAP[token]) {
    const mapped = tokenColor(table[key], page);
    if (mapped) return mapped;
  }
  return null;
}

/** Import Parasaur's own export format. Every explicit colour must validate;
 * a fully transparent one and a missing token are filled from the nearest
 * built-in theme. */
export function importParasaurTheme(source: Record<string, unknown>): ImportResult {
  const label = labelFromName(source.label);
  if (!label) return { error: 'Missing or empty theme name.' };
  if (source.scheme !== 'dark' && source.scheme !== 'light') {
    return { error: 'Scheme must be "dark" or "light".' };
  }
  const scheme = source.scheme;
  const raw = source.tokens;
  if (!isPlainObject(raw)) {
    return { error: 'Missing "tokens" object.' };
  }
  for (const key of Object.keys(raw)) {
    if (!THEME_TOKENS.includes(key as ThemeToken)) continue;
    if (parseColor(raw[key]) === null) return { error: `"${key}" is not a valid colour.` };
  }
  const fallback = BUILTIN_TOKENS[fallbackTheme(scheme)];
  const page = tokenColor(raw['surface-page'], parseTriplet(fallback['surface-page'])!) ?? fallback['surface-page'];
  const tokens = {} as Record<ThemeToken, string>;
  for (const token of THEME_TOKENS) {
    tokens[token] = token === 'surface-page' ? page : tokenColor(raw[token], parseTriplet(page)!) ?? fallback[token];
  }
  return { theme: { id: '', label, scheme, tokens } };
}

/** Detect which format a theme file is and import it: our own export carries
 * a `kind`, VS Code themes carry a `colors` object. */
export function importThemeFile(text: string): ImportResult {
  if (new TextEncoder().encode(text).length > MAX_IMPORT_BYTES) {
    return { error: `File is larger than ${MAX_IMPORT_BYTES} bytes.` };
  }
  const source = parseJsonc(text);
  if (!isPlainObject(source)) {
    return { error: 'Not a JSON theme file.' };
  }
  if (source.kind === 'parasaur-theme') return importParasaurTheme(source);
  if (isPlainObject(source.colors)) return importVscodeTheme(source);
  if (isPlainObject(source.tokens)) return importParasaurTheme(source);
  return { error: 'Not a theme file: expected a Parasaur theme or a VS Code colour theme.' };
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

/** Sanitize a list of stored themes: cap the count, drop invalid entries and
 * duplicate ids. */
export function sanitizeCustomThemes(themes: readonly unknown[]): CustomTheme[] {
  const clean: CustomTheme[] = [];
  const ids = new Set<string>();
  for (const entry of themes.slice(0, MAX_CUSTOM_THEMES)) {
    const theme = sanitizeTheme(entry);
    if (theme && !ids.has(theme.id)) {
      ids.add(theme.id);
      clean.push(theme);
    }
  }
  return clean;
}

/** One stored entry. A present value must be a valid triplet; a token absent
 * entirely — one this release does not know, or one a future release adds —
 * is filled from the nearest built-in theme, so a Parasaur update never
 * deletes users' themes. Anything else makes the whole theme drop, so a
 * corrupt store degrades to the built-ins instead of breaking load. */
export function sanitizeTheme(entry: unknown): CustomTheme | null {
  if (!isPlainObject(entry)) return null;
  const { id, label, scheme } = entry;
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || isTheme(id)) return null;
  if (typeof label !== 'string' || label.trim().length === 0 || label.length > MAX_NAME_LENGTH) return null;
  if (scheme !== 'dark' && scheme !== 'light') return null;
  if (!isPlainObject(entry.tokens)) return null;
  const fallback = BUILTIN_TOKENS[fallbackTheme(scheme)];
  const tokens = {} as Record<ThemeToken, string>;
  for (const token of THEME_TOKENS) {
    const value = entry.tokens[token];
    if (value === undefined) {
      tokens[token] = fallback[token];
      continue;
    }
    if (typeof value !== 'string' || parseTriplet(value) === null) return null;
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
  if (raw === null || raw.length > MAX_STORED_BYTES) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return sanitizeCustomThemes(parsed);
}

export interface WriteResult {
  themes: CustomTheme[];
  /** False when the browser refused the write: the themes live for this session only. */
  persisted: boolean;
}

/** Persist custom themes; the stored record is always the sanitized list. */
export function writeCustomThemes(storage: Pick<Storage, 'setItem'>, themes: readonly CustomTheme[]): WriteResult {
  const clean = sanitizeCustomThemes(themes);
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(clean));
  } catch {
    return { themes: clean, persisted: false };
  }
  return { themes: clean, persisted: true };
}

/** WCAG relative luminance of an opaque colour. */
export function relativeLuminance(color: Rgb): number {
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
}

/** WCAG contrast ratio between two opaque colours. */
export function contrastRatio(foreground: Rgb, background: Rgb): number {
  const light = relativeLuminance(foreground);
  const dark = relativeLuminance(background);
  return (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05);
}

/** The text pairs readability is judged on, and the tokens behind them. */
const CONTRAST_PAIRS: readonly (readonly [string, ThemeToken, ThemeToken])[] = [
  ['Primary text on the page', 'ink-primary', 'surface-page'],
  ['Primary text on cards', 'ink-primary', 'surface-card'],
  ['Text on buttons', 'on-fill', 'accent-fill'],
];

function pairRatios(tokens: Record<ThemeToken, string>): { name: string; ratio: number }[] {
  const ratios: { name: string; ratio: number }[] = [];
  for (const [name, foreground, background] of CONTRAST_PAIRS) {
    const front = parseTriplet(tokens[foreground]);
    const back = parseTriplet(tokens[background]);
    if (front && back) ratios.push({ name, ratio: contrastRatio(front, back) });
  }
  return ratios;
}

/** Warnings for the editor: text pairs below the WCAG AA 4.5:1 minimum.
 * Values are the stored triplets, so translucent imports warn on the colour
 * the browser will actually render. */
export function contrastWarnings(tokens: Record<ThemeToken, string>): string[] {
  return pairRatios(tokens)
    .filter((pair) => pair.ratio < AA_CONTRAST_MIN)
    .map((pair) => `${pair.name} is ${pair.ratio.toFixed(2)}:1, below the ${AA_CONTRAST_MIN}:1 WCAG AA minimum.`);
}

/** Below this ratio a theme is refused outright (selection, not a warning):
 * nobody can select a theme that hides the app's text. */
export const CONTRAST_FLOOR = 3;

/** The pairs a selection is refused on, with the reason per pair. */
export function contrastFloorViolations(tokens: Record<ThemeToken, string>): string[] {
  return pairRatios(tokens)
    .filter((pair) => pair.ratio < CONTRAST_FLOOR)
    .map((pair) => `${pair.name} is ${pair.ratio.toFixed(2)}:1, below the ${CONTRAST_FLOOR}:1 readability minimum.`);
}

/** The ratio of primary text on the page surface. */
export function textOnPageContrast(theme: Pick<CustomTheme, 'tokens'>): number | null {
  const text = parseTriplet(theme.tokens['ink-primary']);
  const page = parseTriplet(theme.tokens['surface-page']);
  if (!text || !page) return null;
  return contrastRatio(text, page);
}
