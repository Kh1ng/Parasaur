import { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { ChatSessionProjectGroup } from '@git-agent-harness/contracts';
import { gahApi } from '../api/client.js';
import { rankItems } from '../lib/fuzzyFilter.js';
import { formatChatName } from '../lib/format.js';
import { formatCombo, isMacPlatform, resolveBindings, shouldIgnoreKeyEvent } from '../lib/shortcuts.js';
import type { Command, CommandWhen } from '../lib/commands.js';
import { useGahStore } from '../store/gahStore.js';
import { useUiStore } from '../store/uiStore.js';

type PaletteItem = {
  id: string;
  label: string;
  /** Right-hand hint: the command's binding, or the target kind. */
  detail: string;
  keywords: string;
  run: () => void;
};

/**
 * Cmd/Ctrl+K command palette: a fuzzy filter over every registered command
 * (filtered through each command's `when`) plus navigation targets (projects
 * and chats by name). Rendered as a native modal <dialog>, so focus is
 * trapped and Escape closes it; the input is a combobox over a listbox with
 * aria-activedescendant. The dialog is always mounted and opened/closed via
 * showModal()/close(), so closing always runs the browser's focus-restore
 * step and focus returns to whatever opened the palette.
 */
export function CommandPalette({ open, onClose, commands, remaps, when, embedActive, onOpenChat }: {
  open: boolean;
  onClose: () => void;
  commands: Command[];
  remaps: Record<string, string | null>;
  when: CommandWhen;
  /** GitLab pop-out/context view active: navigation targets are hidden. */
  embedActive: boolean;
  onOpenChat: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const pointerStartedOnBackdrop = useRef(false);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const isMac = useMemo(() => isMacPlatform(), []);
  const profiles = useGahStore((state) => state.profiles.data);
  const setProfileOverride = useUiStore((state) => state.setProfileOverride);
  const openChatSession = useUiStore((state) => state.openChatSession);
  const [chatProjects, setChatProjects] = useState<ChatSessionProjectGroup[]>([]);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open) {
      if (!element.open) element.showModal();
      setQuery('');
      setIndex(0);
      inputRef.current?.focus();
    } else if (element.open) {
      element.close();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    gahApi.getAllChatSessions()
      .then((data) => { if (live) setChatProjects(data.projects); })
      .catch(() => { /* Chats simply stay out of the list. */ });
    return () => { live = false; };
  }, [open]);

  const bindings = useMemo(() => resolveBindings(commands, remaps), [commands, remaps]);
  const items = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = commands
      // A command whose `when` fails now (e.g. Stop with no turn running) is
      // not offered at all.
      .filter((command) => !command.when || command.when(when))
      .map((command) => ({
        id: command.id,
        label: command.label,
        detail: bindings[command.id] ? formatCombo(bindings[command.id]!, isMac) : 'Not bound',
        keywords: command.hint ?? '',
        run: () => command.run()
      }));
    if (!embedActive) {
      for (const project of profiles ?? []) {
        list.push({
          id: `project.${project.name}`,
          label: project.display_name || project.name,
          detail: 'Project',
          keywords: `${project.name} ${project.repo} project switch`,
          run: () => setProfileOverride(project.name)
        });
      }
      for (const group of chatProjects) {
        for (const session of group.sessions) {
          list.push({
            id: `chat.${session.id}`,
            label: formatChatName(session),
            detail: `Chat · ${group.profileName}`,
            keywords: `${session.branch} chat conversation ${group.profile}`,
            // Same open-and-navigate action the other chat links use.
            run: () => { openChatSession(group.profile, session.id); onOpenChat(); }
          });
        }
      }
    }
    return list;
  }, [commands, bindings, isMac, when, embedActive, profiles, chatProjects, setProfileOverride, openChatSession, onOpenChat]);

  const filtered = useMemo(
    () => rankItems(query, items, (item) => `${item.label} ${item.detail} ${item.keywords}`),
    [query, items]
  );
  const lastIndex = Math.max(0, filtered.length - 1);
  if (index > lastIndex) setIndex(lastIndex);
  useEffect(() => { setIndex(0); }, [query]);
  useEffect(() => {
    dialog.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  const runItem = (item: PaletteItem) => {
    // close() runs the browser's focus-restore step; the close event unmounts.
    dialog.current?.close();
    item.run();
    // If the command removed the element that opened the palette (e.g. the
    // dock's buttons on "Toggle docked chat panel"), the browser's focus
    // restore lands on <body> once React commits; move focus to a surviving
    // shell control instead. Page commands prefer the main content.
    const preferred = item.id.startsWith('page.') ? 'main-content' : null;
    requestAnimationFrame(() => {
      const active = document.activeElement;
      const usable = active instanceof HTMLElement && active !== document.body && active.offsetParent !== null;
      if (usable) return;
      const target = (preferred ? document.getElementById(preferred) : null)
        ?? document.getElementById('command-palette-button')
        ?? document.getElementById('main-content');
      target?.focus();
    });
  };

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    // Same guard as global dispatch and the recorder: no repeated Enter running
    // the selected item twice, no IME composition (incl. keyCode 229), no
    // AltGraph chords, no already-prevented events.
    if (shouldIgnoreKeyEvent(event.nativeEvent)) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setIndex((current) => Math.min(current + 1, lastIndex));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setIndex((current) => Math.max(current - 1, 0));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const item = filtered[index];
      if (item) runItem(item);
    }
  };

  return (
    <dialog ref={dialog} onClose={onClose} aria-label="Command palette"
      onPointerDown={(event) => { pointerStartedOnBackdrop.current = event.target === event.currentTarget; }}
      onClick={(event) => {
        if (pointerStartedOnBackdrop.current && event.target === event.currentTarget) dialog.current?.close();
      }}
      className="card w-[min(36rem,calc(100vw-2rem-env(safe-area-inset-left)-env(safe-area-inset-right)))] max-h-[70dvh] p-0 backdrop:bg-scrim/70">
      <div className="flex max-h-[70dvh] flex-col">
        <div className="flex shrink-0 border-b border-subtle">
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded="true"
            aria-controls="command-palette-options"
            aria-activedescendant={filtered[index] ? `command-palette-option-${index}` : undefined}
            aria-label="Search commands, pages, projects, and chats"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onInputKeyDown}
            placeholder="Type a command or search…"
            className="min-w-0 flex-1 bg-transparent px-4 py-3 text-sm text-primary placeholder:text-muted focus:outline-none"
          />
          <button type="button" onClick={() => dialog.current?.close()} aria-label="Close command palette"
            className="inline-flex min-h-11 min-w-11 items-center justify-center text-muted hover:text-primary">
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <p role="status" className="sr-only">
          {query.trim() ? (filtered.length === 0 ? 'No matching commands' : `${filtered.length} results`) : `${filtered.length} results`}
        </p>
        <ul id="command-palette-options" role="listbox" aria-label="Commands and navigation" className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {filtered.length === 0 && <li role="option" aria-disabled="true" aria-selected={false} className="px-3 py-2 text-sm text-muted">No matches.</li>}
          {filtered.map((item, i) => (
            <li key={item.id} id={`command-palette-option-${i}`} role="option" aria-selected={i === index}
              onClick={() => runItem(item)}
              onMouseEnter={() => setIndex(i)}
              className={`flex cursor-pointer items-center justify-between gap-3 rounded-md px-3 py-2 text-sm ${i === index ? 'bg-accent-fill text-on-fill' : 'text-primary'}`}>
              <span className="truncate">{item.label}</span>
              <kbd className={`shrink-0 font-mono text-[11px] ${i === index ? 'text-on-fill/70' : 'text-muted'}`}>{item.detail}</kbd>
            </li>
          ))}
        </ul>
      </div>
    </dialog>
  );
}
