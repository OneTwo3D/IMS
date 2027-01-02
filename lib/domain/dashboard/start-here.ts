import { hasPermission, type Permission } from '@/lib/permissions'

/** The "start here" checklist a fresh install's dashboard shows in place of empty charts. */
export type StartHereFacts = {
  hasSupplier: boolean
  hasProduct: boolean
  hasStockMovement: boolean
  hasPurchaseOrder: boolean
  hasSalesOrder: boolean
}

export type StartHereItem = {
  key: 'supplier' | 'products' | 'opening-stock' | 'purchase-order'
  label: string
  detail: string
  done: boolean
  /** Absent when the role may not do this. */
  href?: string
}

/**
 * `null` = show the normal dashboard. The first purchase order or sales order ends the checklist for good, so an
 * installation that is trading never sees it, whatever else is missing.
 */
export function startHereChecklist(facts: StartHereFacts, role: string): StartHereItem[] | null {
  if (facts.hasPurchaseOrder || facts.hasSalesOrder) return null
  const link = (href: string, ...needed: Permission[]) => (needed.every((p) => hasPermission(role, p)) ? href : undefined)
  return [
    {
      key: 'supplier', label: 'Add a supplier', done: facts.hasSupplier,
      detail: 'Who you buy from. Purchase orders need one.',
      href: link('/purchase-orders/suppliers', 'purchasing', 'purchasing.create'),
    },
    {
      key: 'products', label: 'Add your products', done: facts.hasProduct,
      detail: 'Add them one at a time, or import a CSV file.',
      href: link('/inventory', 'inventory', 'inventory.edit'),
    },
    {
      key: 'opening-stock', label: 'Record your opening stock', done: facts.hasStockMovement,
      detail: 'Quantities and unit costs, so that cost of goods is right from the first sale.',
      href: link('/stock-control/stock-adjustments', 'stock_control', 'stock_control.adjust'),
    },
    {
      key: 'purchase-order', label: 'Raise a purchase order', done: false,
      detail: 'Order from your supplier, then book the goods in when they arrive.',
      href: link('/purchase-orders?create=1', 'purchasing', 'purchasing.create'),
    },
  ]
}
