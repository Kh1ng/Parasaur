import {
  AA_CONTRAST_MIN, CONTRAST_FLOOR, contrastFloorViolations, contrastRatio, contrastWarnings, exportThemeFile,
  fallbackTheme, importThemeFile, importVscodeTheme, MAX_CUSTOM_THEMES, MAX_IMPORT_BYTES, MAX_NAME_LENGTH,
  MAX_STORED_BYTES, parseColor, parseJsonc, readCustomThemes, relativeLuminance, sanitizeTheme, textOnPageContrast,
  tokenColor, uniqueThemeId, writeCustomThemes, type ImportResult,
} from './customThemes.js';
import { BUILTIN_TOKENS, toTriplet, tripletToHex, type CustomTheme, type ThemeToken } from './themes.js';

function validTheme(overrides: Partial<CustomTheme> = {}): CustomTheme {
  return {
    id: 'mine',
    label: 'Mine',
    scheme: 'dark',
    tokens: { ...BUILTIN_TOKENS.dark },
    ...overrides,
  };
}

function unwrap(result: ImportResult): CustomTheme {
  if ('error' in result) throw new Error(result.error);
  return result.theme;
}

function storage(initial: string | null) {
  const store: { value: string | null } = { value: initial };
  return {
    store,
    getItem: () => store.value,
    setItem: (_key: string, value: string) => { store.value = value; },
  };
}

/** Storage whose setItem always fails: the quota-full case. */
function fullStorage(initial: string | null = null) {
  const base = storage(initial);
  return {
    store: base.store,
    getItem: base.getItem,
    setItem: (_key: string, _value: string) => { throw new Error('QuotaExceededError'); },
  };
}

describe('parseColor', () => {
  test.each([
    ['#0d0d0d', { r: 13, g: 13, b: 13, a: 1 }],
    ['#fff', { r: 255, g: 255, b: 255, a: 1 }],
    ['#1d2021cc', { r: 29, g: 32, b: 33, a: 204 / 255 }],
    ['rgb(13, 13, 13)', { r: 13, g: 13, b: 13, a: 1 }],
    ['RGB(13, 13, 13)', { r: 13, g: 13, b: 13, a: 1 }],
    ['rgb( 29  32 33 )', { r: 29, g: 32, b: 33, a: 1 }],
    ['rgba(13, 13, 13, 0.5)', { r: 13, g: 13, b: 13, a: 0.5 }],
    ['rgba(0, 0, 0, .5)', { r: 0, g: 0, b: 0, a: 0.5 }],
    ['rgb(0 0 0 / .5)', { r: 0, g: 0, b: 0, a: 0.5 }],
    ['rgba(13,13,13,1)', { r: 13, g: 13, b: 13, a: 1 }],
    ['rgba(1, 2, 3, 1.0)', { r: 1, g: 2, b: 3, a: 1 }],
    ['rgb(1 2 3 / 0.5)', { r: 1, g: 2, b: 3, a: 0.5 }],
    ['hsl(0, 100%, 50%)', { r: 255, g: 0, b: 0, a: 1 }],
    ['hsl(120deg,50%,50%)', { r: 64, g: 191, b: 64, a: 1 }],
    ['hsla(210, 65%, 40%, 0.9)', { r: 36, g: 102, b: 168, a: 0.9 }],
  ])('accepts %s', (input, expected) => {
    expect(parseColor(input)).toEqual(expected);
  });

  test('accepts a 4-digit hex with alpha', () => {
    const parsed = parseColor('#abcd')!;
    expect([parsed.r, parsed.g, parsed.b]).toEqual([170, 187, 204]);
    expect(parsed.a).toBeCloseTo(221 / 255, 10);
  });

  test.each([
    'url(javascript:alert(1))',
    'url("evil.png")',
    'var(--ink-primary)',
    'expression(alert(1))',
    '#0d0d0d; background: url(x)',
    'red; color: blue',
    'rgb(13, 13, 13)}',
    'hsl(0, 100%, 50%){',
    'red',
    'transparent',
    'none',
    '#12',
    '#gggggg',
    'rgb(1, 2, 999)',
    'rgb(1, 2)',
    // Malformed separators: an empty channel or alpha slot must not parse.
    'rgb(1,,2,3,)',
    'rgb(1,2,3,)',
    'rgba(1,2,3,)',
    'rgb(1 2 3,)',
    'rgba(1,2,3,1.5)',
    'rgb(1,2,3)/*',
    'hsl(400, 50%, 50%)',
    'hsl(210, 150%, 50%)',
    '',
    '   ',
    'a'.repeat(65),
    'javascript:alert(1)',
    '<script>alert(1)</script>',
  ])('rejects %s', (input) => {
    expect(parseColor(input)).toBeNull();
  });

  test('rejects non-string values', () => {
    expect(parseColor(null)).toBeNull();
    expect(parseColor(13)).toBeNull();
    expect(parseColor({ r: 13, g: 13, b: 13 })).toBeNull();
  });
});

describe('tokenColor', () => {
  const page = { r: 26, g: 27, b: 38 };

  test('opaque colours become triplets a CSS token can consume', () => {
    expect(tokenColor('#0d0d0d', page)).toEqual('13 13 13');
    expect(tokenColor('rgb(29 32 33)', page)).toEqual('29 32 33');
  });

  test('a fully transparent colour is missing, not black', () => {
    expect(tokenColor('#00000000', page)).toBeNull();
    expect(tokenColor('rgba(0, 0, 0, 0)', page)).toBeNull();
  });

  test('partial alpha composites over the page colour', () => {
    expect(tokenColor('rgba(255, 255, 255, 0.5)', page)).toEqual('141 141 147');
    expect(tokenColor('#ffffff80', { r: 0, g: 0, b: 0 })).toEqual('128 128 128');
  });
});

describe('parseJsonc', () => {
  test('strips line and block comments and trailing commas', () => {
    const text = `{
      // a VS Code theme
      "name": "Nights", /* block
      comment */
      "type": "dark",
      "colors": {
        "editor.background": "#16161e",
        "editor.foreground": "#c0caf5", // trailing comma below
      },
    }`;
    expect(parseJsonc(text)).toEqual({
      name: 'Nights',
      type: 'dark',
      colors: { 'editor.background': '#16161e', 'editor.foreground': '#c0caf5' },
    });
  });

  test('a comment is a space, not a splice: it never joins tokens', () => {
    expect(parseJsonc('[1/* c */2]')).toBeNull();
    expect(parseJsonc('{"a":1/* c */2}')).toBeNull();
  });

  test('recognises CR-only line endings and rejects an unclosed comment', () => {
    expect(parseJsonc('{"a": 1, // comment\r"b": 2\r}')).toEqual({ a: 1, b: 2 });
    expect(parseJsonc('{"a":1} /*')).toBeNull();
    expect(parseJsonc('{"a":1} // forever')).toEqual({ a: 1 });
  });

  test('keeps comment-like and comma-like content inside strings', () => {
    expect(parseJsonc('{"a": "http://x//y", "b": "p, }", "c": "//not a comment"}')).toEqual({
      a: 'http://x//y',
      b: 'p, }',
      c: '//not a comment',
    });
  });

  test('returns null for non-JSON and unterminated strings', () => {
    expect(parseJsonc('not json at all')).toBeNull();
    expect(parseJsonc('{"a":')).toBeNull();
    expect(parseJsonc('{"a": "unterminated')).toBeNull();
  });
});

describe('VS Code import', () => {
  const vscodeTheme = `{
    // From a real theme family
    "name": "Dusk",
    "type": "dark",
    "colors": {
      "editor.background": "#1a1b26",
      "editor.foreground": "#c0caf5",
      "editorError.foreground": "url(tricky)",  /* invalid: must fall back */
      "button.background": "#7aa2f7",
      "button.foreground": "#1a1b26",
    },
  }`;

  test('maps colors onto Parasaur tokens and falls back for anything missing', () => {
    const theme = unwrap(importThemeFile(vscodeTheme));
    expect(theme.label).toEqual('Dusk');
    expect(theme.scheme).toEqual('dark');
    expect(theme.tokens['surface-page']).toEqual('26 27 38');
    expect(theme.tokens['ink-primary']).toEqual('192 202 245');
    expect(theme.tokens['accent-fill']).toEqual('122 162 247');
    expect(theme.tokens['on-fill']).toEqual('26 27 38');
    // An invalid mapped value falls back to the nearest built-in theme.
    expect(theme.tokens['status-critical']).toEqual(BUILTIN_TOKENS.dark['status-critical']);
    // Unmapped tokens fall back to Dark.
    expect(theme.tokens['series-1']).toEqual(BUILTIN_TOKENS.dark['series-1']);
    expect(theme.tokens['surface-card']).toEqual(BUILTIN_TOKENS.dark['surface-card']);
  });

  test('a light theme falls back to Light, everything else to Dark', () => {
    expect(fallbackTheme('light')).toEqual('light');
    expect(fallbackTheme('dark')).toEqual('dark');
    const light = unwrap(importVscodeTheme({ name: 'Dawn', type: 'light', colors: {} }));
    expect(light.tokens['series-1']).toEqual(BUILTIN_TOKENS.light['series-1']);
    const odd = importVscodeTheme({ name: 'Odd', type: 'hc', colors: {} });
    expect(unwrap(odd).tokens['surface-page']).toEqual(BUILTIN_TOKENS.dark['surface-page']);
  });

  test('without a type field, the scheme comes from the background luminance', () => {
    const light = unwrap(importVscodeTheme({ name: 'L', colors: { 'editor.background': '#ffffff', 'editor.foreground': '#000000' } }));
    expect(light.scheme).toEqual('light');
    expect(light.tokens['surface-card']).toEqual(BUILTIN_TOKENS.light['surface-card']);
    expect(light.tokens['overlay']).toEqual(BUILTIN_TOKENS.light['overlay']);
    const dark = unwrap(importVscodeTheme({ name: 'D', colors: { 'editor.background': '#16161e' } }));
    expect(dark.scheme).toEqual('dark');
    expect(dark.tokens['surface-card']).toEqual(BUILTIN_TOKENS.dark['surface-card']);
    // hcLight is not the literal 'light' either; the background decides.
    const hcLight = unwrap(importVscodeTheme({ name: 'H', type: 'hcLight', colors: { 'editor.background': '#ffffff' } }));
    expect(hcLight.scheme).toEqual('light');
  });

  test('composites translucent VS Code colours over the page', () => {
    const theme = unwrap(importThemeFile(`{
      "name": "Ghost", "type": "dark",
      "colors": {
        "editor.background": "#1a1b26",
        "editorGroup.border": "#00000000",
        "descriptionForeground": "#ccccccb3",
      },
    }`));
    // A fully transparent colour means "absent": the next key or the fallback.
    expect(theme.tokens['border-subtle']).toEqual(BUILTIN_TOKENS.dark['border-subtle']);
    // Partial alpha composites over the page surface.
    const page = [26, 27, 38];
    const dimmed = [204, 204, 204].map((c, i) => Math.round(c * (179 / 255) + page[i] * (1 - 179 / 255)));
    expect(theme.tokens['ink-muted']).toEqual(dimmed.join(' '));
  });

  test('rejects a file without a colors object', () => {
    expect('error' in importVscodeTheme({ name: 'X', colors: '#fff' })).toBe(true);
    expect('error' in importVscodeTheme({ name: 'X', colors: [1] })).toBe(true);
    expect('error' in importVscodeTheme({ name: 'X', colors: null })).toBe(true);
  });
});

describe('Parasaur import and export', () => {
  test('round-trips a custom theme through exportThemeFile and importThemeFile', () => {
    const theme = validTheme();
    const imported = unwrap(importThemeFile(exportThemeFile(theme)));
    expect(imported.tokens).toEqual(theme.tokens);
    expect(imported.label).toEqual('Mine');
    expect(imported.scheme).toEqual('dark');
  });

  test('fills missing tokens from the nearest built-in theme', () => {
    const imported = unwrap(importThemeFile('{"label":"Half","scheme":"light","tokens":{"surface-page":"#ffffff"}}'));
    expect(imported.tokens['surface-page']).toEqual('255 255 255');
    expect(imported.tokens['series-8']).toEqual(BUILTIN_TOKENS.light['series-8']);
  });

  test.each([
    ['{"label":"","scheme":"dark","tokens":{}}', 'name'],
    ['{"scheme":"dark","tokens":{}}', 'name'],
    ['{"label":"X","scheme":"blue","tokens":{}}', 'Scheme'],
    ['{"kind":"parasaur-theme","label":"X","scheme":"dark"}', 'tokens'],
    ['{"label":"X","scheme":"dark","tokens":{"ink-primary":"url(x)"}}', 'valid colour'],
    ['{"label":"X","scheme":"dark","tokens":{"ink-primary":"red"}}', 'valid colour'],
    ['[1,2,3]', 'JSON theme'],
    ['nonsense', 'JSON theme'],
    ['{"label":"X","scheme":"dark"}', 'Not a theme file'],
  ])('rejects %s', (text, fragment) => {
    const result = importThemeFile(text);
    expect('error' in result).toBe(true);
    expect((result as { error: string }).error).toContain(fragment);
  });

  test('the kind field routes a Parasaur export', () => {
    const result = importThemeFile('{"kind":"parasaur-theme","colors":{"editor.background":"#ffffff"},"label":"K","scheme":"dark","tokens":{"surface-page":"#101010"}}');
    expect(unwrap(result).tokens['surface-page']).toEqual('16 16 16');
  });

  test('rejects an oversized file, counting encoded bytes', () => {
    const ascii = importThemeFile(`{"label":"Big","scheme":"dark","tokens":{},"pad":"${'x'.repeat(MAX_IMPORT_BYTES)}"}`);
    expect('error' in ascii).toBe(true);
    // 100,000 euro signs are 100,000 UTF-16 units but 300,000 encoded bytes.
    const euro = importThemeFile(`{"label":"Big","scheme":"dark","tokens":{},"pad":"${'€'.repeat(100_000)}"}`);
    expect('error' in euro).toBe(true);
    expect((euro as { error: string }).error).toContain(String(MAX_IMPORT_BYTES));
  });
});

describe('storage', () => {
  test('corrupt storage falls back to an empty list', () => {
    expect(readCustomThemes(storage('{not json'))).toEqual([]);
    expect(readCustomThemes(storage('"a string"'))).toEqual([]);
    expect(readCustomThemes(storage('42'))).toEqual([]);
    expect(readCustomThemes(storage(null))).toEqual([]);
  });

  test('bounds the stored record before parsing it', () => {
    expect(readCustomThemes(storage('x'.repeat(MAX_STORED_BYTES + 1)))).toEqual([]);
    expect(readCustomThemes(storage(`[${JSON.stringify(validTheme())}]`.repeat(1)))).toHaveLength(1);
  });

  test('drops invalid themes and keeps valid ones', () => {
    const badColour = validTheme();
    badColour.tokens['ink-primary'] = 'url(x)';
    const raw = JSON.stringify([
      validTheme(),
      badColour,
      { id: 'dark', label: 'Fake dark', scheme: 'dark', tokens: { ...BUILTIN_TOKENS.dark } }, // collides with a built-in id
      { id: 'incomplete', label: 'Incomplete', scheme: 'dark', tokens: { 'surface-page': '1 2 3' } },
      'not a theme',
    ]);
    // 'incomplete' survives: its one token is valid and the rest are filled
    // from Dark, so an older record never loses its theme.
    expect(readCustomThemes(storage(raw)).map((theme) => theme.id)).toEqual(['mine', 'incomplete']);
  });

  test('a stored theme missing a token is filled from the nearest built-in theme, not dropped', () => {
    const future = { id: 'future', label: 'Future', scheme: 'light' } as Record<string, unknown>;
    const tokens: Record<string, string> = { ...BUILTIN_TOKENS.light } as Record<string, string>;
    delete tokens['series-8']; // a token this release, or a future release, does not know
    future.tokens = tokens;
    const read = readCustomThemes(storage(JSON.stringify([future])));
    expect(read).toHaveLength(1);
    expect(read[0].tokens['series-8']).toEqual(BUILTIN_TOKENS.light['series-8']);
    expect(read[0].tokens['surface-page']).toEqual(BUILTIN_TOKENS.light['surface-page']);
    // A present but invalid value still drops the theme.
    const corrupt = { ...future, tokens: { ...tokens, 'surface-page': 'nope' } };
    expect(readCustomThemes(storage(JSON.stringify([corrupt])))).toEqual([]);
  });

  test('caps the stored theme count', () => {
    const many = Array.from({ length: MAX_CUSTOM_THEMES + 5 }, (_, index) => validTheme({ id: `t${index}`, label: `T${index}` }));
    expect(readCustomThemes(storage(JSON.stringify(many)))).toHaveLength(MAX_CUSTOM_THEMES);
    const target = storage(null);
    const persisted = writeCustomThemes(target, many);
    expect(persisted.themes).toHaveLength(MAX_CUSTOM_THEMES);
    expect(persisted.persisted).toBe(true);
    expect(JSON.parse(target.store.value!).length).toBe(MAX_CUSTOM_THEMES);
  });

  test('a refused write still yields the sanitized list, flagged as not persisted', () => {
    const target = fullStorage();
    const broken = validTheme({ id: 'broken', label: 'Broken' });
    broken.tokens['ink-primary'] = 'not a colour';
    const result = writeCustomThemes(target, [validTheme(), broken]);
    expect(result.persisted).toBe(false);
    expect(result.themes.map((theme) => theme.id)).toEqual(['mine']);
  });

  test('round-trips through writeCustomThemes and readCustomThemes', () => {
    const target = storage(null);
    const broken = validTheme({ id: 'broken' });
    broken.tokens['ink-primary'] = 'not a colour';
    expect(writeCustomThemes(target, [validTheme(), broken]).themes.map((theme) => theme.id)).toEqual(['mine']);
    expect(readCustomThemes(target)).toEqual([validTheme()]);
  });

  test('sanitizeTheme enforces name length, scheme and id shape', () => {
    expect(sanitizeTheme(validTheme({ label: 'x'.repeat(MAX_NAME_LENGTH + 1) }))).toBeNull();
    expect(sanitizeTheme(validTheme({ id: 'Dark' }))).toBeNull();
    expect(sanitizeTheme(validTheme({ id: 'has space' }))).toBeNull();
    expect(sanitizeTheme(validTheme({ scheme: 'blue' as 'dark' }))).toBeNull();
    expect(sanitizeTheme(validTheme({ id: '2fast' }))).not.toBeNull();
    expect(sanitizeTheme('nope')).toBeNull();
  });
});

describe('contrast', () => {
  test('computes WCAG ratios and luminance', () => {
    expect(contrastRatio({ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 })).toBeCloseTo(21, 1);
    expect(contrastRatio({ r: 255, g: 255, b: 255 }, { r: 255, g: 255, b: 255 })).toBeCloseTo(1, 5);
    expect(relativeLuminance({ r: 255, g: 255, b: 255 })).toBeCloseTo(1, 5);
  });

  test('flags text below AA on the page surface', () => {
    expect(textOnPageContrast(validTheme())).toBeGreaterThanOrEqual(AA_CONTRAST_MIN);
    const low = validTheme();
    low.tokens['ink-primary'] = '120 120 120';
    low.tokens['surface-page'] = '100 100 100';
    expect(textOnPageContrast(low)).toBeLessThan(AA_CONTRAST_MIN);
  });

  test('warns on every text pair that falls below AA', () => {
    // Dark with a white page: text on the page and on cards both fail.
    const white = validTheme({ scheme: 'dark', tokens: { ...BUILTIN_TOKENS.dark, 'surface-page': '255 255 255', 'surface-card': '255 255 255' } });
    const warnings = contrastWarnings(white.tokens);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('Primary text on the page');
    expect(warnings[1]).toContain('Primary text on cards');
    // Buttons can fail on their own even with a readable page.
    const blackOnBlack = validTheme({ tokens: { ...BUILTIN_TOKENS.dark, 'on-fill': '0 0 0', 'accent-fill': '0 0 0' } as Record<ThemeToken, string> });
    expect(contrastWarnings(blackOnBlack.tokens)).toEqual([expect.stringContaining('Text on buttons')]);
    // A healthy theme warns about nothing.
    expect(contrastWarnings(BUILTIN_TOKENS.gruvbox)).toEqual([]);
  });

  test('a theme below the readability floor is refused, with a reason per pair', () => {
    expect(CONTRAST_FLOOR).toBe(3);
    expect(contrastFloorViolations(BUILTIN_TOKENS.gruvbox)).toEqual([]);
    // White on white fails all three pairs the selection checks.
    const whiteout = validTheme({ tokens: { ...BUILTIN_TOKENS.dark, 'surface-page': '255 255 255', 'surface-card': '255 255 255', 'accent-fill': '255 255 255' } });
    const violations = contrastFloorViolations(whiteout.tokens);
    expect(violations).toHaveLength(3);
    expect(violations[0]).toContain('Primary text on the page');
    expect(violations[0]).toContain('3:1');
    expect(violations[2]).toContain('Text on buttons');
    // Between the floor and AA the theme applies (it only warns).
    const mid = validTheme({ tokens: { ...BUILTIN_TOKENS.dark, 'surface-page': '130 130 130' } });
    expect(contrastFloorViolations(mid.tokens)).toEqual([]);
    expect(contrastWarnings(mid.tokens).length).toBeGreaterThan(0);
  });
});

describe('uniqueThemeId', () => {
  test('slugs the label and avoids built-in and existing ids', () => {
    expect(uniqueThemeId('My Theme!', [])).toEqual('my-theme');
    expect(uniqueThemeId('Dark', [])).toEqual('dark-2');
    expect(uniqueThemeId('My Theme', [validTheme({ id: 'my-theme', label: 'Other' })])).toEqual('my-theme-2');
    expect(uniqueThemeId('!!!', [])).toEqual('theme');
  });
});

describe('triplet helpers', () => {
  test('convert between triplets and hex', () => {
    expect(tripletToHex('29 32 33')).toEqual('#1d2021');
    expect(tripletToHex('nope')).toBeNull();
    expect(toTriplet({ r: 29, g: 32, b: 33 })).toEqual('29 32 33');
  });
});
