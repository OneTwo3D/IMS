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
import { wcFetch } from '@/lib/connectors/woocommerce/api'

/** memberIdentityKeys entry written when a record is spared: `${SPARED_EMAIL_PREFIX}<customerId>` -> sha256 of its trimmed, lower-cased IMS email at that time. */
export const SPARED_EMAIL_PREFIX = 'sparedEmail:'

/** Same for a record HELD BACK from the erasure (same mailbox as a spared one): `${HELD_EMAIL_PREFIX}<customerId>` -> sha256 of its trimmed, lower-cased IMS email when it was held. */
export const HELD_EMAIL_PREFIX = 'heldEmail:'

const CONNECTOR = 'woocommerce'

export const emailKey = (email: string | null | undefined): string => (email ?? '').trim().toLowerCase()

export function emailHash(email: string | null | undefined): string | null {
  const key = emailKey(email)
  return key === '' ? null : createHash('sha256').update(key, 'utf8').digest('hex')
}

/** The ids of the records saved as held back on the request (memberIdentityKeys). */
export function savedHeldIds(saved: unknown): string[] {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return []
  return Object.keys(saved as Record<string, unknown>).filter((k) => k.startsWith(HELD_EMAIL_PREFIX)).map((k) => k.slice(HELD_EMAIL_PREFIX.length))
}

/** `wooIds`: every storefront customer id of the records (links and orders). `linked`: only the ids of a storefront account LINK (the ones whose account email is read from the shop). */
export type ProtectedIdentities = { emails: Map<string, string>; wooIds: Map<string, string>; linked: Map<string, string> }
export type Collision = { kind: 'email' | 'storefront-customer'; recordId: string }

/** The protected set of the given spared and held records. `saved` is the request's memberIdentityKeys. */
export async function protectedIdentities(spared: string[], held: string[], saved: unknown): Promise<ProtectedIdentities> {
  const out: ProtectedIdentities = { emails: new Map(), wooIds: new Map(), linked: new Map() }
  // held records persisted on the request stay protected on every later click, whatever this click recomputed
  const heldAll = [...new Set([...held, ...savedHeldIds(saved)])]
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
    for (const [k, v] of Object.entries(saved as Record<string, unknown>)) {
      if (typeof v !== 'string') continue
      if (k.startsWith(SPARED_EMAIL_PREFIX) && spared.includes(k.slice(SPARED_EMAIL_PREFIX.length))) out.emails.set(v, k.slice(SPARED_EMAIL_PREFIX.length))
      if (k.startsWith(HELD_EMAIL_PREFIX) && v !== '') out.emails.set(v, k.slice(HELD_EMAIL_PREFIX.length))
    }
  }
  const ids = [...new Set([...spared, ...heldAll])]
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
  for (const l of links) { out.wooIds.set(String(l.externalCustomerId), l.customerId); out.linked.set(String(l.externalCustomerId), l.customerId) }
  return out
}

export type WooAccountEmails = { ok: true; emails: Map<string, string> } | { ok: false }
export type WooCustomerReader = (path: string) => Promise<{ data: unknown; error?: string }>

/**
 * The CURRENT WooCommerce account email of every linked storefront customer of the spared and held records, as hashes mapped to the IMS record (READ ONLY: GET /customers/<id>, never a write).
 * IMS never rewrites its own email when the person changes the address in "My account", and the storefront erases the WordPress user that owns the email it is sent, so this is the address
 * the storefront will really match. A customer the shop no longer has (404) holds nothing; ANY other failure returns `ok: false` and the caller refuses the send (fail closed).
 * `cache` keeps the answers for the rest of one click.
 */
export async function wooAccountEmails(linked: Map<string, string>, cache: Map<string, string | null> = new Map(), read: WooCustomerReader = (path) => wcFetch(path)): Promise<WooAccountEmails> {
  const emails = new Map<string, string>()
  for (const [wooId, recordId] of linked) {
    if (!/^[1-9][0-9]{0,18}$/.test(wooId)) continue
    if (!cache.has(wooId)) {
      let result: { data: unknown; error?: string }
      try {
        result = await read(`/customers/${wooId}`)
      } catch {
        return { ok: false }
      }
      if (result.error) {
        if (/\b404\b/.test(result.error)) { cache.set(wooId, null); continue }
        return { ok: false }
      }
      const email = result.data && typeof result.data === 'object' ? (result.data as { email?: unknown }).email : undefined
      cache.set(wooId, typeof email === 'string' ? emailHash(email) : null)
    }
    const h = cache.get(wooId)
    if (h && !emails.has(h)) emails.set(h, recordId)
  }
  return { ok: true, emails }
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
