/**
 * THE STOREFRONT STEP OF AN OPERATOR'S ANONYMISE.
 *
 * Owner decision: erasure has ONE path, WooCommerce's own personal-data erasure request. When Anonymise is clicked on a contact (or the merged person) that has a
 * storefront account or storefront orders, IMS first asks the shop to run an erasure request for each address that is provably the record's own: its current email, the shop account
 * email of its own storefront customer, and order emails that are the same mailbox as those (see planAddresses); other order emails are reported, not sent (lib/connectors/woocommerce/erasure-request.ts).
 * The operator's click is the confirmation of identity: the request is confirmed without any email to the customer. The shop's erasers and the plugin's cross-system
 * erasure then reach the warehouse, helpdesk and carrier portal; IMS's existing storefront-anonymisation detection mirrors the anonymised orders. IMS makes NO separate
 * call to those systems.
 *
 * ORDER AND SAFETY. The storefront is asked FIRST and IMS erases locally only when EVERY request completed. If any call fails, is held or times out, nothing is erased in IMS
 * and the operator gets a clear status; clicking again is safe because the endpoint is idempotent (an open request is reused, a completed one replayed) and IMS has not
 * erased anything yet. Each call is recorded on an audit row (activity log, retained): the storefront request id and the outcome, never an email. A contact with no storefront
 * account and no storefront order is erased locally only, and that is recorded too.
 */
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { STOREFRONT_ERASURE_REQUEST_ACTION, STOREFRONT_STOP_CANCELLED, STOREFRONT_STOP_COMPLETE, type StorefrontVerdict } from './erasure-record'
import { looseIdentityEmail } from '@/lib/domain/crm/identity-key'
import { isPlaceholderEmail } from '@/lib/connectors/woocommerce/sync/anonymisation'
import { wooErasureRequestShadow } from '@/lib/connectors/woocommerce/operator-action-seam'
import { collisionFor, emailKey, protectedIdentities, savedHeldIds, wooAccountEmails, type Collision, type ProtectedIdentities, type WooReadFailure } from './spared-identity'
import { isWooErasureRequestEnabled, requestWooErasure, type WooErasureOutcome } from '@/lib/connectors/woocommerce/erasure-request'

const CONNECTOR = 'woocommerce'

/** An address worth sending to the storefront: one @, no white space inside, a dot in the domain. (An earlier address that is not even shaped like one cannot be an account email.) */
const looksLikeEmail = (v: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)

/**
 * THE ADDRESSES THE STOREFRONT IS ASKED TO ERASE FOR ONE RECORD. The storefront erases by email, so each address sent must be one of THIS record's own, never somebody else's.
 * An order's customer email is NOT proof of that (the storefront import takes the BILLING email; an order attaches by storefront customer id; an operator can edit it), and so is not an
 * order's storefront customer id. So only these are sent:
 *   - the contact's current email;
 *   - the account email the shop holds (read only) for the record's OWN storefront customer: the id of its own account link, and only when no live record outside this erasure has that
 *     id on its own link, its customer row or an order (otherwise the step is refused: the id is not provably this record's);
 *   - an order email that FOLDS (capitals, +tag, gmail dots) to one of those.
 * Every other order email is not sent and not looked up: it is counted so the operator is told to check it by hand. Every address that would be sent is also refused when a live
 * customer outside this erasure has it as an email or an order email (nothing is sent then). A guest order (linked to no customer) with the address is the person's own and is not a hit.
 */
type AddressPlan =
  | { ok: true; addresses: string[]; skipped: number; skippedAccounts: number }
  | { ok: false; shared: Collision }
  | { ok: false; otherCustomer: string }
  | { ok: false; read: WooReadFailure }

const WOO_ID = /^[1-9][0-9]{0,18}$/

async function planAddresses(memberId: string, currentRaw: string, set: ProtectedIdentities, erasureSet: string[]): Promise<AddressPlan> {
  const current = currentRaw.trim()
  const [orders, links] = await Promise.all([
    db.salesOrder.findMany({ where: { customerId: { in: [memberId] } }, select: { customerEmail: true, externalCustomerId: true } }) as Promise<Array<{ customerEmail: string | null; externalCustomerId: number | string | null }>>,
    db.shoppingCustomerLink.findMany({ where: { customerId: { in: [memberId] }, connector: CONNECTOR }, select: { externalCustomerId: true } }) as Promise<Array<{ externalCustomerId: number | string }>>,
  ])
  // the record's own storefront customer: its own account link only, never an id an order carries
  const ownIds = new Map<string, string>()
  for (const l of links) if (WOO_ID.test(String(l.externalCustomerId))) ownIds.set(String(l.externalCustomerId), memberId)
  for (const id of ownIds.keys()) {
    const owner = await liveOwnerOfWooId(id, erasureSet)
    if (owner) return { ok: false, otherCustomer: owner }
  }
  // Storefront customers that the record's orders or its own customer row carry but that are NOT its own account link: not sent (an order is not proof whose account it is) and counted,
  // so the operator is told and the record is never shown as fully erased at the storefront.
  const customerRow = await db.customer.findUnique({ where: { id: memberId }, select: { externalCustomerId: true } }) as { externalCustomerId: number | string | null } | null
  const unaddressed = new Set<string>()
  for (const id of [...orders.map((o) => o.externalCustomerId), customerRow?.externalCustomerId ?? null]) if (id != null && WOO_ID.test(String(id)) && !ownIds.has(String(id))) unaddressed.add(String(id))
  const identities: string[] = []
  const identityKeys = new Set<string>()
  const addIdentity = (raw: string) => {
    const key = emailKey(raw)
    if (key && !identityKeys.has(key) && !isPlaceholderEmail(raw)) { identityKeys.add(key); identities.push(raw.trim()) }
  }
  addIdentity(current)
  if (ownIds.size > 0) {
    const raw = new Map<string, string>()
    const read = await wooAccountEmails(ownIds, new Map(), undefined, raw)
    if (!read.ok) return { ok: false, read }
    for (const email of raw.values()) addIdentity(email)
  }
  const folds = new Set(identities.map((a) => looseIdentityEmail(a)).filter((f): f is string => f !== null))
  const approved = [...identities]
  const seen = new Set(identityKeys)
  let skipped = 0
  for (const rawAddress of orders.map((o) => o.customerEmail ?? '')) {
    const address = rawAddress.trim()
    const key = emailKey(address)
    if (!key || seen.has(key) || isPlaceholderEmail(address)) continue
    seen.add(key)
    // text that is not shaped like an address cannot be sent: counted, so it cannot leave a record shown as fully erased
    if (!looksLikeEmail(address)) { skipped += 1; continue }
    const fold = looseIdentityEmail(address)
    if (fold !== null && folds.has(fold)) approved.push(address)
    else skipped += 1
  }
  for (const address of approved) {
    const other = await liveCarrierOutside(address, erasureSet)
    if (other.found) return { ok: false, otherCustomer: other.id }
  }
  for (const address of approved) {
    const hit = await collisionFor(memberId, address, set)
    if (hit) return { ok: false, shared: hit }
  }
  return { ok: true, addresses: approved, skipped, skippedAccounts: unaddressed.size }
}

/**
 * A live customer OUTSIDE the erasure set that carries `address` as its email or as the email of one of its orders. Matched like the rest of IMS matches emails in SQL, lower(btrim(...)),
 * so a padded or differently capitalised stored address is still found (a Prisma `insensitive` filter is ILIKE, does not trim and treats % and _ as wildcards). A guest order (no customer) is not a hit.
 * Exported for the database test.
 */
export async function liveCarrierOutside(address: string, erasureSet: string[]): Promise<{ found: false } | { found: true; id: string }> {
  const byEmail = await db.$queryRaw<Array<{ id: string }>>`SELECT c.id FROM customers c WHERE c."gdprAnonymisedAt" IS NULL AND NOT (c.id = ANY(${erasureSet}::text[])) AND lower(btrim(c.email)) = lower(btrim(${address})) LIMIT 1`
  if (byEmail[0]) return { found: true, id: byEmail[0].id }
  const byOrder = await db.$queryRaw<Array<{ id: string }>>`SELECT c.id FROM sales_orders o JOIN customers c ON c.id = o."customerId" WHERE c."gdprAnonymisedAt" IS NULL AND NOT (c.id = ANY(${erasureSet}::text[])) AND lower(btrim(o."customerEmail")) = lower(btrim(${address})) LIMIT 1`
  return byOrder[0] ? { found: true, id: byOrder[0].id } : { found: false }
}

/** The id of a live record OUTSIDE the erasure set that carries storefront customer id `wooId` (on its own link, its customer row, or an order); null when none. */
async function liveOwnerOfWooId(wooId: string, erasureSet: string[]): Promise<string | null> {
  const n = Number(wooId)
  const [links, rows, orders] = await Promise.all([
    db.shoppingCustomerLink.findMany({ where: { externalCustomerId: wooId, connector: CONNECTOR, customerId: { notIn: erasureSet } }, select: { customerId: true } }) as Promise<Array<{ customerId: string }>>,
    (Number.isSafeInteger(n) ? db.customer.findMany({ where: { externalCustomerId: n, id: { notIn: erasureSet } }, select: { id: true } }) : Promise.resolve([])) as Promise<Array<{ id: string }>>,
    (Number.isSafeInteger(n) ? db.salesOrder.findMany({ where: { externalCustomerId: n, customerId: { not: null, notIn: erasureSet } }, select: { customerId: true } }) : Promise.resolve([])) as Promise<Array<{ customerId: string | null }>>,
  ])
  const ids = [...new Set([...links.map((l) => l.customerId), ...rows.map((r) => r.id), ...orders.map((o) => o.customerId).filter((id): id is string => id !== null)])]
  if (ids.length === 0) return null
  const live = await db.customer.findMany({ where: { id: { in: ids }, gdprAnonymisedAt: null }, select: { id: true }, take: 1 }) as Array<{ id: string }>
  return live[0]?.id ?? null
}

type Audit = { memberId: string; outcome: WooErasureOutcome['status'] | 'local-only' | 'skipped-spared' | 'stopped-cancelled' | 'stopped-completed' | 'refused-shared-identity' | 'refused-other-customer' | 'skipped-unproven-address'; collidesWith?: string; erasureRequestId?: string; skippedAddresses?: number; skippedAccounts?: number; requestId?: number | null; replayed?: boolean; httpStatus?: number; retained?: string[] }

/** "First Last, Company" (customer id X): the record named for the operator by id and name, never by email. */
async function describeRecord(id: string): Promise<string> {
  const row = await db.customer.findUnique({ where: { id }, select: { firstName: true, lastName: true, company: true } }).catch(() => null) as { firstName?: string | null; lastName?: string | null; company?: string | null } | null
  const name = [[row?.firstName, row?.lastName].filter(Boolean).join(' '), row?.company].filter(Boolean).join(', ')
  return name ? `"${name}" (customer id ${id})` : `customer id ${id}`
}

/**
 * The refusal of a send that would also erase a spared or held record. It NAMES both records (by id and name, never by email) and says how to go on: excluding the record being erased
 * (the one that collides) from the request lets the resume continue; if both are really the same person, the other record has to be dealt with by hand or the request cancelled.
 */
async function sharedIdentityRefusal(earlier: EarlierErasure, memberId: string, hit: Collision, sparedIds: string[]): Promise<string> {
  const [member, other] = await Promise.all([describeRecord(memberId), describeRecord(hit.recordId)])
  const kind = sparedIds.includes(hit.recordId) ? 'was spared (excluded) from this erasure' : 'was held back from this erasure'
  return `The record ${member} of this person shares an email address (ignoring capitals) or a storefront customer with the record ${other}, which ${kind}. The storefront finds people by email and by customer id, so asking it to erase the first record would also erase the other record's storefront account and orders, and IMS would then mirror that erasure. ${nothingSent(earlier)} to the storefront for it${earlierClause(earlier)}. Changing an address in IMS does not help, because the storefront keeps its own copy. To go on: exclude ${member} from this erasure request (Exclude, in the erasure dialog; the request can then be resumed with Anonymise), then erase it by hand in WP admin (Tools > Erase Personal Data) if it is part of this person; or cancel the erasure request. The customer the request was made for cannot be excluded: cancel instead.`
}

/** What was already erased when the step refuses: nothing, records erased in IMS only, records erased ONLY at the storefront (IMS has not erased them yet and mirrors them on its next sync), or BOTH. */
type EarlierErasure = { ims: boolean; storefront: number }
const earlierErasure = (midRun: boolean, storefront: number): EarlierErasure => ({ ims: midRun, storefront })
const nothingSent = (e: EarlierErasure): string => (e.ims || e.storefront > 0 ? 'Nothing more was sent' : 'Nothing was sent')
function earlierParts(e: EarlierErasure): string[] {
  const parts: string[] = []
  if (e.ims) parts.push('records of this person already erased stay erased (in IMS)')
  if (e.storefront > 0) parts.push(`the storefront already erased ${e.storefront} earlier record${e.storefront === 1 ? '' : 's'} of this person during this click (IMS mirrors ${e.storefront === 1 ? 'it' : 'them'} on its next storefront sync)`)
  return parts
}
function earlierClause(e: EarlierErasure): string {
  const parts = earlierParts(e)
  if (parts.length === 0) return ' and nothing was erased'
  return `; ${parts.join(', and ')}${e.ims ? '' : ' and IMS has not erased anything yet'}`
}

/** The refusal when the shop's own account of a spared or held-back record could not be used. The wording follows the CAUSE: a retry only helps for an outage, so the others say what has to be fixed instead. */
async function wooReadRefusal(earlier: EarlierErasure, failure: WooReadFailure, own = false): Promise<string> {
  const record = await describeRecord(failure.recordId)
  const lead = own ? `The record ${record} of this person has its own storefront account, and that account` : `The storefront account of the record ${record}, which was spared (excluded) from this erasure or held back from it,`
  const cannot = own ? 'IMS cannot tell which addresses of this record it may ask the storefront to erase' : 'IMS cannot check that erasing this person leaves that record alone'
  const tail = `${nothingSent(earlier)} to the storefront for it${earlierClause(earlier)}.`
  switch (failure.reason) {
    case 'unavailable':
      return `${lead} could not be read from the shop (${failure.attempts === 1 ? 'tried once' : `tried ${failure.attempts} times`}; the shop did not answer in time or answered with an error), so ${cannot}. ${tail} Check the WooCommerce connection (Sync > WooCommerce) and click Anonymise again; it is safe to retry.`
    case 'refused':
      return `${lead} could not be read: the shop answered with HTTP ${failure.status ?? 'an error'}, which a retry will not change, so ${cannot}. ${tail} Check that the WooCommerce API user can read customers and that the shop address is right (Sync > WooCommerce), then click Anonymise again.`
    case 'unreadable':
      return `${lead} came back in a form IMS cannot read (no email field), which a retry will not change, so ${cannot}. ${tail} Check the WooCommerce version and any plugin that changes customer answers, then click Anonymise again.`
    case 'budget':
      return `${lead} could not be checked: ${own ? 'this record carries' : 'this person\'s spared and held-back records carry'} more storefront accounts than IMS can read in the time allowed for one check (${record} was the next to read). Retrying gives the same answer, so ${cannot}. ${tail} Check those storefront accounts by hand in WP admin (Users) and erase this person there (Tools > Erase Personal Data), then cancel the request.`
    case 'no-identity':
      return `IMS cannot identify the storefront account of the record ${record}${own ? '' : ', which was spared (excluded) from this erasure or held back from it'}: the shop returns no account email for it (blank or hidden by a privacy plugin; a billing email is not used in its place), so ${cannot}. Retrying will not help. ${tail} Check that account by hand in WP admin (Users): give it an email, or make sure the API user sees customer emails unredacted; or erase this person by hand there (Tools > Erase Personal Data) and cancel the request.`
  }
}

function failureText(outcome: Exclude<WooErasureOutcome, { status: 'completed' }>): string {
  switch (outcome.status) {
    case 'held': return `The storefront erasure request was not sent: ${outcome.notice}`
    case 'incomplete': return 'The storefront has not finished erasing this person yet. Click Anonymise again in a minute (it continues where it stopped).'
    case 'not_configured': return outcome.error
    case 'failed': return outcome.error
  }
}

/** The operator text for a refused address plan (null when the plan is fine). Shared-identity plans are worded by the caller (it audits them and names the spared records). */
async function refuseOf(plan: AddressPlan, memberId: string, midRun: boolean, sentNow: number, auditIt: (a: Audit) => Promise<void>): Promise<string | null> {
  if (plan.ok || 'shared' in plan) return null
  const earlier = earlierErasure(midRun, sentNow)
  if ('read' in plan) return wooReadRefusal(earlier, plan.read, true)
  await auditIt({ memberId, outcome: 'refused-other-customer', collidesWith: plan.otherCustomer })
  const [member, other] = await Promise.all([describeRecord(memberId), describeRecord(plan.otherCustomer)])
  return `An address or storefront customer id of the record ${member} of this person is also the email, order email or storefront customer id of ${other}, a live record that is NOT part of this erasure. The storefront finds people by email, so asking it to erase that address could erase ${other}'s storefront account and orders. ${nothingSent(earlier)} to the storefront for it${earlierClause(earlier)}. To go on: if both records are the same person, cancel this erasure request (a manager can), merge the records, then Anonymise again; if they are not the same person, cancel it and erase this person by hand in WP admin (Tools > Erase Personal Data).`
}

/**
 * Built once per Anonymise click and handed to the cluster erasure as `beforeMembers` (cluster-erasure.ts). It is called with the members THAT ERASURE will erase, after its PENDING
 * request exists (merge and unmerge are refused for those records meanwhile), so the shop is asked about exactly the records the local step then erases, including the records
 * an operator spared (never in the list) and those that joined mid-run (called again for them). The summary is read after the run.
 */
export function createStorefrontErasureStep(userId: string | null) {
  const summary = { mode: 'off' as 'off' | 'local-only' | 'storefront', requestIds: [] as number[], replayed: 0, retained: [] as string[], skippedAddresses: 0, skippedAccounts: 0, verdicts: new Map<string, StorefrontVerdict>() }

  /** Reads the CURRENT account email of every storefront customer id of the spared and held records (links and orders) from the shop. No cache across calls: every send re-reads. */
  async function withAccountEmails(set: ProtectedIdentities): Promise<ProtectedIdentities | WooReadFailure> {
    if (set.wooIds.size === 0) return set
    const read = await wooAccountEmails(set.wooIds, new Map())
    if (!read.ok) return read
    for (const [h, id] of read.emails) if (!set.emails.has(h)) set.emails.set(h, id)
    return set
  }
  const isFailure = (x: ProtectedIdentities | WooReadFailure): x is WooReadFailure => 'ok' in x

  async function run(memberIds: string[], requestId: string, erasedSoFar: number, heldNow: string[] = []): Promise<string | null> {
    const auditReq = (a: Audit) => audit({ ...a, erasureRequestId: requestId }, userId)
    if (!(await isWooErasureRequestEnabled())) return null
    // Only ever upgrade the mode across calls: a later local-only call must not hide the storefront note or the retained warning.
    if (summary.mode === 'off') summary.mode = 'local-only'
    // Records of this request erased by EARLIER clicks count too: this click's own counter starts at 0 on a resume, and the ids passed in may be only the records found mid-run, so count over the whole request.
    const request = await db.customerClusterErasure.findUnique({ where: { id: requestId }, select: { memberIds: true, excludedMemberIds: true, memberIdentityKeys: true } })
    const erasedBefore = await db.customer.count({ where: { id: { in: [...new Set([...memberIds, ...(request?.memberIds ?? [])])] }, gdprAnonymisedAt: { not: null } } })
    const midRun = erasedSoFar > 0 || erasedBefore > 0
    // Requests THIS call made the storefront run now (a replayed one was completed earlier and is not counted). IMS erases the members of an earlier call before the next call, so only this call's count can still be "not erased in IMS yet".
    let sentNow = 0
    const members = await db.customer.findMany({
      where: { id: { in: memberIds }, gdprAnonymisedAt: null },
      select: { id: true, email: true, _count: { select: { shoppingLinks: { where: { connector: CONNECTOR } } } } },
    })
    const withOrders = await db.shoppingOrderLink.findMany({ where: { connector: CONNECTOR, order: { customerId: { in: members.map((m) => m.id) } } }, select: { order: { select: { customerId: true } } }, distinct: ['orderId'] })
    const hasOrders = new Set(withOrders.map((o) => o.order.customerId))

    // Decide everything that can be refused BEFORE the first request leaves, so a refusal never follows a storefront erasure.
    for (const m of members) {
      const linked = m._count.shoppingLinks > 0 || hasOrders.has(m.id)
      const email = (m.email ?? '').trim()
      if (linked && (!email || isPlaceholderEmail(email))) {
        return `A record of this person has a storefront account or orders but no usable email address in IMS, so the storefront cannot be asked to erase it.${midRun ? ' Records of this person were already erased by an earlier click; this request stays open and clicking Anonymise again resumes it once this is fixed.' : ' Nothing was erased.'} That person has to be erased by hand in WP admin (Tools > Erase Personal Data), or the record fixed first.`
      }
    }

    // Everything the storefront holds for the spared and held-back records: refuse before the first request leaves when a member shares an address or a storefront customer with it.
    const sparedIds = request?.excludedMemberIds ?? []
    // the records held back by this click and by earlier ones (saved on the request)
    const held = [...new Set([...heldNow, ...savedHeldIds(request?.memberIdentityKeys)])]
    const protectedBase = await protectedIdentities(sparedIds, held, request?.memberIdentityKeys)
    // READ-ONLY look at the shop: the CURRENT account email of every storefront customer id of those records, from links and from orders (IMS never learns when a person changes it). Only when something is to be sent.
    const toSend = members.some((m) => !sparedIds.includes(m.id) && !held.includes(m.id) && (m._count.shoppingLinks > 0 || hasOrders.has(m.id)))
    const protectedNow = toSend ? await withAccountEmails(protectedBase) : protectedBase
    if (isFailure(protectedNow)) return wooReadRefusal(earlierErasure(midRun, sentNow), protectedNow)
    const erasureSet = [...new Set([...memberIds, ...(request?.memberIds ?? [])])]
    for (const m of members) {
      if (sparedIds.includes(m.id) || held.includes(m.id)) continue
      let hit = await collisionFor(m.id, m.email, protectedNow)
      let refusal: Awaited<ReturnType<typeof refuseOf>> = null
      if (!hit && (m._count.shoppingLinks > 0 || hasOrders.has(m.id))) {
        // every address that would be sent for this record (its own identities and the order addresses that are provably its own), checked before the first request leaves
        const plan = await planAddresses(m.id, m.email ?? '', protectedNow, erasureSet)
        refusal = await refuseOf(plan, m.id, midRun, sentNow, auditReq)
        if (!plan.ok && 'shared' in plan) hit = plan.shared
      }
      if (refusal) return refusal
      if (hit) {
        await auditReq({ memberId: m.id, outcome: 'refused-shared-identity', collidesWith: hit.recordId })
        return sharedIdentityRefusal(earlierErasure(midRun, sentNow), m.id, hit, sparedIds)
      }
    }

    let asked = 0
    for (const m of members) {
      const linked = m._count.shoppingLinks > 0 || hasOrders.has(m.id)
      if (!linked) {
        await auditReq({ memberId: m.id, outcome: 'local-only' })
        continue
      }
      // Re-read the request just before each send: a manager may have cancelled it, or spared this record, while the earlier requests were running.
      const live = await db.customerClusterErasure.findUnique({ where: { id: requestId }, select: { status: true, memberIds: true, excludedMemberIds: true } })
      if (!live || live.status !== 'PENDING') {
        // COMPLETE means another click finished the request (nobody cancelled it): say that, and audit it as such.
        const completed = live?.status === 'COMPLETE'
        await auditReq({ memberId: m.id, outcome: completed ? 'stopped-completed' : 'stopped-cancelled' })
        // Keep this click's own storefront results (request ids, retained items) for the operator's note, even though the run stops here.
        if (asked > 0) summary.mode = 'storefront'
        return completed ? STOREFRONT_STOP_COMPLETE : STOREFRONT_STOP_CANCELLED
      }
      if (live.excludedMemberIds.includes(m.id) || !live.memberIds.includes(m.id)) {
        await auditReq({ memberId: m.id, outcome: 'skipped-spared' })
        continue
      }
      // Re-read the member's email and the protected set immediately before the send, and send exactly the value that was checked.
      const fresh = await db.customer.findUnique({ where: { id: m.id }, select: { email: true, gdprAnonymisedAt: true } })
      if (!fresh || fresh.gdprAnonymisedAt) continue
      const email = (fresh.email ?? '').trim()
      if (!email || isPlaceholderEmail(email)) {
        const parts = earlierParts(earlierErasure(midRun, sentNow))
        const earlierSentence = parts.length > 0 ? ` ${parts.join(', and ').replace(/^./, (c) => c.toUpperCase())}.` : ''
        return `A record of this person lost its email address while the storefront step was running, so the storefront cannot be asked to erase it.${earlierSentence} This request stays open; fix the record or cancel the request.`
      }
      const latest = await db.customerClusterErasure.findUnique({ where: { id: requestId }, select: { excludedMemberIds: true, memberIdentityKeys: true } })
      const latestSpared = latest?.excludedMemberIds ?? live.excludedMemberIds
      const latestKeys = latest?.memberIdentityKeys ?? request?.memberIdentityKeys
      const latestSet = await withAccountEmails(await protectedIdentities(latestSpared, [...new Set([...held, ...savedHeldIds(latestKeys)])], latestKeys))
      if (isFailure(latestSet)) return wooReadRefusal(earlierErasure(midRun, sentNow), latestSet)
      // The addresses to send for this record, decided now (fresh reads), each checked against the protected set and, for an order address, against every live customer outside the erasure.
      const plan = await planAddresses(m.id, email, latestSet, erasureSet)
      const planRefusal = await refuseOf(plan, m.id, midRun, sentNow, auditReq)
      if (planRefusal) return planRefusal
      if (!plan.ok) {
        if (!('shared' in plan)) return 'The storefront step could not decide which addresses to send. Nothing more was sent.'
        await auditReq({ memberId: m.id, outcome: 'refused-shared-identity', collidesWith: plan.shared.recordId })
        return sharedIdentityRefusal(earlierErasure(midRun, sentNow), m.id, plan.shared, latestSpared)
      }
      if (plan.skipped > 0 || plan.skippedAccounts > 0) {
        summary.skippedAddresses += plan.skipped
        summary.skippedAccounts += plan.skippedAccounts
        await auditReq({ memberId: m.id, outcome: 'skipped-unproven-address', skippedAddresses: plan.skipped, skippedAccounts: plan.skippedAccounts })
      }
      asked += 1
      // The producer-side hold first (a shadow is recorded and nothing is sent), then the egress barrier inside requestWooErasure. One request per address; the first that does not complete stops the step.
      const shadow = await wooErasureRequestShadow(m.id)
      let memberSent = 0 // requests THIS click made the storefront run for this record (a replayed one was done earlier)
      let memberDone = 0 // addresses of this record whose request completed (replayed ones included)
      let kept = false
      for (const address of plan.addresses) {
        const outcome: WooErasureOutcome = shadow ? { status: 'held', notice: shadow.notice } : await requestWooErasure(address)
        if (outcome.status === 'completed') {
          if (!summary.requestIds.includes(outcome.requestId)) summary.requestIds.push(outcome.requestId)
          memberDone += 1
          if (!outcome.replayed) memberSent += 1
          if (outcome.replayed) summary.replayed += 1
          if (outcome.retained.length > 0) kept = true
          for (const name of outcome.retained) if (!summary.retained.includes(name)) summary.retained.push(name)
          await auditReq({ memberId: m.id, outcome: 'completed', requestId: outcome.requestId, replayed: outcome.replayed, retained: outcome.retained })
          continue
        }
        await auditReq({ memberId: m.id, outcome: outcome.status, requestId: 'requestId' in outcome ? outcome.requestId : null, httpStatus: outcome.status === 'failed' ? outcome.httpStatus : undefined })
        const earlier = sentNow
        // This record may be partly erased at the storefront: a request of its own may have run part-way, or an earlier address of it was already erased in this click.
        const partlyErased = outcome.status === 'incomplete' || outcome.status === 'failed' || memberDone > 0
        const partlyNote = memberDone > 0 ? ` This record may already be partly erased at the storefront (${memberDone} of its ${plan.addresses.length} addresses were erased); IMS has not erased it yet.` : ''
        const keptNote = summary.retained.length > 0 ? ` The storefront also kept data for an earlier record (${summary.retained.join('; ')}).` : ''
        const tail = midRun
          ? ` Earlier records of this person were already erased in IMS (and, where they had a storefront account or orders, at the storefront)${earlier > 0 ? `, and this click made the storefront erase ${earlier} more record${earlier === 1 ? '' : 's'} that IMS has not erased yet (IMS mirrors ${earlier === 1 ? 'it' : 'them'} on its next storefront sync)` : ''}; this request stays open and clicking Anonymise again resumes it.${partlyNote}${keptNote}`
          : earlier > 0
          ? ` The storefront already erased ${earlier} earlier record${earlier === 1 ? '' : 's'} of this person; IMS will mirror those orders on its next storefront sync. IMS has not erased anything else yet, and clicking Anonymise again continues safely.${partlyNote}`
          : partlyErased
            ? ' The storefront may already have erased part of this person\'s data; IMS has not erased anything yet, and clicking Anonymise again continues safely.'
            : ' Nothing was erased in IMS or at the storefront by this click.'
        return failureText(outcome) + tail + (midRun ? '' : keptNote)
      }
      // every address of this record completed in THIS request: the proof the erasure record is built from
      if (memberSent > 0) sentNow += 1
      // an order email or a storefront account that was not addressed leaves part of the person's data at the storefront: not a plain "erased"
      const addressesSkipped = plan.skipped > 0 || plan.skippedAccounts > 0
      // both conditions can hold: neither may hide the other, so the combination has its own verdict
      summary.verdicts.set(m.id, addressesSkipped && kept ? 'addresses-skipped-items-kept' : addressesSkipped ? 'addresses-skipped' : kept ? 'propagated-items-kept' : 'propagated')
    }
    if (asked > 0) summary.mode = 'storefront'
    return null
  }

  /** What the step proved for one record in this click: every address sent completed in this request (with or without items kept). Absent: not proven (local-only, not run, or a refusal). */
  const verdictFor = (memberId: string): StorefrontVerdict | undefined => summary.verdicts.get(memberId)

  return { run, summary, verdictFor }
}

// Last in the file on purpose: the activity-census test scans the lines after each logActivity call.
async function audit(a: Audit, userId: string | null): Promise<void> {
  await logActivity({
    entityType: 'CUSTOMER',
    entityId: a.memberId,
    tag: 'sales',
    level: a.outcome === 'completed' || a.outcome === 'local-only' ? 'INFO' : 'WARNING',
    action: STOREFRONT_ERASURE_REQUEST_ACTION,
    description: 'Anonymise: storefront erasure request (see metadata for the request id and outcome)',
    metadata: { outcome: a.outcome, ...(a.erasureRequestId ? { erasureRequestId: a.erasureRequestId } : {}), ...(a.skippedAddresses ? { skippedAddresses: a.skippedAddresses } : {}), ...(a.skippedAccounts ? { skippedAccounts: a.skippedAccounts } : {}), ...(a.collidesWith ? { collidesWith: a.collidesWith } : {}), wooRequestId: a.requestId ?? null, replayed: a.replayed ?? false, httpStatus: a.httpStatus ?? null, retainedErasers: a.retained ?? [] },
    userId,
    resolveUser: false,
  })
}
