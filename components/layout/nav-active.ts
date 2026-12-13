/** Whether a nav item is highlighted for `pathname`: its own path or anything under it, or a path listed as belonging to it. */
export function isNavItemActive(pathname: string, href: string, alsoActiveFor: readonly string[] = []): boolean {
  const under = (base: string) => pathname === base || pathname.startsWith(base + '/')
  return under(href) || alsoActiveFor.some(under)
}

/** The HS Code Review page is reached from the Products page header (there is no sidebar entry for it), so Inventory stays highlighted there. */
export const INVENTORY_ALSO_ACTIVE_FOR: readonly string[] = ['/trade/hs-code-review']
