import { BarChart3, Bell, BookOpen, Boxes, CalendarClock, KeyRound, Layers, ListChecks, MessageSquare, Plug, Server, Settings, Wrench } from 'lucide-react';

/**
 * Sidebar navigation. Labels are dictionary keys, never rendered strings — consumers resolve them
 * with `t()` at render time so a language switch applies immediately (no module-load-time text).
 */
export const navItems = [
  { to: '/overview', labelKey: 'nav.overview', icon: BarChart3, shortcut: 'G O', group: 'workspace' },
  { to: '/chat', labelKey: 'nav.chat', icon: MessageSquare, shortcut: 'G C', group: 'workspace' },
  { to: '/tasks', labelKey: 'nav.tasks', icon: ListChecks, shortcut: 'G T', group: 'workspace' },
  { to: '/schedules', labelKey: 'nav.schedules', icon: CalendarClock, shortcut: 'G S', group: 'workspace' },
  { to: '/apps', labelKey: 'nav.apps', icon: Boxes, shortcut: 'G A', group: 'agents' },
  { to: '/providers', labelKey: 'nav.providers', icon: Plug, shortcut: 'G M', group: 'runtime' },
  { to: '/runtime/profiles', labelKey: 'nav.runtimeProfiles', icon: Layers, group: 'runtime' },
  { to: '/runtime/skills', labelKey: 'nav.runtimeSkills', icon: BookOpen, group: 'runtime' },
  { to: '/runtime/mcp', labelKey: 'nav.runtimeMcp', icon: Server, group: 'runtime' },
  { to: '/runtime/notifications', labelKey: 'nav.runtimeNotifications', icon: Bell, group: 'runtime' },
  { to: '/runtime/vault', labelKey: 'nav.runtimeVault', icon: KeyRound, group: 'runtime' },
  { to: '/runtime/capabilities', labelKey: 'nav.runtimeCapabilities', icon: Wrench, group: 'runtime' },
  { to: '/settings', labelKey: 'nav.settings', icon: Settings, shortcut: 'G ,', group: 'configure' }
] as const;

export const navGroups = [
  { key: 'workspace', labelKey: 'nav.groups.workspace' },
  { key: 'agents', labelKey: 'nav.groups.agents' },
  { key: 'runtime', labelKey: 'nav.groups.runtime' },
  { key: 'configure', labelKey: 'nav.groups.configure' }
] as const;

export type NavGroupKey = (typeof navGroups)[number]['key'];
