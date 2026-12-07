import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChatSessionProjectGroup } from '@git-agent-harness/contracts';
import { gahApi } from '../api/client.js';
import { rankItems } from '../lib/fuzzyFilter.js';
import { formatChatName } from '../lib/format.js';
import { formatCombo, isMacPlatform, resolveBindings } from '../lib/shortcuts.js';
import type { Command } from '../lib/commands.js';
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
 * plus navigation targets (projects and chats by name). Rendered as a native
 * modal <dialog>, so focus is trapped and Escape closes it; the input is a
 * combobox over a listbox with aria-activedescendant.
 */
export function CommandPalette({ onClose, commands, remaps }: { onClose: () => void; commands: Command[]; remaps: Record<string, string | null> }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const isMac = useMemo(() => isMacPlatform(), []);
  const profiles = useGahStore((state) => state.profiles.data);
  const setProfileOverride = useUiStore((state) => state.setProfileOverride);
  const openChatSession = useUiStore((state) => state.openChatSession);
  const [chatProjects, setChatProjects] = useState<ChatSessionProjectGroup[]>([]);

  useEffect(() => {
    dialog.current?.showModal();
    inputRef.current?.focus();
    let live = true;
    gahApi.getAllChatSessions()
      .then((data) => { if (live) setChatProjects(data.projects); })
      .catch(() => { /* Chats simply stay out of the list. */ });
    return () => { live = false; };
  }, []);

  const bindings = useMemo(() => resolveBindings(commands, remaps), [commands, remaps]);
  const items = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = commands.map((command) => ({
      id: command.id,
      label: command.label,
      detail: bindings[command.id] ? formatCombo(bindings[command.id]!, isMac) : 'Not bound',
      keywords: command.hint ?? '',
      run: () => command.run()
    }));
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
          run: () => openChatSession(group.profile, session.id)
        });
      }
    }
    return list;
  }, [commands, bindings, isMac, profiles, chatProjects, setProfileOverride, openChatSession]);

  const filtered = useMemo(
    () => rankItems(query, items, (item) => `${item.label} ${item.detail} ${item.keywords}`),
    [query, items]
  );
  useEffect(() => { setIndex(0); }, [query]);
  useEffect(() => {
    dialog.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  const runItem = (item: PaletteItem) => {
    onClose();
    item.run();
  };

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setIndex((current) => Math.min(current + 1, filtered.length - 1));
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
      className="card w-[min(36rem,calc(100vw-2rem-env(safe-area-inset-left)-env(safe-area-inset-right)))] max-h-[70dvh] p-0 backdrop:bg-scrim/70">
      <div className="flex max-h-[70dvh] flex-col">
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="command-palette-options"
          aria-activedescendant={filtered[index] ? `command-palette-option-${index}` : undefined}
          aria-label="Search commands, pages, projects, and chats"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onInputKeyDown}
          placeholder="Type a command or search…"
          className="w-full border-b border-subtle bg-transparent px-4 py-3 text-sm text-primary placeholder:text-muted focus:outline-none"
        />
        <ul id="command-palette-options" role="listbox" aria-label="Commands and navigation" className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {filtered.length === 0 && <li className="px-3 py-2 text-sm text-muted">No matches.</li>}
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
