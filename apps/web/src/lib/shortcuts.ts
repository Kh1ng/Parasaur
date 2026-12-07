/**
 * Keyboard-shortcut primitives: parsing, event matching, conflict detection,
 * and per-command binding resolution. Pure and DOM-free so jest can test it;
 * `isEditableTarget` takes a structural type instead of EventTarget for the
 * same reason.
 *
 * `mod` means Cmd on macOS and Ctrl everywhere else. A combo string joins
 * modifiers and key with `+`, e.g. `mod+k`, `mod+alt+n`, `mod+shift+1`, `/`.
 */

export interface KeyCombo {
  key: string;
  mod: boolean;
  shift: boolean;
  alt: boolean;
}

/** The subset of KeyboardEvent the matcher reads. */
export interface KeyEventLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  keyCode?: number;
  getModifierState?: (key: string) => boolean;
}

/** Structural view of an event target, so the editable check is testable in node. */
export interface TargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
}

const MODIFIER_KEYS = new Set(['Meta', 'Control', 'Shift', 'Alt']);

/** Physical-key mapping so bindings survive macOS Option-key remapping
 * (Option+N reports key `˜` but code `KeyN`) and shifted symbols. */
const CODE_MAP: Record<string, string> = {
  Space: 'space', Slash: '/', Backslash: '\\', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
  Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Backquote: '`',
  Tab: 'tab', Enter: 'enter', Escape: 'escape', Backspace: 'backspace', Delete: 'delete',
  ArrowUp: 'arrowup', ArrowDown: 'arrowdown', ArrowLeft: 'arrowleft', ArrowRight: 'arrowright'
};

export function normalizeKey(key: string): string {
  if (key === ' ') return 'space';
  return key.toLowerCase();
}

/** The key a physical `code` names, for the cases where `event.key` is not the
 * right source (digits, macOS Option symbols, named keys). */
function codeKey(code: string): string | null {
  return CODE_MAP[code]
    ?? /^Key([A-Z])$/.exec(code)?.[1]?.toLowerCase()
    ?? /^Digit([0-9])$/.exec(code)?.[1]
    ?? null;
}

/**
 * The combo a keydown event produces. `mod` follows the platform: Cmd on
 * Mac, Ctrl elsewhere. Matching is character-first so labels match the key
 * the user pressed on their layout; `event.code` is used only for digits
 * (numbered bindings mean the physical digit), named keys, and the macOS
 * Option case where `key` is a symbol (Option+N reports `˜` but code KeyN).
 *
 * Returns null when the event is not a shortcut: a bare modifier, an IME
 * `Process` key, or the non-platform modifier held (Ctrl on Mac, Cmd on
 * Windows) — Ctrl+Cmd+K must not match Cmd+K, and Ctrl+/ on a Mac is not
 * plain `/`.
 */
export function eventToCombo(event: KeyEventLike, isMac: boolean): KeyCombo | null {
  if (MODIFIER_KEYS.has(event.key)) return null;
  if (isMac ? event.ctrlKey : event.metaKey) return null;
  const rawKey = normalizeKey(event.key);
  if (rawKey === 'process') return null;
  let key: string;
  const producedUsable = rawKey.length === 1 && rawKey.charCodeAt(0) < 128;
  if (isMac && event.altKey && !producedUsable && event.code) {
    // macOS Option turns the produced character into a symbol (Option+N → `˜`);
    // only then does the physical key stand in for the binding's key. A usable
    // produced character (e.g. an ASCII letter on Dvorak) always wins.
    key = codeKey(event.code) ?? rawKey;
  } else if (rawKey.length === 1) {
    key = rawKey;
  } else {
    key = (event.code ? codeKey(event.code) : null) ?? rawKey;
  }
  if (!key) return null;
  // Symbols ignore Shift: layouts disagree on which shift level produces a
  // given symbol (German `/` is Shift+7), so the produced character decides.
  // Letters, digits and named keys keep Shift.
  const shift = key.length === 1 && !/[a-z0-9]/i.test(key) ? false : event.shiftKey;
  return { key, mod: isMac ? event.metaKey : event.ctrlKey, shift, alt: event.altKey };
}

/** Named (non-single-character) keys a combo string may end with. */
const KNOWN_KEYS = new Set([
  'space', 'escape', 'enter', 'tab', 'backspace', 'delete',
  'arrowup', 'arrowdown', 'arrowleft', 'arrowright',
  'home', 'end', 'pageup', 'pagedown',
  ...Array.from({ length: 24 }, (_, i) => `f${i + 1}`)
]);

/** Parse canonical `mod+shift+k`-style strings (the only form `comboKey`
 * writes and the loader accepts). Returns null for anything else. */
export function parseCombo(text: string): KeyCombo | null {
  const parts = text.split('+').map((part) => part.trim().toLowerCase()).filter(Boolean);
  if (parts.length === 0) return null;
  const key = parts[parts.length - 1];
  if (!key || MODIFIER_KEYS.has(key)) return null;
  if (key.length !== 1 && !KNOWN_KEYS.has(key)) return null;
  const combo: KeyCombo = { key, mod: false, shift: false, alt: false };
  for (const mod of parts.slice(0, -1)) {
    if (mod === 'mod') combo.mod = true;
    else if (mod === 'shift') combo.shift = true;
    else if (mod === 'alt') combo.alt = true;
    else return null;
  }
  return combo;
}

/** Canonical string form, e.g. `mod+shift+k`; the identity for comparisons and storage. */
export function comboKey(combo: KeyCombo): string {
  return [combo.mod ? 'mod' : null, combo.alt ? 'alt' : null, combo.shift ? 'shift' : null, combo.key].filter(Boolean).join('+');
}

export function combosEqual(a: KeyCombo, b: KeyCombo): boolean {
  return a.key === b.key && a.mod === b.mod && a.shift === b.shift && a.alt === b.alt;
}

/** Whether the combo carries a "real" modifier (Cmd/Ctrl/Alt). Shift alone
 * does not count: shift+letter while typing is just text. */
export function hasModifier(combo: KeyCombo): boolean {
  return combo.mod || combo.alt;
}

export function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as TargetLike;
  const tag = element.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (element.isContentEditable) return true;
  if (typeof element.closest === 'function' && element.closest('[contenteditable="true"]')) return true;
  return false;
}

/** Plain (modifier-less) keys the recorder may save; everything else needs
 * Cmd/Ctrl/Alt so it cannot swallow typing or button activation. */
export const PLAIN_KEY_ALLOWLIST = new Set(['/']);

/** Chords the browser or OS keeps for itself on at least one supported
 * platform (tab/window/quit/print/save/bookmark chords, macOS screenshots).
 * `mod+k` is deliberately absent: it is delivered to focused page content and
 * cancelable in Chrome, Edge and Firefox. */
export const RESERVED_COMBOS = new Set([
  'mod+t', 'mod+n', 'mod+w', 'mod+l', 'mod+q', 'mod+p', 'mod+s', 'mod+o', 'mod+d',
  'mod+shift+n', 'mod+shift+t', 'mod+shift+w', 'mod+shift+b', 'mod+shift+d', 'mod+shift+s',
  'mod+shift+3', 'mod+shift+4', 'mod+shift+5'
]);

export type BindingValidation = { ok: true } | { ok: false; reason: string };

/** The one validation rule for stored and freshly recorded bindings: a
 * modifier is required unless the key is on the plain allow-list, and
 * browser/OS-reserved chords are rejected. */
export function validateBinding(combo: KeyCombo): BindingValidation {
  if (!hasModifier(combo) && !PLAIN_KEY_ALLOWLIST.has(combo.key)) {
    return { ok: false, reason: `needs a modifier — plain keys are limited to: ${[...PLAIN_KEY_ALLOWLIST].join(', ')}` };
  }
  if (RESERVED_COMBOS.has(comboKey(combo))) {
    return { ok: false, reason: 'that chord is reserved by the browser or OS' };
  }
  return { ok: true };
}

/**
 * Shared guard applied wherever a keydown is interpreted (global dispatch,
 * palette input, recorder): skip events another handler already prevented,
 * key repeats, IME composition (including the keyCode-229 boundary), and
 * AltGraph (Windows AltGr reports Ctrl+Alt and must not fire mod+alt chords
 * while typing a character).
 */
export function shouldIgnoreKeyEvent(event: KeyEventLike): boolean {
  return Boolean(
    event.defaultPrevented
    || event.repeat
    || event.isComposing
    || event.keyCode === 229
    || event.getModifierState?.('AltGraph')
  );
}

/**
 * Whether a keydown matches a resolved binding. Numbered bindings are
 * layout-independent: they match the physical top-row digit key
 * (`code === DigitN`) regardless of the produced character, ignoring Shift
 * (AZERTY produces "1" only with Shift). Keypad digits (`NumpadN`) never
 * match — Ctrl+Alt+keypad digits tile windows on some Linux desktops.
 */
export function matchesBinding(bound: KeyCombo, event: KeyEventLike, combo: KeyCombo): boolean {
  if (/^[0-9]$/.test(bound.key)) {
    return event.code === `Digit${bound.key}` && bound.mod === combo.mod && bound.alt === combo.alt;
  }
  return combosEqual(bound, combo);
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform;
  return /mac/i.test(platform ?? '');
}

const KEY_DISPLAY: Record<string, string> = {
  arrowup: '↑', arrowdown: '↓', arrowleft: '←', arrowright: '→',
  space: 'Space', escape: 'Esc', enter: 'Enter', backspace: 'Backspace', delete: 'Delete', tab: 'Tab'
};

function formatKey(key: string): string {
  if (KEY_DISPLAY[key]) return KEY_DISPLAY[key];
  if (key.length === 1) return key.toUpperCase();
  return key[0].toUpperCase() + key.slice(1);
}

/** Human-readable binding, e.g. `⌘⇧K` on Mac, `Ctrl+Shift+K` elsewhere. */
export function formatCombo(combo: KeyCombo, isMac: boolean): string {
  const parts: string[] = [];
  if (combo.mod) parts.push(isMac ? '⌘' : 'Ctrl');
  if (combo.alt) parts.push(isMac ? '⌥' : 'Alt');
  if (combo.shift) parts.push(isMac ? '⇧' : 'Shift');
  parts.push(formatKey(combo.key));
  return parts.join(isMac ? '' : '+');
}

export interface BindingSource {
  id: string;
  defaultKey: string;
}

/** Effective binding per command: a remap wins over the default; a null remap
 * means unassigned; an unparseable remap falls back to the default. */
export function resolveBindings(defs: readonly BindingSource[], remaps: Record<string, string | null>): Record<string, KeyCombo | null> {
  const resolved: Record<string, KeyCombo | null> = {};
  for (const def of defs) {
    const remap = Object.prototype.hasOwnProperty.call(remaps, def.id) ? remaps[def.id] : undefined;
    if (remap === null) resolved[def.id] = null;
    else if (typeof remap === 'string') resolved[def.id] = parseCombo(remap) ?? parseCombo(def.defaultKey);
    else resolved[def.id] = parseCombo(def.defaultKey);
  }
  return resolved;
}

export interface BindingConflict {
  combo: KeyCombo;
  /** Command ids sharing the combo; registry order decides which fires. */
  ids: string[];
}

/** Combos claimed by more than one command. Dispatch resolves them by registry
 * order (first match wins), so conflicts are reported, never guessed. */
export function findConflicts(entries: { id: string; combo: KeyCombo | null }[]): BindingConflict[] {
  const byCombo = new Map<string, { combo: KeyCombo; ids: string[] }>();
  for (const entry of entries) {
    if (!entry.combo) continue;
    const key = comboKey(entry.combo);
    const group = byCombo.get(key) ?? { combo: entry.combo, ids: [] };
    group.ids.push(entry.id);
    byCombo.set(key, group);
  }
  return [...byCombo.values()].filter((group) => group.ids.length > 1);
}
