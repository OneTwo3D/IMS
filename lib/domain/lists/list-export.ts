/**
 * The CSV export of a list that has filters: the export address the page builds, and the reading of it that the route
 * applies with the list's own query builders. With no filter set the address is the plain one and the file is the full
 * export, as before. Browser safe.
 */
import {
  PO_STATUSES,
  SO_INVOICING_FILTERS,
  SO_STATUSES,
  normaliseListQuery,
  normaliseStatuses,
  type PoListFilter,
  type SoListFilter,
} from '@/lib/domain/lists/order-list-query'

/** The most orders one sales or purchase order export reads. A FILTERED export over it is refused, never cut short. */
export const ORDER_EXPORT_ORDER_LIMIT = 5000

export function orderExportTooLargeMessage(noun: 'sales' | 'purchase'): string {
  return `CSV exports are capped at ${ORDER_EXPORT_ORDER_LIMIT.toLocaleString('en-GB')} ${noun} orders. Narrow the filters and retry.`
}

export type ListExport = { exportUrl: string; filtered: boolean }

type Address = Pick<URLSearchParams, 'get'>

/** The list's filter as its page reads it from the address. The custom-field pick needs the definitions, so the caller adds it. */
export function salesExportFilter(address: Address): SoListFilter {
  return {
    q: normaliseListQuery(address.get('q')),
    statuses: normaliseStatuses(address.get('status'), SO_STATUSES),
    invoicing: normaliseStatuses(address.get('invoicing'), SO_INVOICING_FILTERS),
    showCompleted: address.get('completed') === '1',
    includeArchived: address.get('archived') === '1',
    quotesOnly: address.get('quotes') === '1',
  }
}

/** "Show completed / archived" alone only widens the list, so it is not a filter: the export stays the full one. */
export function salesFilterIsActive(filter: SoListFilter): boolean {
  return Boolean(filter.q || filter.statuses?.length || filter.invoicing?.length || filter.quotesOnly || filter.customField)
}

export function purchaseExportFilter(address: Address): PoListFilter {
  return {
    q: normaliseListQuery(address.get('q')),
    statuses: normaliseStatuses(address.get('status'), PO_STATUSES),
    invoiced: address.get('invoiced') === '1',
    returned: address.get('returned') === '1',
    includeArchived: address.get('archived') === '1',
  }
}

export function purchaseFilterIsActive(filter: PoListFilter): boolean {
  return Boolean(filter.q || filter.statuses?.length || filter.invoiced || filter.returned)
}

function withParams(path: string, address: Address, keys: readonly string[]): ListExport {
  const params = new URLSearchParams()
  for (const key of keys) {
    const value = address.get(key)
    if (value) params.set(key, value)
  }
  const query = params.toString()
  return { exportUrl: query ? `${path}?${query}` : path, filtered: query !== '' }
}

/** `customFieldApplied`: the list says it is filtering by the address's custom field (a stale one is ignored there and here). */
export function salesListExport(address: Address, customFieldApplied: boolean): ListExport {
  if (!salesFilterIsActive(salesExportFilter(address)) && !customFieldApplied) return { exportUrl: '/api/export/sales', filtered: false }
  return withParams('/api/export/sales', address, ['q', 'status', 'invoicing', 'completed', 'archived', 'quotes', ...(customFieldApplied ? ['cf', 'cfv'] : [])])
}

export function purchaseListExport(address: Address): ListExport {
  if (!purchaseFilterIsActive(purchaseExportFilter(address))) return { exportUrl: '/api/export/purchase-orders', filtered: false }
  return withParams('/api/export/purchase-orders', address, ['q', 'status', 'invoiced', 'returned', 'archived'])
}

/** A directory list (customers, suppliers, supplier products) filtered by its search box. */
export function searchListExport(path: string, search: string): ListExport {
  return search.trim()
    ? { exportUrl: `${path}?${new URLSearchParams({ search }).toString()}`, filtered: true }
    : { exportUrl: path, filtered: false }
}
