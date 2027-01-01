/**
 * Server-side search / filter / pagination for the Sales Orders and Purchase Orders lists.
 *
 * These lists used to load the newest 200 rows into the browser and filter THERE, so a search for
 * an older order came back empty and read as "this order does not exist". Everything here builds
 * Prisma `where` clauses so the database does the work across ALL rows, and the page shows a count
 * and a pager.
 *
 * Two rules, each deliberate:
 *   - The DEFAULT view hides finished work (completed/delivered sales orders) and archived rows,
 *     and says so on screen with a count and a one-click way to show them.
 *   - A SEARCH always looks at everything, including completed and archived rows. An archived row
 *     is only hidden from the operational list; it is still a real order a customer may ring about.
 *
 * Archiving is a display concern. Nothing in here touches what any financial report counts.
 */
import type { Prisma } from '@/app/generated/prisma/client'

export const ORDER_LIST_PAGE_SIZE = 50
/** Longest search text sent to the database. */
export const ORDER_LIST_MAX_QUERY_LENGTH = 100
/**
 * Below this length a search is NOT a substring scan (one or two characters would fan out into many
 * case-insensitive scans over every order). Shorter input only matches an order number or reference
 * exactly, and the page asks for more characters.
 */
export const ORDER_LIST_MIN_SUBSTRING_LENGTH = 3

export function isShortListQuery(q: string | null | undefined): boolean {
  const n = normaliseListQuery(q).length
  return n > 0 && n < ORDER_LIST_MIN_SUBSTRING_LENGTH
}

export const SO_STATUSES = [
  'DRAFT', 'PENDING_PAYMENT', 'ON_HOLD', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING',
  'SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED',
] as const
export type SoListStatus = (typeof SO_STATUSES)[number]

/** The sales order list's Invoicing filter: SalesOrder.invoicingState (lib/domain/sales/invoicing-state.ts). */
export const SO_INVOICING_FILTERS = ['NOT_INVOICED', 'PARTIALLY_INVOICED', 'FULLY_INVOICED'] as const
export type SoInvoicingFilter = (typeof SO_INVOICING_FILTERS)[number]

export const SO_COMPLETED_STATUSES = ['COMPLETED', 'DELIVERED'] as const satisfies readonly SoListStatus[]

/** The columns the sales order list can sort by. An allow-list: nothing else from the address reaches the database. */
export const SO_SORT_FIELDS = ['order', 'customer', 'status', 'total', 'warehouse', 'created', 'items', 'shippedDate', 'payment', 'shipping'] as const
export type SoSortField = (typeof SO_SORT_FIELDS)[number]

/** The sales order list opens newest first. */
export const DEFAULT_SO_SORT: { sort: SoSortField; dir: 'asc' | 'desc' } = { sort: 'created', dir: 'desc' }

/** Reads `sort` and `dir` from the address; anything unknown falls back to the default. */
export function normaliseSoSort(sort: string | null | undefined, dir: string | null | undefined): { sort: SoSortField; dir: 'asc' | 'desc' } {
  const field = (SO_SORT_FIELDS as readonly string[]).includes(sort ?? '') ? (sort as SoSortField) : DEFAULT_SO_SORT.sort
  const fallbackDir = field === DEFAULT_SO_SORT.sort ? DEFAULT_SO_SORT.dir : 'asc'
  return { sort: field, dir: dir === 'asc' || dir === 'desc' ? dir : fallbackDir }
}

/** The database order for the whole list (not just the page shown). Blank values go last; id breaks every tie, so pages never overlap. */
export function buildSalesOrderListOrderBy({ sort, dir }: { sort: SoSortField; dir: 'asc' | 'desc' } = DEFAULT_SO_SORT): Prisma.SalesOrderOrderByWithRelationInput[] {
  const blanksLast = { sort: dir, nulls: 'last' as const }
  if (sort === 'created') return [{ createdAt: dir }, { id: dir }]
  const primary: Prisma.SalesOrderOrderByWithRelationInput[] =
    sort === 'order' ? [{ orderNumber: blanksLast }, { externalOrderNumber: blanksLast }]
    : sort === 'customer' ? [{ customerName: blanksLast }]
    : sort === 'status' ? [{ status: dir }]
    : sort === 'total' ? [{ totalBase: dir }]
    : sort === 'warehouse' ? [{ shipFromWarehouse: { name: dir } }]
    : sort === 'items' ? [{ lines: { _count: dir } }]
    : sort === 'shippedDate' ? [{ shippedAt: blanksLast }]
    : sort === 'payment' ? [{ paymentMethodTitle: blanksLast }]
    : [{ shippingService: blanksLast }]
  return [...primary, { createdAt: 'desc' }, { id: 'desc' }]
}

export const PO_STATUSES = [
  'DRAFT', 'RFQ_SENT', 'QUOTE_RECEIVED', 'PO_SENT', 'SHIPPED', 'PARTIALLY_RECEIVED', 'RECEIVED',
  'CLOSED', 'INVOICED', 'PARTIALLY_RETURNED', 'RETURNED', 'CANCELLED',
] as const
export type PoListStatus = (typeof PO_STATUSES)[number]

export type ListPage = { page: number; pageSize: number; total: number; pageCount: number }

export function normaliseListQuery(q: string | null | undefined): string {
  return (q ?? '').trim().slice(0, ORDER_LIST_MAX_QUERY_LENGTH)
}

export function normalisePage(page: number | string | null | undefined): number {
  const n = typeof page === 'string' ? Number.parseInt(page, 10) : page
  return typeof n === 'number' && Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1
}

export function normaliseStatuses<T extends string>(raw: readonly string[] | string | null | undefined, allowed: readonly T[]): T[] {
  const list = typeof raw === 'string' ? raw.split(',') : [...(raw ?? [])]
  const set = new Set(allowed as readonly string[])
  return [...new Set(list.map((s) => s.trim()).filter((s) => set.has(s)))] as T[]
}

export function buildListPage(page: number, pageSize: number, total: number): ListPage {
  return { page, pageSize, total, pageCount: Math.max(1, Math.ceil(total / pageSize)) }
}

const eq = (value: string) => ({ equals: value, mode: 'insensitive' as const })
/** Escape the LIKE wildcards (and the escape character) so user input is matched literally by Prisma's `contains`. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`)
}
const ci = (value: string) => ({ contains: escapeLikePattern(value), mode: 'insensitive' as const })

export type SoListFilter = {
  q?: string
  statuses?: SoListStatus[]
  /** Invoicing state picks (Not / Partially / Fully invoiced). Orthogonal to `statuses`; an explicit pick, like a status pick, includes completed orders. */
  invoicing?: SoInvoicingFilter[]
  /** Show COMPLETED / DELIVERED orders in the default view. Search and an explicit status pick always include them. */
  showCompleted?: boolean
  /** Show archived orders in the default view. Search always includes them. */
  includeArchived?: boolean
  /** The Quotes tab: only quotations (o3d-ngmt.16). Combines with search and the other filters. */
  quotesOnly?: boolean
  /** Only orders whose custom field (by definition id) holds this value. Resolved from the list address by lib/custom-fields/filter.ts. */
  customField?: { definitionId: string; valueText?: string; valueBoolean?: boolean }
}

/** What the default view is hiding, so the page can say so. */
export type SoListHidden = { completed: boolean; archived: boolean }

export function soListHides(filter: SoListFilter): SoListHidden {
  const q = normaliseListQuery(filter.q)
  const searching = q.length > 0
  const explicit = (filter.statuses?.length ?? 0) > 0 || (filter.invoicing?.length ?? 0) > 0
  return {
    completed: !searching && !explicit && !filter.showCompleted,
    archived: !searching && !filter.includeArchived,
  }
}

export function buildSalesOrderListWhere(filter: SoListFilter): Prisma.SalesOrderWhereInput {
  const q = normaliseListQuery(filter.q)
  const hides = soListHides(filter)
  const and: Prisma.SalesOrderWhereInput[] = []

  if (hides.archived) and.push({ archived: { not: true } })
  if (filter.quotesOnly) and.push({ isQuote: true })
  if (filter.statuses && filter.statuses.length > 0) and.push({ status: { in: filter.statuses } })
  else if (hides.completed) and.push({ status: { notIn: [...SO_COMPLETED_STATUSES] } })
  // The invoicing state is its own column: a cancelled order keeps the state it had, so this filter never reads the status.
  if (filter.invoicing && filter.invoicing.length > 0) and.push({ invoicingState: { in: filter.invoicing } })

  if (q && q.length < ORDER_LIST_MIN_SUBSTRING_LENGTH) {
    and.push({ OR: [{ orderNumber: eq(q) }, { externalOrderNumber: eq(q) }] })
  } else if (q) {
    and.push({
      OR: [
        { orderNumber: ci(q) },
        { externalOrderNumber: ci(q) },
        { customerName: ci(q) },
        { customerEmail: ci(q) },
        { trackingNumber: ci(q) },
        { shoppingLinks: { some: { OR: [{ externalOrderNumber: ci(q) }, { externalOrderId: ci(q) }] } } },
        { lines: { some: { sku: ci(q) } } },
        { shipments: { some: { trackingNumber: ci(q) } } },
      ],
    })
  }
  if (filter.customField) {
    const { definitionId, valueText, valueBoolean } = filter.customField
    and.push({ customFieldValues: { some: { definitionId, ...(valueText !== undefined ? { valueText } : {}), ...(valueBoolean !== undefined ? { valueBoolean } : {}) } } })
  }
  return and.length ? { AND: and } : {}
}

export type PoListFilter = {
  q?: string
  statuses?: PoListStatus[]
  invoiced?: boolean
  returned?: boolean
  includeArchived?: boolean
}

export function poListHidesArchived(filter: PoListFilter): boolean {
  return normaliseListQuery(filter.q).length === 0 && !filter.includeArchived
}

export function buildPurchaseOrderListWhere(filter: PoListFilter): Prisma.PurchaseOrderWhereInput {
  const q = normaliseListQuery(filter.q)
  const and: Prisma.PurchaseOrderWhereInput[] = []

  if (poListHidesArchived(filter)) and.push({ archived: { not: true } })
  if (filter.statuses && filter.statuses.length > 0) and.push({ status: { in: filter.statuses } })
  if (filter.invoiced) and.push({ invoices: { some: {} } })
  if (filter.returned) and.push({ lines: { some: { qtyReturned: { gt: 0 } } } })

  if (q && q.length < ORDER_LIST_MIN_SUBSTRING_LENGTH) {
    and.push({ reference: eq(q) })
  } else if (q) {
    and.push({
      OR: [
        { reference: ci(q) },
        { supplierRef: ci(q) },
        { trackingNumber: ci(q) },
        { supplier: { name: ci(q) } },
        { lines: { some: { product: { sku: ci(q) } } } },
      ],
    })
  }
  return and.length ? { AND: and } : {}
}

export const PO_SORT_FIELDS = ['reference', 'supplier', 'created', 'status', 'total'] as const
export type PoSortField = (typeof PO_SORT_FIELDS)[number]
export type SortDirection = 'asc' | 'desc'

/** The sort the list opens with: newest first. */
export const DEFAULT_PO_SORT: { sort: PoSortField; dir: SortDirection } = { sort: 'created', dir: 'desc' }

/** Reads `sort` and `dir` from the address; anything unknown falls back to the default. */
export function normalisePoSort(
  sort: string | null | undefined,
  dir: string | null | undefined,
): { sort: PoSortField; dir: SortDirection } {
  const field = (PO_SORT_FIELDS as readonly string[]).includes(sort ?? '') ? (sort as PoSortField) : DEFAULT_PO_SORT.sort
  const fallbackDir = field === DEFAULT_PO_SORT.sort ? DEFAULT_PO_SORT.dir : 'asc'
  return { sort: field, dir: dir === 'asc' || dir === 'desc' ? dir : fallbackDir }
}

/** Database ordering for the PO list. Always ends on `id`, so paging is stable across ties. */
export function buildPurchaseOrderListOrderBy(
  sort: PoSortField = DEFAULT_PO_SORT.sort,
  dir: SortDirection = DEFAULT_PO_SORT.dir,
): Prisma.PurchaseOrderOrderByWithRelationInput[] {
  const primary: Prisma.PurchaseOrderOrderByWithRelationInput =
    sort === 'reference' ? { reference: dir }
    : sort === 'supplier' ? { supplier: { name: dir } }
    : sort === 'status' ? { status: dir }
    : sort === 'total' ? { totalBase: dir }
    : { createdAt: dir }
  return sort === 'created' ? [primary, { id: dir }] : [primary, { createdAt: 'desc' }, { id: 'desc' }]
}
