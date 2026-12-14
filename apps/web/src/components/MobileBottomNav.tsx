import { useEffect, useRef, useState } from 'react';
import {
  BarChart3,
  Bot,
  CircleDot,
  Command,
  FolderCog,
  FolderGit2,
  Gauge,
  KanbanSquare,
  LayoutDashboard,
  ListChecks,
  Menu,
  MessageSquare,
  Orbit,
  Radio,
  Server,
  Settings,
  Users,
  X
} from 'lucide-react';
import type { MainPage, Page, SideView } from '../lib/navigationState.js';

export interface MobileBottomNavProps {
  currentPage: MainPage;
  sideView: SideView | null;
  activeWorkersCount: number;
  unreadCount: number;
  onNavigate: (page: Page) => void;
  onOpenPalette: () => void;
}

const MORE_DESTINATIONS: { id: Page; label: string; icon: typeof LayoutDashboard }[] = [
  { id: 'kanban', label: 'Kanban board', icon: KanbanSquare },
  { id: 'agentpool', label: 'Agents', icon: Users },
  { id: 'nodes', label: 'Nodes', icon: Server },
  { id: 'planning', label: 'Planning', icon: Orbit },
  { id: 'telemetry', label: 'Telemetry', icon: BarChart3 },
  { id: 'quota', label: 'Quota', icon: Gauge },
  { id: 'events', label: 'Activity', icon: Radio },
  { id: 'issues', label: 'Git issues', icon: CircleDot },
  { id: 'agents', label: 'Running agents', icon: Bot },
  { id: 'profile', label: 'Profile', icon: FolderCog },
  { id: 'settings', label: 'Settings', icon: Settings }
];

/**
 * Persistent thumb-friendly bottom navigation bar shown on mobile (`< lg`).
 * Safe-area aware and auto-hidden on short landscape viewports (`max-height: 500px`)
 * via `.mobile-bottom-nav` so the chat composer always remains inside the viewport.
 */
export function MobileBottomNav({
  currentPage,
  sideView,
  activeWorkersCount,
  unreadCount,
  onNavigate,
  onOpenPalette
}: MobileBottomNavProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const sheetRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (moreOpen) sheetRef.current?.showModal();
    else sheetRef.current?.close();
  }, [moreOpen]);

  const go = (page: Page) => {
    setMoreOpen(false);
    onNavigate(page);
  };

  const isHome = !sideView && currentPage === 'overview';
  const isChat = !sideView && currentPage === 'chat';
  const isFactory = !sideView && (currentPage === 'work' || currentPage === 'kanban' || currentPage === 'agentpool');
  const isGit = !sideView && currentPage === 'git';
  const isMore = Boolean(sideView) || (!isHome && !isChat && !isFactory && !isGit);

  const itemClass = (active: boolean) =>
    `relative flex min-h-11 flex-1 flex-col items-center justify-center gap-0.5 rounded-md px-1 py-1 text-[10px] font-medium transition-colors ${
      active ? 'text-accent' : 'text-secondary hover:text-primary'
    }`;

  return (
    <>
      <nav
        aria-label="Mobile navigation"
        data-testid="mobile-bottom-nav"
        className="mobile-bottom-nav shrink-0 border-t border-subtle bg-card/95 backdrop-blur lg:hidden"
      >
        <div className="mx-auto flex max-w-lg items-center justify-around px-1 pt-1">
          <button
            type="button"
            onClick={() => go('overview')}
            aria-label="Go to Home"
            aria-current={isHome ? 'page' : undefined}
            className={itemClass(isHome)}
          >
            <LayoutDashboard size={18} aria-hidden="true" />
            <span>Home</span>
          </button>

          <button
            type="button"
            onClick={() => go('chat')}
            aria-label="Go to Chat"
            aria-current={isChat ? 'page' : undefined}
            className={itemClass(isChat)}
          >
            <MessageSquare size={18} aria-hidden="true" />
            <span>Chat</span>
          </button>

          <button
            type="button"
            onClick={() => go('work')}
            aria-label={activeWorkersCount > 0 ? `Go to Factory (${activeWorkersCount} running)` : 'Go to Factory'}
            aria-current={isFactory ? 'page' : undefined}
            className={itemClass(isFactory)}
          >
            <ListChecks size={18} aria-hidden="true" />
            <span>Factory</span>
            {activeWorkersCount > 0 && (
              <span
                aria-hidden="true"
                className="absolute right-2 top-1 min-w-4 rounded-full bg-good px-1 text-center text-[9px] font-bold text-page"
              >
                {activeWorkersCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => go('git')}
            aria-label="Go to Git"
            aria-current={isGit ? 'page' : undefined}
            className={itemClass(isGit)}
          >
            <FolderGit2 size={18} aria-hidden="true" />
            <span>Git</span>
          </button>

          <button
            type="button"
            onClick={() => setMoreOpen(true)}
            aria-expanded={moreOpen}
            aria-haspopup="dialog"
            aria-label="More views and commands"
            className={itemClass(isMore)}
          >
            <Menu size={18} aria-hidden="true" />
            <span>More</span>
            {unreadCount > 0 && (
              <span
                aria-label={`${unreadCount} unread`}
                className="absolute right-2 top-1 h-2 w-2 rounded-full bg-accent"
              />
            )}
          </button>
        </div>
      </nav>

      <dialog
        ref={sheetRef}
        aria-label="More views and commands"
        data-testid="mobile-more-sheet"
        onCancel={(e) => { e.preventDefault(); setMoreOpen(false); }}
        onClick={(e) => { if (e.target === sheetRef.current) setMoreOpen(false); }}
        className="fixed inset-x-0 bottom-0 top-auto z-50 m-0 w-full max-w-none rounded-t-2xl border-t border-subtle bg-card p-0 text-primary shadow-2xl backdrop:bg-scrim/50"
      >
        <div className="space-y-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-primary">Control surface</h2>
            <button
              type="button"
              onClick={() => setMoreOpen(false)}
              aria-label="Close control menu"
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-muted hover:bg-overlay/10 hover:text-primary"
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => { setMoreOpen(false); onOpenPalette(); }}
            className="flex min-h-11 w-full items-center gap-2.5 rounded-lg border border-accent/40 bg-accent/10 px-3 py-2 text-left text-sm font-medium text-accent hover:bg-accent/15"
          >
            <Command size={16} aria-hidden="true" />
            <span>Open command palette</span>
          </button>

          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
            {MORE_DESTINATIONS.map((item) => {
              const Icon = item.icon;
              const active = item.id === currentPage || item.id === sideView;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => go(item.id)}
                  aria-current={active ? 'page' : undefined}
                  className={`flex min-h-11 items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs font-medium ${
                    active
                      ? 'border-accent/40 bg-accent/15 text-primary'
                      : 'border-subtle bg-raised text-secondary hover:text-primary'
                  }`}
                >
                  <Icon size={15} className={active ? 'text-accent' : 'text-muted'} aria-hidden="true" />
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </dialog>
    </>
  );
}
