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

/** `wooIds`: every storefront customer id of the records (links and orders); the account email of each is read from the shop. */
export type ProtectedIdentities = { emails: Map<string, string>; wooIds: Map<string, string> }
export type Collision = { kind: 'email' | 'storefront-customer'; recordId: string }

/** The protected set of the given spared and held records. `saved` is the request's memberIdentityKeys. */
export async function protectedIdentities(spared: string[], held: string[], saved: unknown): Promise<ProtectedIdentities> {
  const out: ProtectedIdentities = { emails: new Map(), wooIds: new Map() }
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
  for (const l of links) out.wooIds.set(String(l.externalCustomerId), l.customerId)
  return out
}

/** Why the shop could not tell whom a storefront customer id belongs to. `unavailable`: a rate limit, server error, timeout or transport failure that persisted (`attempts` reads were made; a retry later may work).
 * `refused`: a definite 4xx answer (not retried; `status`), which only a change of the API user or route fixes. `unreadable`: an answer without a usable email field. `no-identity`: the account has neither an account
 * email nor a billing email (or a privacy filter hides both), so nobody can say whose it is. */
export type WooReadFailure = { ok: false; reason: 'unavailable' | 'refused' | 'unreadable' | 'no-identity'; recordId: string; attempts: number; status?: number }
export type WooAccountEmails = { ok: true; emails: Map<string, string> } | WooReadFailure
export type WooCustomerReader = (path: string, signal?: AbortSignal) => Promise<{ data: unknown; error?: string; retryAfterMs?: number }>

/** (The 429 test is the same one as `isWcRateLimited` of the order-page walk; that module sits in a connector folder this layer may not import.)
 * A read that failed for a reason a second try can cure: 429, 5xx, a timeout or transport error (anything that is not a definite WooCommerce 4xx answer). A 404, 401 or 403 is never retried. */
const isTransientWooReadError = (error: string): boolean => /^WC API error: 429\b/.test(error) || /^WC API error: 5\d\d\b/.test(error) || !/^WC API error: \d{3}\b/.test(error)

/**
 * Retry policy of the per-send shop reads (mutable so a test can set the waits to 0). `attempts` counts the first try. `totalBudgetMs` caps ALL the time one pass over the accounts (one call of wooAccountEmails: every account, retries and waits included) may take, retries and waits included (the read runs
 * inside the operator's web request); `attemptTimeoutMs` caps a single try; a try that threw (a timeout or a transport error) is retried at most `maxThrownRetries` times, because a hanging shop does not recover in a second.
 */
export const wooReadRetry = { attempts: 3, backoffMs: 500, retryAfterCapMs: 10_000, totalBudgetMs: 30_000, attemptTimeoutMs: 15_000, maxThrownRetries: 1, now: () => Date.now(), sleep: (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) }) }

type ReadOutcome = { data: unknown; error?: string; attempts: number }

/** One read with retries on a transient failure: backs off 0.5 s, 1 s, honours the shop's Retry-After up to a cap (a longer one ends the retries and the caller refuses). A thrown error counts as a transient failure but is retried once at most; the whole read stops at the total budget. */
async function readWithRetry(read: WooCustomerReader, path: string, started: number): Promise<ReadOutcome> {
  let wait = wooReadRetry.backoffMs
  let thrown = 0
  let last: ReadOutcome = { data: null, error: 'not read', attempts: 0 }
  for (let attempt = 1; attempt <= wooReadRetry.attempts; attempt += 1) {
    let retryAfterMs: number | undefined
    const remaining = wooReadRetry.totalBudgetMs - (wooReadRetry.now() - started)
    try {
      const r = await read(path, AbortSignal.timeout(Math.max(1, Math.min(wooReadRetry.attemptTimeoutMs, remaining))))
      if (!r.error) return { ...r, attempts: attempt }
      last = { data: r.data, error: r.error, attempts: attempt }
      retryAfterMs = r.retryAfterMs
      if (!isTransientWooReadError(r.error)) return last
    } catch {
      last = { data: null, error: 'transport error', attempts: attempt }
      thrown += 1
      if (thrown > wooReadRetry.maxThrownRetries) break
    }
    if (attempt === wooReadRetry.attempts) break
    const pause = retryAfterMs !== undefined ? retryAfterMs : wait
    if (retryAfterMs !== undefined && retryAfterMs > wooReadRetry.retryAfterCapMs) break
    if (wooReadRetry.now() - started + pause >= wooReadRetry.totalBudgetMs) break
    await wooReadRetry.sleep(pause)
    if (retryAfterMs === undefined) wait *= 2
  }
  return last
}

/** WooCommerce's answer for "there is no customer with this id": HTTP 404 AND the body code `woocommerce_rest_invalid_id` (wcFetch builds `WC API error: <status> <code>: <message>`). Any other 404 (no route, WAF, wrong base path) is NOT this. */
export const isWooCustomerGone = (error: string): boolean => /^WC API error: 404 woocommerce_rest_invalid_id(?::|\s*$)/.test(error)

const statusOf = (error: string): number | undefined => { const m = /^WC API error: (\d{3})\b/.exec(error); return m ? Number(m[1]) : undefined }
const stringField = (obj: unknown, key: string): string | undefined => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined
  const v = (obj as Record<string, unknown>)[key]
  return typeof v === 'string' ? v : undefined
}

/**
 * The CURRENT WooCommerce account email of EVERY storefront customer id of the spared and held records (`wooIds`: links AND the customer ids carried by their orders), as hashes mapped to the
 * IMS record (READ ONLY: GET /customers/<id>, never a write). IMS never rewrites its own email when the person changes the address in "My account", and the storefront erases the WordPress
 * user that owns the email it is sent, so this is the address the storefront will really match. Only a 404 with the WooCommerce "invalid id" code means the customer is gone (holds nothing);
 * ANY other failure (other 404, 5xx, transport error) or an answer without a string `email` returns `ok: false` with the reason, and the caller refuses the send (fail closed).
 * An account whose `email` is empty is identified by its billing email (WordPress allows a user with no email; WooCommerce copies the billing one onto it); an account with NEITHER (or one a privacy filter blanks)
 * is `no-identity`, never "holds nothing".
 * `cache` keeps the answers for the rest of one read; the storefront step passes a fresh one before every send.
 */
export async function wooAccountEmails(wooIds: Map<string, string>, cache: Map<string, string | null> = new Map(), read: WooCustomerReader = (path, signal) => wcFetch(path, {}, undefined, signal ? { signal } : {})): Promise<WooAccountEmails> {
  // ONE clock for the whole pass over the accounts: `totalBudgetMs` is the most this call spends on the shop, however many accounts it reads
  const started = wooReadRetry.now()
  const emails = new Map<string, string>()
  let proven = false
  const pendingBilling: Array<{ recordId: string; hash: string; attempts: number }> = []
  for (const [wooId, recordId] of wooIds) {
    if (!/^[1-9][0-9]{0,18}$/.test(wooId)) continue
    if (!cache.has(wooId)) {
      const result = await readWithRetry(read, `/customers/${wooId}`, started)
      if (result.error) {
        if (isWooCustomerGone(result.error)) { cache.set(wooId, null); continue }
        const status = statusOf(result.error)
        const definite = status !== undefined && status !== 429 && status < 500
        return { ok: false, reason: definite ? 'refused' : 'unavailable', recordId, attempts: result.attempts, ...(definite ? { status } : {}) }
      }
      const email = stringField(result.data, 'email')
      const billing = result.data && typeof result.data === 'object' ? (result.data as { billing?: unknown }).billing : undefined
      const billingEmail = stringField(billing, 'email')
      if (email !== undefined && email.trim() !== '') {
        proven = true
        cache.set(wooId, emailHash(email))
      } else if (billingEmail !== undefined && billingEmail.trim() !== '') {
        // No account email but a billing one. A privacy filter that blanks `email` and leaves `billing` looks exactly like this, and trusting the billing address then would protect the wrong address (the storefront erases by the
        // account email). So the billing address is used ONLY after another account of this read showed a real email (proof the API user sees emails), and then as an addition, never instead of a refusal; see below.
        pendingBilling.push({ recordId, hash: emailHash(billingEmail)!, attempts: result.attempts })
        continue
      } else {
        // Neither email (or the field is missing or not text): nobody can say whose account it is.
        return { ok: false, reason: email === undefined && billingEmail === undefined ? 'unreadable' : 'no-identity', recordId, attempts: result.attempts }
      }
    }
    const h = cache.get(wooId)
    if (h && !emails.has(h)) emails.set(h, recordId)
  }
  if (pendingBilling.length > 0) {
    if (!proven) return { ok: false, reason: 'no-identity', recordId: pendingBilling[0]!.recordId, attempts: pendingBilling[0]!.attempts }
    for (const p of pendingBilling) if (!emails.has(p.hash)) emails.set(p.hash, p.recordId)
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
