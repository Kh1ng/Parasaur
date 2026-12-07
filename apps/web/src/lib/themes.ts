/**
 * The themes the app ships. A theme is one entry here plus one
 * `[data-theme='<id>']` block of color tokens in index.css. Components use
 * only the semantic token classes (bg-card, text-muted, hover:bg-overlay/5,
 * text-on-fill, ...), so adding or changing a theme touches no component.
 *
 * A custom theme (src/lib/customThemes.ts) is a named set of values for the
 * same token set, applied as inline overrides instead of a CSS block, so
 * users can build themes without touching the stylesheet.
 */
import { Flame, Moon, Sparkles, Sun, type LucideIcon } from 'lucide-react';

export interface ThemeDefinition {
  id: string;
  label: string;
  icon: LucideIcon;
  /** Light or dark as far as the browser is concerned: native controls and the `dark:` variant follow it. */
  scheme: 'dark' | 'light';
  /** Browser chrome color (`<meta name="theme-color">`); matches the theme's page surface. */
  chrome: string;
}

/** A user-built theme: the same tokens the built-in themes declare, as `'r g b'` triplets. */
export interface CustomTheme {
  /** Slug; never collides with a built-in id (customThemes.ts guarantees it). */
  id: string;
  label: string;
  scheme: 'dark' | 'light';
  tokens: Record<ThemeToken, string>;
}

export const THEMES = [
  { id: 'dark', label: 'Dark', icon: Moon, scheme: 'dark', chrome: '#0d0d0d' },
  { id: 'light', label: 'Light', icon: Sun, scheme: 'light', chrome: '#f9f9f7' },
  { id: 'gruvbox', label: 'Gruvbox', icon: Flame, scheme: 'dark', chrome: '#1d2021' },
  { id: 'tokyo-night', label: 'Tokyo Night', icon: Sparkles, scheme: 'dark', chrome: '#16161e' },
] as const satisfies readonly ThemeDefinition[];

export type Theme = (typeof THEMES)[number]['id'];

/** Every token a complete theme declares, in index.css order. */
export const THEME_TOKENS = [
  'surface-page', 'surface-card', 'surface-raised', 'border-subtle', 'overlay', 'scrim',
  'ink-primary', 'ink-secondary', 'ink-muted',
  'status-good', 'status-warning', 'status-serious', 'status-critical', 'status-unknown',
  'accent', 'accent-fill', 'critical-fill', 'on-fill',
  'series-1', 'series-2', 'series-3', 'series-4', 'series-5', 'series-6', 'series-7', 'series-8',
] as const;

export type ThemeToken = (typeof THEME_TOKENS)[number];

/** The built-in themes' token values, mirroring the blocks in index.css;
 * themes.test.ts fails if the two drift apart. Custom themes fall back to
 * these when a value is missing (VS Code imports) and start from them when
 * duplicated. */
export const BUILTIN_TOKENS: Record<Theme, Record<ThemeToken, string>> = {
  dark: {
    'surface-page': '13 13 13', 'surface-card': '26 26 25', 'surface-raised': '35 35 33',
    'border-subtle': '44 44 42', 'overlay': '255 255 255', 'scrim': '0 0 0',
    'ink-primary': '255 255 255', 'ink-secondary': '195 194 183', 'ink-muted': '145 143 137',
    'status-good': '58 190 90', 'status-warning': '250 178 25', 'status-serious': '236 131 90',
    'status-critical': '245 115 115', 'status-unknown': '145 143 137',
    'accent': '80 155 245', 'accent-fill': '30 98 180', 'critical-fill': '179 39 39', 'on-fill': '255 255 255',
    'series-1': '57 135 229', 'series-2': '25 158 112', 'series-3': '201 133 0', 'series-4': '0 131 0',
    'series-5': '144 133 233', 'series-6': '230 103 103', 'series-7': '213 81 129', 'series-8': '217 89 38',
  },
  light: {
    'surface-page': '249 249 247', 'surface-card': '252 252 251', 'surface-raised': '255 255 255',
    'border-subtle': '225 224 217', 'overlay': '11 11 11', 'scrim': '0 0 0',
    'ink-primary': '11 11 11', 'ink-secondary': '82 81 78', 'ink-muted': '108 106 100',
    'status-good': '17 113 39', 'status-warning': '136 87 0', 'status-serious': '164 61 23',
    'status-critical': '179 39 39', 'status-unknown': '108 106 100',
    'accent': '30 98 180', 'accent-fill': '30 98 180', 'critical-fill': '179 39 39', 'on-fill': '255 255 255',
    'series-1': '42 120 214', 'series-2': '27 175 122', 'series-3': '237 161 0', 'series-4': '0 131 0',
    'series-5': '74 58 167', 'series-6': '227 73 72', 'series-7': '232 123 164', 'series-8': '235 104 52',
  },
  gruvbox: {
    'surface-page': '29 32 33', 'surface-card': '40 40 40', 'surface-raised': '50 48 47',
    'border-subtle': '80 73 69', 'overlay': '235 219 178', 'scrim': '0 0 0',
    'ink-primary': '235 219 178', 'ink-secondary': '213 196 161', 'ink-muted': '168 153 132',
    'status-good': '184 187 38', 'status-warning': '250 189 47', 'status-serious': '254 141 48',
    'status-critical': '252 128 113', 'status-unknown': '168 153 132',
    'accent': '131 165 152', 'accent-fill': '131 165 152', 'critical-fill': '251 73 52', 'on-fill': '29 32 33',
    'series-1': '131 165 152', 'series-2': '142 192 124', 'series-3': '250 189 47', 'series-4': '184 187 38',
    'series-5': '211 134 155', 'series-6': '251 73 52', 'series-7': '177 98 134', 'series-8': '254 128 25',
  },
  'tokyo-night': {
    'surface-page': '22 22 30', 'surface-card': '26 27 38', 'surface-raised': '36 40 59',
    'border-subtle': '59 66 97', 'overlay': '192 202 245', 'scrim': '0 0 0',
    'ink-primary': '192 202 245', 'ink-secondary': '169 177 214', 'ink-muted': '140 146 179',
    'status-good': '158 206 106', 'status-warning': '224 175 104', 'status-serious': '255 158 100',
    'status-critical': '247 118 142', 'status-unknown': '140 146 179',
    'accent': '122 162 247', 'accent-fill': '122 162 247', 'critical-fill': '247 118 142', 'on-fill': '26 27 38',
    'series-1': '122 162 247', 'series-2': '125 207 255', 'series-3': '224 175 104', 'series-4': '158 206 106',
    'series-5': '187 154 247', 'series-6': '247 118 142', 'series-7': '255 0 124', 'series-8': '255 158 100',
  },
};

export const DEFAULT_THEME: Theme = 'dark';

export function isTheme(value: unknown): value is Theme {
  return THEMES.some((theme) => theme.id === value);
}

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

/** Parse an `'r g b'` token triplet. Returns null for anything malformed. */
export function parseTriplet(value: string): Rgb | null {
  const match = /^(\d{1,3}) (\d{1,3}) (\d{1,3})$/.exec(value.trim());
  if (!match) return null;
  const [r, g, b] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if ([r, g, b].some((channel) => channel > 255)) return null;
  return { r, g, b };
}

export function toTriplet({ r, g, b }: Rgb): string {
  return `${r} ${g} ${b}`;
}

/** `#rrggbb`, for the native colour input, exports and the theme-color meta. */
export function tripletToHex(triplet: string): string | null {
  const rgb = parseTriplet(triplet);
  return rgb ? `#${[rgb.r, rgb.g, rgb.b].map((c) => c.toString(16).padStart(2, '0')).join('')}` : null;
}

function clearCustomOverrides(root: HTMLElement): void {
  root.style.removeProperty('color-scheme');
  for (const token of THEME_TOKENS) root.style.removeProperty(`--${token}`);
}

/** Point the document at `theme`'s tokens. */
export function applyTheme(theme: Theme): void {
  if (typeof document === 'undefined') return;
  const definition = THEMES.find((entry) => entry.id === theme) ?? THEMES[0];
  const root = document.documentElement;
  root.setAttribute('data-theme', definition.id);
  root.setAttribute('data-scheme', definition.scheme);
  // A custom theme previously applied left inline token overrides behind;
  // without this its colours would win over the built-in block.
  clearCustomOverrides(root);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', definition.chrome);
}

/** Apply a custom theme as inline overrides on the root element. */
export function applyCustomTheme(theme: CustomTheme): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.setAttribute('data-theme', theme.id);
  root.setAttribute('data-scheme', theme.scheme);
  root.style.setProperty('color-scheme', theme.scheme);
  for (const token of THEME_TOKENS) root.style.setProperty(`--${token}`, theme.tokens[token]);
  const page = tripletToHex(theme.tokens['surface-page']);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', page ?? '#0d0d0d');
}

/** Resolve a theme id (built-in or custom) and apply it. */
export function applyThemeSelection(id: string, customThemes: readonly CustomTheme[]): void {
  const custom = customThemes.find((theme) => theme.id === id);
  if (custom) applyCustomTheme(custom);
  else applyTheme(isTheme(id) ? id : DEFAULT_THEME);
}
