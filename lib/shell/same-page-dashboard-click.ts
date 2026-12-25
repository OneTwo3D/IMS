/**
 * A plain left click, on the dashboard, on a link back to the dashboard (the header Needs-action pill): the page must be re-rendered, because following the
 * link alone would leave the card as it was when the page loaded. Modified clicks keep the browser's own behaviour (new tab or window).
 */
export function isSamePageDashboardClick(
  event: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean },
  pathname: string | null,
  href: string,
): boolean {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false
  return pathname === '/dashboard' && (href === '/dashboard' || href.startsWith('/dashboard#'))
}
