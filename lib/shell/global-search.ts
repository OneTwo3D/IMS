import { db } from '@/lib/db'
import { hasPermission } from '@/lib/permissions'
import { normaliseListQuery, ORDER_LIST_MIN_SUBSTRING_LENGTH } from '@/lib/domain/lists/order-list-query'

/**
 * Minimal read-only navigation search behind the top-bar search field: orders, products, customers and purchase
 * orders by number, SKU, name or e-mail. It only finds records and links to them; every record page keeps its own
 * permission checks. Each group appears only for roles that can open that area.
 */
export type SearchHit = { id: string; label: string; detail: string; href: string }
export type SearchGroup = { key: 'orders' | 'products' | 'customers' | 'purchaseOrders'; title: string; hits: SearchHit[]; moreHref: string }

const LIMIT = 5

/** Same 3-character floor as the order lists: pg_trgm cannot serve a 2-character pattern, so it would be a table scan. */
export const GLOBAL_SEARCH_MIN_CHARS = ORDER_LIST_MIN_SUBSTRING_LENGTH

export function normaliseQuery(raw: string): string {
  return normaliseListQuery(raw.replace(/\s+/g, ' ')).slice(0, 80)
}

/** Escape the LIKE wildcards (and the escape character) so user input is matched literally by Prisma's `contains`. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`)
}

export async function globalSearch(role: string, rawQuery: string): Promise<SearchGroup[]> {
  const q = normaliseQuery(rawQuery)
  if (q.length < GLOBAL_SEARCH_MIN_CHARS) return []
  const contains = { contains: escapeLikePattern(q), mode: 'insensitive' as const }
  const enc = encodeURIComponent(q)
  const groups: SearchGroup[] = []

  const [orders, products, customers, purchaseOrders] = await Promise.all([
    hasPermission(role, 'sales')
      ? db.salesOrder.findMany({
          where: { OR: [{ orderNumber: contains }, { externalOrderNumber: contains }, { customerName: contains }] },
          select: { id: true, orderNumber: true, externalOrderNumber: true, customerName: true, status: true },
          orderBy: { createdAt: 'desc' },
          take: LIMIT,
        })
      : [],
    hasPermission(role, 'inventory')
      ? db.product.findMany({
          where: { active: true, OR: [{ sku: contains }, { name: contains }] },
          select: { id: true, sku: true, name: true },
          orderBy: { sku: 'asc' },
          take: LIMIT,
        })
      : [],
    hasPermission(role, 'sales')
      ? db.customer.findMany({
          where: { archived: false, gdprAnonymisedAt: null, OR: [{ firstName: contains }, { lastName: contains }, { company: contains }, { email: contains }] },
          select: { id: true, firstName: true, lastName: true, company: true, email: true },
          orderBy: { lastName: 'asc' },
          take: LIMIT,
        })
      : [],
    hasPermission(role, 'purchasing')
      ? db.purchaseOrder.findMany({
          where: { reference: contains },
          select: { id: true, reference: true, status: true },
          orderBy: { createdAt: 'desc' },
          take: LIMIT,
        })
      : [],
  ])

  if (orders.length) {
    groups.push({
      key: 'orders', title: 'Sales orders', moreHref: `/sales?q=${enc}`,
      hits: orders.map((o) => ({
        id: o.id,
        label: o.orderNumber ?? o.externalOrderNumber ?? o.id.slice(0, 8),
        detail: o.customerName ?? '',
        href: `/sales/${o.id}`,
      })),
    })
  }
  if (products.length) {
    groups.push({
      key: 'products', title: 'Products', moreHref: `/inventory?search=${enc}`,
      hits: products.map((p) => ({ id: p.id, label: p.sku, detail: p.name, href: `/inventory/${p.id}` })),
    })
  }
  if (customers.length) {
    groups.push({
      key: 'customers', title: 'Customers', moreHref: `/sales/contacts?search=${enc}`,
      hits: customers.map((c) => ({
        id: c.id,
        label: `${c.firstName} ${c.lastName}`.trim() || c.company || c.email || 'Customer',
        detail: [c.company, c.email].filter(Boolean).join(' · '),
        href: `/sales/contacts/${c.id}`,
      })),
    })
  }
  if (purchaseOrders.length) {
    groups.push({
      key: 'purchaseOrders', title: 'Purchase orders', moreHref: `/purchase-orders?q=${enc}`,
      hits: purchaseOrders.map((p) => ({ id: p.id, label: p.reference, detail: '', href: `/purchase-orders/${p.id}` })),
    })
  }
  return groups
}
