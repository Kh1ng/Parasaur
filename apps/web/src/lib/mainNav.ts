import type { MainPage } from './navigationState.js';

/**
 * The main-panel navigation structure as pure data, shared by the navbar
 * (which attaches icons) and the command registry (which derives one page
 * command per destination). A group with `tabs` lists its destinations in
 * `tabs`; otherwise the group is its own single destination.
 */
export interface MainNavEntry {
  id: MainPage;
  label: string;
  tabs?: { id: MainPage; label: string }[];
}

export const MAIN_NAV: MainNavEntry[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'agentpool', label: 'Agents' },
  { id: 'work', label: 'Factory' },
  { id: 'kanban', label: 'Kanban' },
  { id: 'git', label: 'Projects', tabs: [
    { id: 'git', label: 'Git' },
    { id: 'planning', label: 'Planning' }
  ] },
  { id: 'telemetry', label: 'Usage', tabs: [
    { id: 'telemetry', label: 'Telemetry' },
    { id: 'quota', label: 'Quota' }
  ] },
  { id: 'nodes', label: 'Fleet' }
];

/** One navigation destination per page: a grouped entry expands to its tabs. */
export function mainNavDestinations(): { id: MainPage; label: string }[] {
  return MAIN_NAV.flatMap((entry) => entry.tabs ?? [entry]);
}
