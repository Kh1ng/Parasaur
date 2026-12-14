export interface MobileTerminalKeysProps {
  onKey: (sequence: string) => void;
  disabled?: boolean;
}

const QUICK_KEYS: { label: string; ariaLabel: string; sequence: string }[] = [
  { label: 'Esc', ariaLabel: 'Send Escape', sequence: '\x1b' },
  { label: 'Tab', ariaLabel: 'Send Tab', sequence: '\t' },
  { label: 'Ctrl+C', ariaLabel: 'Send Ctrl+C interrupt', sequence: '\x03' },
  { label: '↑', ariaLabel: 'Send Up arrow', sequence: '\x1b[A' },
  { label: '↓', ariaLabel: 'Send Down arrow', sequence: '\x1b[B' },
  { label: 'Enter', ariaLabel: 'Send Enter', sequence: '\r' },
  { label: 'Clear', ariaLabel: 'Clear terminal screen', sequence: '\x0c' }
];

/**
 * Touch quick-key accessory bar for driving the integrated terminal from a
 * phone or tablet keyboard (where Esc, Tab, Ctrl+C, and arrows are missing).
 */
export function MobileTerminalKeys({ onKey, disabled = false }: MobileTerminalKeysProps) {
  return (
    <div
      role="toolbar"
      aria-label="Terminal quick keys"
      data-testid="mobile-terminal-keys"
      className="flex items-center gap-1 overflow-x-auto pt-1 lg:hidden"
    >
      {QUICK_KEYS.map((key) => (
        <button
          key={key.label}
          type="button"
          disabled={disabled}
          aria-label={key.ariaLabel}
          onClick={() => onKey(key.sequence)}
          className="min-h-11 shrink-0 rounded-md border border-subtle bg-raised px-2.5 font-mono text-xs text-primary active:bg-accent/20 disabled:opacity-40"
        >
          {key.label}
        </button>
      ))}
    </div>
  );
}
