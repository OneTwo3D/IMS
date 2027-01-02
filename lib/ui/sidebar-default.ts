/**
 * Whether the sidebar starts hidden. A stored choice always wins; with none, it starts hidden below 1024 px wide (a tablet
 * at the packing bench needs the width for the order). The before-paint script in app/layout.tsx applies the same rule
 * (pinned by tests/ui/sidebar-default.test.ts).
 */
export const SIDEBAR_STORAGE_KEY = 'ims-sidebar'
export const NARROW_QUERY = '(max-width: 1023.98px)'

export function sidebarStartsCollapsed(stored: string | null, narrow: boolean): boolean {
  if (stored === 'collapsed') return true
  if (stored === 'expanded') return false
  return narrow
}
