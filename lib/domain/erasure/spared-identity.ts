/**
 * EVERYTHING THE STOREFRONT HOLDS FOR A RECORD THE OPERATOR SPARED (or that an erasure held back), as comparable values.
 *
 * WooCommerce erases whatever WordPress account and orders carry the email it is sent (matched ignoring capitals), and whatever is linked to a storefront customer id. IMS's own
 * email for a spared record is only one of the addresses involved: the person's Woo account or an order's billing email may differ from it, and an operator may have edited the
 * IMS email since. So the protected set is: the address captured when the record was spared (a hash saved on the request, never the address), its current IMS email, the customer
 * email on every order of the record, and the storefront customer ids linked to the record or carried by its orders. A member whose email, or storefront customer id, is in the set
 * must never be sent to the storefront (lib/domain/erasure/storefront-erasure.ts).
 */
import { createHash } from 'node:crypto'
import { db } from '@/lib/db'

/** memberIdentityKeys entry written when a record is spared: `${SPARED_EMAIL_PREFIX}<customerId>` -> sha256 of its trimmed, lower-cased IMS email at that time. */
export const SPARED_EMAIL_PREFIX = 'sparedEmail:'

const CONNECTOR = 'woocommerce'

export const emailKey = (email: string | null | undefined): string => (email ?? '').trim().toLowerCase()

export function emailHash(email: string | null | undefined): string | null {
  const key = emailKey(email)
  return key === '' ? null : createHash('sha256').update(key, 'utf8').digest('hex')
}

export type ProtectedIdentities = { emails: Map<string, string>; wooIds: Map<string, string> }
export type Collision = { kind: 'email' | 'storefront-customer'; recordId: string }

/** The protected set of the given spared and held records. `saved` is the request's memberIdentityKeys. */
export async function protectedIdentities(spared: string[], held: string[], saved: unknown): Promise<ProtectedIdentities> {
  const out: ProtectedIdentities = { emails: new Map(), wooIds: new Map() }
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
    for (const [k, v] of Object.entries(saved as Record<string, unknown>)) {
      if (k.startsWith(SPARED_EMAIL_PREFIX) && typeof v === 'string' && spared.includes(k.slice(SPARED_EMAIL_PREFIX.length))) out.emails.set(v, k.slice(SPARED_EMAIL_PREFIX.length))
    }
  }
  const ids = [...new Set([...spared, ...held])]
  if (ids.length === 0) return out
  const [customers, orders, links] = await Promise.all([
    db.customer.findMany({ where: { id: { in: ids } }, select: { id: true, email: true } }),
    db.salesOrder.findMany({ where: { customerId: { in: ids } }, select: { customerId: true, customerEmail: true, externalCustomerId: true } }),
    db.shoppingCustomerLink.findMany({ where: { customerId: { in: ids }, connector: CONNECTOR }, select: { customerId: true, externalCustomerId: true } }),
  ])
  const addEmail = (email: string | null, id: string) => { const h = emailHash(email); if (h && !out.emails.has(h)) out.emails.set(h, id) }
  for (const c of customers) addEmail(c.email, c.id)
  for (const o of orders) {
    if (!o.customerId) continue
    addEmail(o.customerEmail, o.customerId)
    if (o.externalCustomerId) out.wooIds.set(String(o.externalCustomerId), o.customerId)
  }
  for (const l of links) out.wooIds.set(String(l.externalCustomerId), l.customerId)
  return out
}

/** The first collision between a member (its CURRENT email as read now, its storefront customer ids) and the protected set, or null. */
export async function collisionFor(memberId: string, email: string | null | undefined, set: ProtectedIdentities): Promise<Collision | null> {
  const h = emailHash(email)
  if (h && set.emails.has(h) && set.emails.get(h) !== memberId) return { kind: 'email', recordId: set.emails.get(h)! }
  if (set.wooIds.size === 0) return null
  const [orders, links] = await Promise.all([
    db.salesOrder.findMany({ where: { customerId: memberId, externalCustomerId: { not: null } }, select: { externalCustomerId: true } }),
    db.shoppingCustomerLink.findMany({ where: { customerId: memberId, connector: CONNECTOR }, select: { externalCustomerId: true } }),
  ])
  for (const id of [...orders.map((o) => String(o.externalCustomerId)), ...links.map((l) => String(l.externalCustomerId))]) {
    const owner = set.wooIds.get(id)
    if (owner && owner !== memberId) return { kind: 'storefront-customer', recordId: owner }
  }
  return null
}
