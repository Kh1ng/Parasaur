import { Palette } from 'lucide-react';
import { THEMES } from '../lib/themes.js';
import { useUiStore } from '../store/uiStore.js';

/** One button per registered theme — built-in and custom — with the selected
 * one pressed. Wraps on narrow screens. */
export function ThemePicker() {
  const { theme, customThemes, setTheme } = useUiStore();
  return (
    <div role="group" aria-label="Theme" className="flex flex-wrap gap-2 text-sm">
      {THEMES.map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          type="button"
          aria-pressed={theme === id}
          onClick={() => setTheme(id)}
          className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 ${theme === id ? 'border-transparent bg-accent-fill text-on-fill' : 'border-subtle text-secondary hover:bg-overlay/5'}`}
        >
          <Icon size={14} aria-hidden="true" />
          {label}
        </button>
      ))}
      {customThemes.map(({ id, label }) => (
        <button
          key={id}
          type="button"
          aria-pressed={theme === id}
          onClick={() => setTheme(id)}
          className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 ${theme === id ? 'border-transparent bg-accent-fill text-on-fill' : 'border-subtle text-secondary hover:bg-overlay/5'}`}
        >
          <Palette size={14} aria-hidden="true" />
          {label}
        </button>
      ))}
    </div>
  );
}
