/**
 * The main navigation, as data: the entries behind the sidebar's groups and the "Go to" / "New" entries of the top-bar
 * search, so the two cannot offer different pages to a role. Browser safe. Hiding an entry is not a security control:
 * every page keeps its own permission check.
 */
import { hasPermission, type Permission } from '@/lib/permissions'
import { getSidebarAnalyticsChildren } from '@/lib/sidebar/analytics-access'

export type NavLink = { href: string; label: string }

export const STOCK_CONTROL_CHILDREN: NavLink[] = [
  { href: '/stock-control/goods-in', label: 'Goods in' },
  { href: '/stock-control/stock-adjustments', label: 'Stock Adjustments' },
  { href: '/stock-control/transfers',  label: 'Warehouse Transfers' },
  { href: '/stock-control/stock-counts', label: 'Stock Counts' },
  { href: '/stock-control/returns-in-transit', label: 'Returns in transit' },
]

const RETURNS_ONLY_CHILDREN = STOCK_CONTROL_CHILDREN.filter((c) => c.href === '/stock-control/returns-in-transit')

const PURCHASES_CHILDREN: NavLink[] = [
  { href: '/purchase-orders',           label: 'Purchase Orders' },
  { href: '/purchase-orders/suppliers', label: 'Suppliers' },
]

/** Added for a role that may book supplier returns. */
const SUPPLIER_RETURNS_CHILD: NavLink = { href: '/purchase-orders/supplier-returns', label: 'Supplier Returns' }

const SALES_CHILDREN: NavLink[] = [
  { href: '/sales',          label: 'Sales Orders' },
  { href: '/sales/contacts', label: 'Customers' },
]

const RETURNS_CHILD: NavLink = { href: '/sales/returns', label: 'Returns (RMA)' }

const STORE_CREDIT_WARNINGS_CHILD: NavLink = { href: '/sales/store-credit-warnings', label: 'Store-credit warnings' }

export type NavFlags = {
  shoppingIntegrationEnabled: boolean
  accountingIntegrationEnabled: boolean
  wmsIntegrationEnabled: boolean
  returnCasesEnabled: boolean
}

export function stockControlChildren(role: string): NavLink[] {
  if (hasPermission(role, 'stock_control')) return STOCK_CONTROL_CHILDREN
  // FINANCE: no general stock control, but it writes off returns that never arrived.
  return hasPermission(role, 'returns.write_off') ? RETURNS_ONLY_CHILDREN : []
}

export function purchasesChildren(role: string): NavLink[] {
  if (!hasPermission(role, 'purchasing')) return []
  return hasPermission(role, 'purchasing.receive') ? [...PURCHASES_CHILDREN, SUPPLIER_RETURNS_CHILD] : PURCHASES_CHILDREN
}

export function salesChildren(role: string, returnCasesEnabled: boolean): NavLink[] {
  if (!hasPermission(role, 'sales')) return []
  return [...SALES_CHILDREN, ...(returnCasesEnabled ? [RETURNS_CHILD] : []), ...(hasPermission(role, 'sales.refund') ? [STORE_CREDIT_WARNINGS_CHILD] : [])]
}

export function settingsChildren(accountingIntegrationEnabled: boolean): NavLink[] {
  return [
    { href: '/settings/company', label: 'Company' },
    { href: '/settings/inventory', label: 'Inventory' },
    { href: '/settings/sales', label: 'Sales' },
    { href: '/settings/custom-fields', label: 'Custom fields' },
    { href: '/settings/purchasing', label: 'Purchasing' },
    ...(accountingIntegrationEnabled ? [{ href: '/settings/accounting', label: 'Accounting' }] : []),
    { href: '/settings/users', label: 'Users' },
    { href: '/settings/devices', label: 'Scanners' },
    { href: '/settings/backup', label: 'Backup & Restore' },
    { href: '/settings/erasure', label: 'Erasure records' },
    { href: '/settings/system', label: 'System' },
  ]
}

/** An entry the top-bar search offers without asking the server. `section` says where it sits in the menu. */
export type QuickEntry = { kind: 'page' | 'new'; label: string; section: string; href: string }

const NEW_ENTRIES: ReadonlyArray<{ label: string; href: string; permissions: Permission[] }> = [
  { label: 'New sales order', href: '/sales?create=1', permissions: ['sales', 'sales.create'] },
  { label: 'New purchase order', href: '/purchase-orders?create=1', permissions: ['purchasing', 'purchasing.create'] },
  { label: 'New product', href: '/inventory?create=1', permissions: ['inventory', 'inventory.edit'] },
  { label: 'New stock adjustment', href: '/stock-control/stock-adjustments?create=1', permissions: ['stock_control', 'stock_control.adjust'] },
]

/** Every "New" action and menu page this role is offered. A supplier (or any role without `internal`) gets none. */
export function quickEntries(role: string, flags: NavFlags): QuickEntry[] {
  if (!hasPermission(role, 'internal')) return []
  const can = (p: Permission) => hasPermission(role, p)
  const pages: QuickEntry[] = []
  const add = (section: string, links: ReadonlyArray<NavLink>) => {
    for (const link of links) pages.push({ kind: 'page', label: link.label, section, href: link.href })
  }
  if (can('dashboard')) add('', [{ href: '/dashboard', label: 'Dashboard' }])
  if (can('inventory')) add('', [{ href: '/inventory', label: 'Inventory' }])
  add('Stock Control', stockControlChildren(role))
  add('Purchases', purchasesChildren(role))
  add('Sales', salesChildren(role, flags.returnCasesEnabled))
  add('Analytics', getSidebarAnalyticsChildren(role).flatMap((item) => ('href' in item ? [item] : [])))
  if (can('manufacturing')) add('', [{ href: '/manufacturing', label: 'Manufacturing' }])
  if (can('sync') && (flags.shoppingIntegrationEnabled || flags.accountingIntegrationEnabled || flags.wmsIntegrationEnabled)) add('', [{ href: '/sync', label: 'Integrations' }])
  if (can('activity_log')) add('', [{ href: '/activity', label: 'Activity' }])
  add('', [{ href: '/help', label: 'Help' }])
  if (can('settings')) add('Settings', settingsChildren(flags.accountingIntegrationEnabled))

  const actions: QuickEntry[] = NEW_ENTRIES
    .filter((entry) => entry.permissions.every(can))
    .map((entry) => ({ kind: 'new', label: entry.label, section: '', href: entry.href }))
  return [...actions, ...pages]
}
