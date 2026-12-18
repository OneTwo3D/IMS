/**
 * THE STOREFRONT STEP OF AN OPERATOR'S ANONYMISE.
 *
 * Owner decision: erasure has ONE path, WooCommerce's own personal-data erasure request. When Anonymise is clicked on a contact (or the merged person) that has a
 * storefront account or storefront orders, IMS first asks the shop to run an erasure request for each such record's email (lib/connectors/woocommerce/erasure-request.ts).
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
import { STOREFRONT_ERASURE_REQUEST_ACTION, STOREFRONT_STOP_CANCELLED, STOREFRONT_STOP_COMPLETE } from './erasure-record'
import { isPlaceholderEmail } from '@/lib/connectors/woocommerce/sync/anonymisation'
import { wooErasureRequestShadow } from '@/lib/connectors/woocommerce/operator-action-seam'
import { collisionFor, protectedIdentities, savedHeldIds, wooAccountEmails, type Collision, type ProtectedIdentities, type WooReadFailure } from './spared-identity'
import { isWooErasureRequestEnabled, requestWooErasure, type WooErasureOutcome } from '@/lib/connectors/woocommerce/erasure-request'

const CONNECTOR = 'woocommerce'

/** An address worth sending to the storefront: one @, no white space inside, a dot in the domain. (An earlier address that is not even shaped like one cannot be an account email.) */
const looksLikeEmail = (v: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)

/**
 * EVERY ADDRESS A RECORD IS KNOWN BY: its current email first, then the customer email each of its orders carries (an earlier address the person had when ordering, which the
 * contact's email no longer shows). The storefront erases by email, so asking only for the current address would leave the account and orders that still carry an earlier one.
 * Distinct ignoring capitals and white space; placeholders and things that are not addresses are left out.
 */
async function addressesOf(memberId: string, current: string): Promise<string[]> {
  const rows = await db.salesOrder.findMany({ where: { customerId: { in: [memberId] }, customerEmail: { not: null } }, select: { customerEmail: true } }) as Array<{ customerEmail: string | null }>
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of [current, ...rows.map((r) => r.customerEmail ?? '')]) {
    const email = raw.trim()
    const key = email.toLowerCase()
    if (!email || seen.has(key) || isPlaceholderEmail(email) || (email !== current && !looksLikeEmail(email))) continue
    seen.add(key)
    out.push(email)
  }
  return out
}

type Audit = { memberId: string; outcome: WooErasureOutcome['status'] | 'local-only' | 'skipped-spared' | 'stopped-cancelled' | 'stopped-completed' | 'refused-shared-identity'; collidesWith?: string; requestId?: number | null; replayed?: boolean; httpStatus?: number; retained?: string[] }

async function audit(a: Audit, userId: string | null): Promise<void> {
  await logActivity({
    entityType: 'CUSTOMER',
    entityId: a.memberId,
    tag: 'sales',
    level: a.outcome === 'completed' || a.outcome === 'local-only' ? 'INFO' : 'WARNING',
    action: STOREFRONT_ERASURE_REQUEST_ACTION,
    description: 'Anonymise: storefront erasure request (see metadata for the request id and outcome)',
    metadata: { outcome: a.outcome, ...(a.collidesWith ? { collidesWith: a.collidesWith } : {}), wooRequestId: a.requestId ?? null, replayed: a.replayed ?? false, httpStatus: a.httpStatus ?? null, retainedErasers: a.retained ?? [] },
    userId,
    resolveUser: false,
  })
}

/**
 * The storefront looks an email up case-insensitively, so asking it to erase a member's email also erases the account and orders of a SPARED (excluded) record that has the same
 * address. Returns the ids of the spared records whose current email equals `email` ignoring case and white space (empty when none).
 */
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
async function wooReadRefusal(earlier: EarlierErasure, failure: WooReadFailure): Promise<string> {
  const record = await describeRecord(failure.recordId)
  const lead = `The storefront account of the record ${record}, which was spared (excluded) from this erasure or held back from it,`
  const tail = `${nothingSent(earlier)} to the storefront for it${earlierClause(earlier)}.`
  switch (failure.reason) {
    case 'unavailable':
      return `${lead} could not be read from the shop (${failure.attempts === 1 ? 'tried once' : `tried ${failure.attempts} times`}; the shop did not answer in time or answered with an error), so IMS cannot check that erasing this person leaves that record alone. ${tail} Check the WooCommerce connection (Sync > WooCommerce) and click Anonymise again; it is safe to retry.`
    case 'refused':
      return `${lead} could not be read: the shop answered with HTTP ${failure.status ?? 'an error'}, which a retry will not change, so IMS cannot check that erasing this person leaves that record alone. ${tail} Check that the WooCommerce API user can read customers and that the shop address is right (Sync > WooCommerce), then click Anonymise again.`
    case 'unreadable':
      return `${lead} came back in a form IMS cannot read (no email field), which a retry will not change, so IMS cannot check that erasing this person leaves that record alone. ${tail} Check the WooCommerce version and any plugin that changes customer answers, then click Anonymise again.`
    case 'budget':
      return `${lead} could not be checked: this person's spared and held-back records carry more storefront accounts than IMS can read in the time allowed for one check (${record} was the next to read). Retrying gives the same answer, so IMS cannot check that erasing this person leaves that record alone. ${tail} Check those storefront accounts by hand in WP admin (Users) and erase this person there (Tools > Erase Personal Data), then cancel the request.`
    case 'no-identity':
      return `IMS cannot identify the storefront account of the record ${record}, which was spared (excluded) from this erasure or held back from it: the shop returns no account email for it (blank or hidden by a privacy plugin; a billing email is not used in its place), so IMS cannot check that erasing this person leaves it alone. Retrying will not help. ${tail} Check that account by hand in WP admin (Users): give it an email, or make sure the API user sees customer emails unredacted; or erase this person by hand there (Tools > Erase Personal Data) and cancel the request.`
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

/**
 * Built once per Anonymise click and handed to the cluster erasure as `beforeMembers` (cluster-erasure.ts). It is called with the members THAT ERASURE will erase, after its PENDING
 * request exists (merge and unmerge are refused for those records meanwhile), so the shop is asked about exactly the records the local step then erases, including the records
 * an operator spared (never in the list) and those that joined mid-run (called again for them). The summary is read after the run.
 */
export function createStorefrontErasureStep(userId: string | null) {
  const summary = { mode: 'off' as 'off' | 'local-only' | 'storefront', requestIds: [] as number[], replayed: 0, retained: [] as string[] }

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
    for (const m of members) {
      if (sparedIds.includes(m.id) || held.includes(m.id)) continue
      // the current address AND the earlier ones (the email on its orders): each is what the storefront will be asked to erase
      let hit = await collisionFor(m.id, m.email, protectedNow)
      if (!hit && (m._count.shoppingLinks > 0 || hasOrders.has(m.id))) {
        for (const address of await addressesOf(m.id, (m.email ?? '').trim())) {
          hit = await collisionFor(m.id, address, protectedNow)
          if (hit) break
        }
      }
      if (hit) {
        await audit({ memberId: m.id, outcome: 'refused-shared-identity', collidesWith: hit.recordId }, userId)
        return sharedIdentityRefusal(earlierErasure(midRun, sentNow), m.id, hit, sparedIds)
      }
    }

    let asked = 0
    for (const m of members) {
      const linked = m._count.shoppingLinks > 0 || hasOrders.has(m.id)
      if (!linked) {
        await audit({ memberId: m.id, outcome: 'local-only' }, userId)
        continue
      }
      // Re-read the request just before each send: a manager may have cancelled it, or spared this record, while the earlier requests were running.
      const live = await db.customerClusterErasure.findUnique({ where: { id: requestId }, select: { status: true, memberIds: true, excludedMemberIds: true } })
      if (!live || live.status !== 'PENDING') {
        // COMPLETE means another click finished the request (nobody cancelled it): say that, and audit it as such.
        const completed = live?.status === 'COMPLETE'
        await audit({ memberId: m.id, outcome: completed ? 'stopped-completed' : 'stopped-cancelled' }, userId)
        // Keep this click's own storefront results (request ids, retained items) for the operator's note, even though the run stops here.
        if (asked > 0) summary.mode = 'storefront'
        return completed ? STOREFRONT_STOP_COMPLETE : STOREFRONT_STOP_CANCELLED
      }
      if (live.excludedMemberIds.includes(m.id) || !live.memberIds.includes(m.id)) {
        await audit({ memberId: m.id, outcome: 'skipped-spared' }, userId)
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
      const addresses = await addressesOf(m.id, email)
      let hit = null as Collision | null
      for (const address of addresses) {
        hit = await collisionFor(m.id, address, latestSet)
        if (hit) break
      }
      if (hit) {
        await audit({ memberId: m.id, outcome: 'refused-shared-identity', collidesWith: hit.recordId }, userId)
        return sharedIdentityRefusal(earlierErasure(midRun, sentNow), m.id, hit, latestSpared)
      }
      asked += 1
      // The producer-side hold first (a shadow is recorded and nothing is sent), then the egress barrier inside requestWooErasure. One request per address; the first that does not complete stops the step.
      const shadow = await wooErasureRequestShadow(m.id)
      for (const address of addresses) {
        const outcome: WooErasureOutcome = shadow ? { status: 'held', notice: shadow.notice } : await requestWooErasure(address)
        if (outcome.status === 'completed') {
          if (!summary.requestIds.includes(outcome.requestId)) summary.requestIds.push(outcome.requestId)
          if (!outcome.replayed) sentNow += 1
          if (outcome.replayed) summary.replayed += 1
          for (const name of outcome.retained) if (!summary.retained.includes(name)) summary.retained.push(name)
          await audit({ memberId: m.id, outcome: 'completed', requestId: outcome.requestId, replayed: outcome.replayed, retained: outcome.retained }, userId)
          continue
        }
        await audit({ memberId: m.id, outcome: outcome.status, requestId: 'requestId' in outcome ? outcome.requestId : null, httpStatus: outcome.status === 'failed' ? outcome.httpStatus : undefined }, userId)
        const earlier = sentNow
        const mayHavePartlyErased = outcome.status === 'incomplete' || outcome.status === 'failed'
        const kept = summary.retained.length > 0 ? ` The storefront also kept data for an earlier record (${summary.retained.join('; ')}).` : ''
        const tail = midRun
          ? ` Earlier records of this person were already erased in IMS (and, where they had a storefront account or orders, at the storefront)${earlier > 0 ? `, and this click made the storefront erase ${earlier} more record${earlier === 1 ? '' : 's'} that IMS has not erased yet (IMS mirrors ${earlier === 1 ? 'it' : 'them'} on its next storefront sync)` : ''}; this request stays open and clicking Anonymise again resumes it.${kept}`
          : earlier > 0
          ? ` The storefront already erased ${earlier} earlier record${earlier === 1 ? '' : 's'} of this person; IMS will mirror those orders on its next storefront sync. IMS has not erased anything else yet, and clicking Anonymise again continues safely.`
          : mayHavePartlyErased
            ? ' The storefront may already have erased part of this person\'s data; IMS has not erased anything yet, and clicking Anonymise again continues safely.'
            : ' Nothing was erased in IMS or at the storefront by this click.'
        return failureText(outcome) + tail + (midRun ? '' : kept)
      }
    }
    if (asked > 0) summary.mode = 'storefront'
    return null
  }

  return { run, summary }
}
