import { db } from '@/lib/db'
import { hasPermission } from '@/lib/permissions'
import { buildPurchaseOrderListWhere, buildSalesOrderListWhere, escapeLikePattern, ORDER_LIST_MIN_SUBSTRING_LENGTH } from '@/lib/domain/lists/order-list-query'
import { customerSearchWhere } from '@/lib/domain/lists/directory-search'
import { supplierSearchWhere } from '@/lib/domain/lists/supplier-search'
import { buildProductListWhere } from '@/lib/products/list-filter'

/**
 * The read-only search behind the top-bar search field. Each group appears only for a role that can open the page its
 * results lead to, and uses the same filter as that list, so the two agree. Results carry a record id, names and
 * numbers only: never an e-mail address or a postal address. Nothing typed is logged here.
 */
export type SearchGroupKey = 'orders' | 'products' | 'customers' | 'purchaseOrders' | 'suppliers'
/** `exact`: the typed text is this record's barcode or number, so Enter alone opens it. */
export type SearchHit = { id: string; label: string; detail: string; href: string; exact?: boolean }
export type SearchGroup = { key: SearchGroupKey; title: string; hits: SearchHit[]; moreHref: string }

const LIMIT = 5

/** Same 3-character floor as the order lists: pg_trgm cannot serve a 2-character pattern, so it would be a table scan. */
export const GLOBAL_SEARCH_MIN_CHARS = ORDER_LIST_MIN_SUBSTRING_LENGTH
export const GLOBAL_SEARCH_MAX_CHARS = 80

export function normaliseQuery(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, GLOBAL_SEARCH_MAX_CHARS).trim()
}

const EMAIL = /[^\s<>(),;]+@[^\s<>(),;]+/g

/** A name field as shown in a result: anything shaped like an e-mail address typed or imported into it is dropped. */
export function displayName(value: string | null | undefined): string {
  return (value ?? '').replace(EMAIL, '').replace(/<\s*>|\(\s*\)/g, '').replace(/\s+/g, ' ').trim()
}

const equalsText = (value: string) => ({ equals: escapeLikePattern(value), mode: 'insensitive' as const })

/** Exact rows first, then the list's rows, without repeats, at most LIMIT. */
function merge<T extends { id: string }>(exact: T[], listed: T[]): Array<T & { exact: boolean }> {
  const ids = new Set(exact.map((row) => row.id))
  return [...exact.map((row) => ({ ...row, exact: true })), ...listed.filter((row) => !ids.has(row.id)).map((row) => ({ ...row, exact: false }))].slice(0, LIMIT)
}

const hit = (id: string, label: string, detail: string, href: string, exact: boolean): SearchHit =>
  ({ id, label, detail, href, ...(exact ? { exact: true } : {}) })

const ORDER_SELECT = { id: true, orderNumber: true, externalOrderNumber: true, customerName: true } as const

async function searchOrders(q: string): Promise<SearchHit[]> {
  const orderBy = [{ createdAt: 'desc' as const }, { id: 'desc' as const }]
  const [exact, listed] = await Promise.all([
    db.salesOrder.findMany({
      where: { OR: [{ orderNumber: equalsText(q) }, { externalOrderNumber: equalsText(q) }] },
      select: ORDER_SELECT, orderBy, take: LIMIT,
    }),
    db.salesOrder.findMany({ where: buildSalesOrderListWhere({ q }), select: ORDER_SELECT, orderBy, take: LIMIT }),
  ])
  return merge(exact, listed).map((o) => {
    const number = o.orderNumber ?? o.externalOrderNumber ?? o.id.slice(0, 8)
    const shopNumber = o.externalOrderNumber && o.externalOrderNumber !== number ? `#${o.externalOrderNumber}` : ''
    return hit(o.id, number, [displayName(o.customerName), shopNumber].filter(Boolean).join(' · '), `/sales/${o.id}`, o.exact)
  })
}

const PRODUCT_SELECT = { id: true, sku: true, name: true, barcode: true, lifecycleStatus: true } as const

async function searchProducts(q: string): Promise<SearchHit[]> {
  const orderBy = [{ name: 'asc' as const }, { sku: 'asc' as const }, { id: 'asc' as const }]
  const [barcode, sku, listed] = await Promise.all([
    db.product.findMany({ where: { barcode: q }, select: PRODUCT_SELECT, take: 1 }),
    db.product.findMany({ where: { sku: equalsText(q) }, select: PRODUCT_SELECT, orderBy, take: LIMIT }),
    // 'ALL': variations too, so a variation's SKU or barcode opens the variation. The list's own filter otherwise.
    db.product.findMany({ where: buildProductListWhere({ search: q, type: 'ALL' }), select: PRODUCT_SELECT, orderBy, take: LIMIT }),
  ])
  const scanned = new Set(barcode.map((p) => p.id))
  return merge([...barcode, ...sku.filter((p) => !scanned.has(p.id))], listed).map((p) =>
    hit(p.id, p.name, p.lifecycleStatus === 'ARCHIVED' ? `${p.sku} · Archived` : p.sku, `/inventory/${p.id}`, p.exact))
}

const PO_SELECT = { id: true, reference: true, supplier: { select: { name: true } } } as const

async function searchPurchaseOrders(q: string): Promise<SearchHit[]> {
  const orderBy = [{ createdAt: 'desc' as const }, { id: 'desc' as const }]
  const [exact, listed] = await Promise.all([
    db.purchaseOrder.findMany({ where: { reference: equalsText(q) }, select: PO_SELECT, orderBy, take: LIMIT }),
    db.purchaseOrder.findMany({ where: buildPurchaseOrderListWhere({ q }), select: PO_SELECT, orderBy, take: LIMIT }),
  ])
  return merge(exact, listed).map((p) => hit(p.id, p.reference, displayName(p.supplier?.name), `/purchase-orders/${p.id}`, p.exact))
}

async function searchCustomers(q: string): Promise<SearchHit[]> {
  const rows = await db.customer.findMany({
    where: { archived: false, gdprAnonymisedAt: null, ...customerSearchWhere(q) },
    select: { id: true, firstName: true, lastName: true, company: true },
    orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }, { id: 'asc' }],
    take: LIMIT,
  })
  return rows.map((c) => {
    const name = displayName(`${c.firstName ?? ''} ${c.lastName ?? ''}`)
    const company = displayName(c.company)
    return hit(c.id, name || company || 'Customer', name ? company : '', `/sales/contacts/${c.id}`, false)
  })
}

async function searchSuppliers(q: string): Promise<SearchHit[]> {
  const rows = await db.supplier.findMany({
    where: supplierSearchWhere(q),
    select: { id: true, name: true, active: true },
    orderBy: [{ active: 'desc' }, { name: 'asc' }, { id: 'asc' }],
    take: LIMIT,
  })
  return rows.map((s) => hit(s.id, displayName(s.name) || 'Supplier', s.active ? '' : 'Inactive', `/purchase-orders/suppliers/${s.id}`, false))
}

export async function globalSearch(role: string, rawQuery: string): Promise<SearchGroup[]> {
  // SUPPLIER is an external party: nothing here is scoped to its own rows, so it gets nothing at all.
  if (!hasPermission(role, 'internal')) return []
  const q = normaliseQuery(rawQuery)
  if (q.length < GLOBAL_SEARCH_MIN_CHARS) return []
  const enc = encodeURIComponent(q)
  const areas = [
    { key: 'orders', title: 'Sales orders', permission: 'sales', moreHref: `/sales?q=${enc}`, search: searchOrders },
    { key: 'products', title: 'Products', permission: 'inventory', moreHref: `/inventory?search=${enc}&type=ALL`, search: searchProducts },
    { key: 'purchaseOrders', title: 'Purchase orders', permission: 'purchasing', moreHref: `/purchase-orders?q=${enc}`, search: searchPurchaseOrders },
    { key: 'customers', title: 'Customers', permission: 'sales', moreHref: `/sales/contacts?search=${enc}`, search: searchCustomers },
    { key: 'suppliers', title: 'Suppliers', permission: 'purchasing', moreHref: `/purchase-orders/suppliers?search=${enc}`, search: searchSuppliers },
  ] as const
  const groups = await Promise.all(
    areas
      .filter((area) => hasPermission(role, area.permission))
      .map(async ({ key, title, moreHref, search }) => ({ key, title, moreHref, hits: await search(q) })),
  )
  // A scanned barcode first, then any other exact number; within that the order above (the sort is stable).
  const rank = (g: SearchGroup) => (!g.hits[0]?.exact ? 2 : g.key === 'products' ? 0 : 1)
  return groups.filter((g) => g.hits.length > 0).sort((a, b) => rank(a) - rank(b))
}
