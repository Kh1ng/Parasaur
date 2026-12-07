import {
  AA_CONTRAST_MIN, contrastRatio, exportThemeFile, fallbackTheme, importThemeFile, importVscodeTheme,
  MAX_CUSTOM_THEMES, MAX_IMPORT_BYTES, MAX_NAME_LENGTH, parseColor, parseJsonc, readCustomThemes,
  sanitizeTheme, textOnPageContrast, tokenColor, uniqueThemeId, writeCustomThemes, type ImportResult,
} from './customThemes.js';
import { BUILTIN_TOKENS, toTriplet, tripletToHex, type CustomTheme } from './themes.js';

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

describe('parseColor', () => {
  test.each([
    ['#0d0d0d', { r: 13, g: 13, b: 13 }],
    ['#fff', { r: 255, g: 255, b: 255 }],
    ['#abcd', { r: 170, g: 187, b: 204 }],
    ['#1d2021cc', { r: 29, g: 32, b: 33 }],
    ['rgb(13, 13, 13)', { r: 13, g: 13, b: 13 }],
    ['rgb( 29  32 33 )', { r: 29, g: 32, b: 33 }],
    ['rgba(13, 13, 13, 0.5)', { r: 13, g: 13, b: 13 }],
    ['rgba(13,13,13,1)', { r: 13, g: 13, b: 13 }],
    ['hsl(0, 100%, 50%)', { r: 255, g: 0, b: 0 }],
    ['hsl(120deg,50%,50%)', { r: 64, g: 191, b: 64 }],
    ['hsla(210, 65%, 40%, 0.9)', { r: 36, g: 102, b: 168 }],
  ])('accepts %s', (input, expected) => {
    expect(parseColor(input)).toEqual(expected);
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

  test('tokenColor emits a triplet a CSS token can consume', () => {
    expect(tokenColor('#0d0d0d')).toEqual('13 13 13');
    expect(tokenColor('url(x)')).toBeNull();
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

  test('keeps comment-like and comma-like content inside strings', () => {
    expect(parseJsonc('{"a": "http://x//y", "b": "p, }", "c": "//not a comment"}')).toEqual({
      a: 'http://x//y',
      b: 'p, }',
      c: '//not a comment',
    });
  });

  test('returns null for non-JSON', () => {
    expect(parseJsonc('not json at all')).toBeNull();
    expect(parseJsonc('{"a":')).toBeNull();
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

  test('rejects a file without a colors object', () => {
    expect('error' in importVscodeTheme({ name: 'X', colors: '#fff' })).toBe(true);
    expect('error' in importVscodeTheme({ name: 'X', colors: [1] })).toBe(true);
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
    ['{"label":"X","scheme":"dark"}', 'tokens'],
    ['{"label":"X","scheme":"dark","tokens":{"ink-primary":"url(x)"}}', 'valid colour'],
    ['{"label":"X","scheme":"dark","tokens":{"ink-primary":"red"}}', 'valid colour'],
    ['[1,2,3]', 'JSON theme'],
    ['nonsense', 'JSON theme'],
  ])('rejects %s', (text, fragment) => {
    const result = importThemeFile(text);
    expect('error' in result).toBe(true);
    expect((result as { error: string }).error).toContain(fragment);
  });

  test('rejects an oversized file', () => {
    const result = importThemeFile(`{"label":"Big","scheme":"dark","tokens":{},"pad":"${'x'.repeat(MAX_IMPORT_BYTES)}"}`);
    expect('error' in result).toBe(true);
    expect((result as { error: string }).error).toContain(String(MAX_IMPORT_BYTES));
  });
});

describe('storage', () => {
  test('corrupt storage falls back to an empty list', () => {
    expect(readCustomThemes(storage('{not json'))).toEqual([]);
    expect(readCustomThemes(storage('"a string"'))).toEqual([]);
    expect(readCustomThemes(storage('42'))).toEqual([]);
    expect(readCustomThemes(storage(null))).toEqual([]);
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
    expect(readCustomThemes(storage(raw)).map((theme) => theme.id)).toEqual(['mine']);
  });

  test('caps the stored theme count', () => {
    const many = Array.from({ length: MAX_CUSTOM_THEMES + 5 }, (_, index) => validTheme({ id: `t${index}`, label: `T${index}` }));
    expect(readCustomThemes(storage(JSON.stringify(many)))).toHaveLength(MAX_CUSTOM_THEMES);
    const target = storage(null);
    const persisted = writeCustomThemes(target, many);
    expect(persisted).toHaveLength(MAX_CUSTOM_THEMES);
    expect(JSON.parse(target.store.value!).length).toBe(MAX_CUSTOM_THEMES);
  });

  test('round-trips through writeCustomThemes and readCustomThemes', () => {
    const target = storage(null);
    const broken = validTheme({ id: 'broken' });
    broken.tokens['ink-primary'] = 'not a colour';
    expect(writeCustomThemes(target, [validTheme(), broken]).map((theme) => theme.id)).toEqual(['mine']);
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
  test('computes WCAG ratios', () => {
    expect(contrastRatio({ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 })).toBeCloseTo(21, 1);
    expect(contrastRatio({ r: 255, g: 255, b: 255 }, { r: 255, g: 255, b: 255 })).toBeCloseTo(1, 5);
  });

  test('flags text below AA on the page surface', () => {
    expect(textOnPageContrast(validTheme())).toBeGreaterThanOrEqual(AA_CONTRAST_MIN);
    const low = validTheme();
    low.tokens['ink-primary'] = '120 120 120';
    low.tokens['surface-page'] = '100 100 100';
    expect(textOnPageContrast(low)).toBeLessThan(AA_CONTRAST_MIN);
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
