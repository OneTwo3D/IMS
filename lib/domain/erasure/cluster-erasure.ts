/**
 * ERASING A MERGED PERSON (CRM foundation, owner decision 2026-11-18): an erasure of one customer erases EVERY live record in its cluster
 * (lib/domain/crm/cluster-resolver.ts), because the records are one person and leaving a duplicate behind would leave that person's data in place.
 *
 * It is a loop over the existing per-customer erasure (eraseCustomerPersonalData), not a second implementation: each member is erased by the same core, under
 * the same locks, with its own name-free erasure record, so every census and test of that core applies to every member.
 *
 * THE SNAPSHOT. The cluster is resolved ONCE, inside a transaction that holds the CRM identity lock (lib/db/advisory-locks.ts), the lock every merge and unmerge
 * takes, so the member list is read against a state no merge or unmerge is changing. It is then SAVED on a customer_cluster_erasures row (ids only) before the
 * first member is touched. While that request is PENDING, merge and unmerge refuse its members (merge-service.ts), so the saved list can not go stale in a way
 * that erases someone an operator has since separated.
 *
 * NOT ONE TRANSACTION, BUT RESUMABLE. The members are erased one after another, each atomically. If one fails the others stay erased and the result says so.
 * Running the erasure again, from ANY member of the saved list (erased or not), RESUMES FROM THE SAVED LIST: it does not re-resolve (erasing a member blanks the
 * email the resolver joins on and an anonymised customer leaves every cluster, so a member reachable only through an erased one would be lost). Members already
 * erased are skipped; the request is marked COMPLETE when every member is. The order is: members that hold the cluster together LAST (erasureOrder), the
 * customer the request was made for at the very end. A cluster too large to resolve completely (MAX_CLUSTER_MEMBERS) is REFUSED rather than partly erased.
 *
 * CANCEL AND EXCLUDE DURING A RUN. Before EACH member the request is re-read under the exclusive CRM lock (the lock cancel and exclude take), in the SAME transaction as that
 * member's erasure (the core runs on it): a request no longer PENDING stops the run with a "cancelled" result, and a member that was excluded or removed is skipped. An
 * exclude or cancel therefore either commits before the check or waits for the member in flight, so an operator who is told a member was spared never has it erased.
 *
 * The merge audit rows (customer_merge_events) and the request rows hold ids only and are kept: they are not personal data and the audit trail must survive the
 * erasure. This makes NO external call.
 */
import { createHash } from 'node:crypto'
import { db } from '@/lib/db'
import type { Prisma } from '@/app/generated/prisma/client'
import { logActivity, logActivityInTransaction } from '@/lib/activity-log'
import { clusterForErasure, MAX_CLUSTER_MEMBERS, liveCustomersByIdentityDigest } from '@/lib/domain/crm/cluster-resolver'
import { looseIdentityEmail } from '@/lib/domain/crm/identity-key'
import { lockCrmIdentity } from '@/lib/domain/crm/identity-lock'
import { CART_ERASURE_REFUSED_CODE, cartErasureRefusalInTx } from './cart-erasure'
import { eraseCustomerPersonalData } from './erase-personal-data'
import { emailHash, HELD_EMAIL_PREFIX, savedHeldIds } from './spared-identity'
import { CustomerKeysChanged, lockStorefrontCustomerKeys, readStorefrontCustomerIds } from './customer-key-lock'
import { EMPTY_WAREHOUSE_SUMMARY, ERASURE_FAILURE_ACTION, ERASURE_FAILURE_DESCRIPTION, STOREFRONT_STOP_COMPLETE, type ErasureTrigger, type ErasureWarehouseSummary, type StorefrontVerdict } from './erasure-record'

export type EraseClusterResult =
  | { success: true; requestId: string; erasedCustomerIds: string[]; warehouse: ErasureWarehouseSummary; heldBackCustomerIds?: string[]; heldBackIncomplete?: true }
  | { success: false; error: string; code?: typeof CART_ERASURE_REFUSED_CODE; erasedCustomerIds: string[]; heldBackCustomerIds?: string[]; heldBackIncomplete?: true }

export const CLUSTER_CHANGED_ERROR = 'The merged records of this person changed since this page was opened. Nothing was erased; reload the page and check the list again.'

export const PENDING_OVERLAP_ERROR = 'An erasure request for this person is already open, and this record was spared by it (excluded) or joined the person after it was saved. Nothing was erased. Finish that request from one of the records it lists, or cancel it, first.'

export const CLUSTER_TOO_LARGE_ERROR = `This person is merged with more than ${MAX_CLUSTER_MEMBERS} customer records, which cannot be erased in one request. Nothing was erased; unmerge some records first.`

export type EraseCustomerFn = typeof eraseCustomerPersonalData

type Options = {
  trigger: ErasureTrigger
  userId: string | null
  /**
   * The member ids the operator was shown when they confirmed. REQUIRED for a NEW request: the server computes the cluster itself and refuses unless this is
   * exactly that list (a merge, unmerge or imported alias since the page was opened is refused, not erased unseen). A missing list is the empty list and is
   * refused the same way. A resumed PENDING request ignores it (it runs from the saved list).
   */
  expectedMemberIds?: ReadonlyArray<string>
  /**
   * Called with the members about to be erased (live or already erased: the callee filters) AFTER the PENDING request exists, which blocks merge and unmerge of them, and BEFORE
   * any of them is erased, first for the planned members and again for any record that joined mid-run. Returns an error text to stop (the request stays PENDING and the same
   * click resumes it), or null to go on. The storefront step uses it, so the shop is asked about EXACTLY the members this erasure covers, never a second, separately derived list.
   */
  beforeMembers?: (memberIds: string[], requestId: string, erasedSoFar: number, heldBackIds: string[]) => Promise<string | null>
  /** What the storefront step proved for ONE member in this request (all its addresses completed, with or without items kept); read just before that member is erased. */
  storefrontVerdictFor?: (memberId: string) => StorefrontVerdict | undefined
}

type Plan = { ok: true; requestId: string; members: string[] } | { ok: false; error: string; code?: typeof CART_ERASURE_REFUSED_CODE }

/**
 * AN OPEN WEBSHOP PAYMENT met by a saved request: how many of its records have been erased, by this run or an earlier one, then the reason. The
 * reason itself claims nothing about that (cart-erasure.ts).
 */
async function paymentOpenError(tx: Tx, requestId: string, reason: string): Promise<string> {
  const request = await tx.customerClusterErasure.findUnique({ where: { id: requestId }, select: { memberIds: true, excludedMemberIds: true } })
  const members = (request?.memberIds ?? []).filter((id) => !request!.excludedMemberIds.includes(id))
  const erased = await tx.customer.count({ where: { id: { in: members }, gdprAnonymisedAt: { not: null } } })
  return `Erased so far under this request: ${erased} of ${members.length} customer records. ${reason}`
}

/** Operator notice (activity log, WARNING) when the request cannot be completed because the cluster keeps growing or is too large to re-resolve. */
export const ERASURE_MEMBERS_GREW_ACTION = 'customer_erasure_members_grew'
export const ERASURE_MEMBERS_LISTED_LIVE_ACTION = 'customer_erasure_members_listed_live'
export const ERASURE_RESYNC_INCOMPLETE_ACTION = 'customer_erasure_resync_incomplete'
/** Operator notice (activity log, WARNING): a record that reached the person only through the SAME MAILBOX as a spared (excluded) record was held back, not erased. */
export const ERASURE_HELD_BACK_ACTION = 'customer_erasure_held_back'

type Tx = Prisma.TransactionClient

const keyDigest = (key: string): string => createHash('sha256').update(key, 'utf8').digest('hex')

/** member id -> SHA-256 of the loose identity key of its CURRENT email (live members with a usable email only). Read while the members are still live. */
async function identityDigests(tx: Tx, ids: string[]): Promise<Record<string, string>> {
  const rows = await tx.customer.findMany({ where: { id: { in: ids }, gdprAnonymisedAt: null }, select: { id: true, email: true } })
  const out: Record<string, string> = {}
  for (const r of rows) {
    const key = looseIdentityEmail(r.email)
    if (key) out[r.id] = keyDigest(key)
  }
  return out
}

const savedDigests = (value: unknown): Record<string, string> => {
  const out: Record<string, string> = {}
  if (value && typeof value === 'object' && !Array.isArray(value)) for (const [k, v] of Object.entries(value as Record<string, unknown>)) if (typeof v === 'string') out[k] = v
  return out
}

/**
 * Re-resolve the cluster of a PENDING request, under the global CRM lock the caller already holds, and APPEND any live record that has joined since (an alias imported
 * after the snapshot: the importer takes the shared CRM lock when it creates a customer, so it serialises with this). It resolves from EVERY plan member:
 *  - each member still live, through the normal resolver; and
 *  - each member ALREADY ERASED, through the digest of the identity key its email had before it was erased (saved on the request): an erased member's email is blank, so
 *    a record that joins the person only through it (a cluster joined by a merge, whose alias arrives mid-run) is found by that key.
 * Members are only ever added here, never removed; an operator-excluded member is never added back. Returns the ids appended (in erasure order) and whether the walk was
 * cut short by MAX_CLUSTER_MEMBERS.
 */
/** The held-back ids of a run. `incomplete` is set when a reporting walk was cut short by MAX_CLUSTER_MEMBERS, so the list may miss records reachable only through a held one. */
type HeldSet = Set<string> & { incomplete?: boolean }

type GrowthRequest = { id: string; memberIds: string[]; excludedMemberIds: string[]; memberIdentityKeys: unknown }

/**
 * READ-ONLY: what a resume of this request would add (`found`) and hold back (`held`, with the ids already saved as held). Writes nothing. appendNewMembers saves the result; the
 * Anonymise dialog (previewResumeGrowth) shows it, so the dialog and the resume apply the SAME spared-record walls and cannot drift apart.
 */
async function resolveGrowth(tx: Tx, request: GrowthRequest, held: HeldSet): Promise<{ found: Set<string>; alreadyHeld: Set<string>; truncated: boolean; saved: Record<string, string> }> {
  const known = new Set(request.memberIds)
  const excluded = new Set(request.excludedMemberIds)
  const saved = savedDigests(request.memberIdentityKeys)
  const live = await tx.customer.findMany({ where: { id: { in: request.memberIds }, gdprAnonymisedAt: null }, select: { id: true } })
  const seeds = new Set(live.map((r) => r.id))
  const digests = [...new Set(request.memberIds.map((id) => saved[id]).filter((d): d is string => typeof d === 'string'))]
  // A SPARED record is a wall only where the merge graph is concerned. When it joined the person through the EMAIL rule, a new alias of its mailbox links straight to a member
  // without passing through it. So every live record whose loose email key equals a spared record's (the digest saved when it was listed, and the digest of its email now) is
  // treated as spared too: it is removed from the graph like the spared record itself (nothing is reached through it), never added, and reported as held back.
  const sparedDigests = [...new Set([
    ...request.excludedMemberIds.map((id) => saved[id]).filter((d): d is string => typeof d === 'string'),
    ...Object.values(await identityDigests(tx, request.excludedMemberIds)),
  ])]
  const avoid = new Set(excluded)
  // Records held back by an EARLIER click are saved on the request and stay held (and protected) whatever their email is now.
  const alreadyHeld = new Set(savedHeldIds(request.memberIdentityKeys))
  for (const id of alreadyHeld) {
    if (known.has(id) || excluded.has(id)) continue
    avoid.add(id)
    held.add(id)
  }
  if (sparedDigests.length > 0) {
    for (const peer of await liveCustomersByIdentityDigest(tx, sparedDigests)) {
      if (known.has(peer.id) || excluded.has(peer.id)) continue
      avoid.add(peer.id)
      held.add(peer.id)
    }
  }
  if (digests.length > 0) {
    const peers = await liveCustomersByIdentityDigest(tx, digests)
    for (const p of peers) if (!known.has(p.id) && !avoid.has(p.id)) seeds.add(p.id)
  }
  const found = new Set<string>()
  const reachedThroughHeld = new Set<string>()
  let truncated = false
  for (const id of seeds) {
    const cluster = await clusterForErasure(tx, id, avoid)
    truncated = truncated || cluster.truncated
    for (const m of cluster.order) if (!known.has(m) && !avoid.has(m)) found.add(m)
    // The same walk with ONLY the spared records as walls: whatever it reaches beyond the first is reachable only through a held-back record. That is reported (held), never dropped.
    if (avoid.size > excluded.size) {
      // A too-large reporting walk does NOT set `truncated`: it only decides what is reported as held, and must never stop the request from completing (the members are found by the walk above).
      const open = await clusterForErasure(tx, id, excluded)
      if (open.truncated) held.incomplete = true
      for (const m of open.order) if (!known.has(m) && !excluded.has(m)) reachedThroughHeld.add(m)
    }
  }
  for (const m of reachedThroughHeld) if (!found.has(m)) held.add(m)
  // belt and braces: a record reached by a path the graph filter did not cut is still held back when its own mailbox is a spared one
  if (found.size > 0 && sparedDigests.length > 0) {
    const mine = await identityDigests(tx, [...found])
    for (const [id, d] of Object.entries(mine)) if (sparedDigests.includes(d)) { found.delete(id); held.add(id) }
  }
  return { found, alreadyHeld, truncated, saved }
}

async function appendNewMembers(tx: Tx, request: GrowthRequest, held: HeldSet, userId: string | null): Promise<{ added: string[]; truncated: boolean }> {
  const { found, alreadyHeld, truncated, saved } = await resolveGrowth(tx, request, held)
  // The held records are SAVED on the request (their ids and the hash of their email now), in this transaction, exactly like the spared ones: they stay held and protected on every
  // later click, and their email cannot be edited while the request is PENDING. The audit of what was held back is written HERE too, once per record and request, so a crash cannot
  // leave a held record unreported.
  const heldKeys: Record<string, string> = {}
  const newlyHeld = [...held].filter((id) => !alreadyHeld.has(id))
  if (newlyHeld.length > 0) {
    for (const row of await tx.customer.findMany({ where: { id: { in: newlyHeld } }, select: { id: true, email: true } })) {
      const h = emailHash(row.email)
      heldKeys[`${HELD_EMAIL_PREFIX}${row.id}`] = h ?? ''
    }
    for (const id of newlyHeld) heldKeys[`${HELD_EMAIL_PREFIX}${id}`] ??= ''
  }
  for (const id of newlyHeld) {
    const already = await tx.activityLog.findFirst({ where: { action: ERASURE_HELD_BACK_ACTION, entityType: 'CUSTOMER', entityId: id, metadata: { path: ['requestId'], equals: request.id } }, select: { id: true } })
    if (!already) await logActivityInTransaction(tx, { entityType: 'CUSTOMER', entityId: id, tag: 'sales', level: 'WARNING', action: ERASURE_HELD_BACK_ACTION, description: 'Held back from a person erasure: this record has the same mailbox as a record the operator spared (excluded) from it, or is reachable only through such a record. It was neither erased nor sent to the storefront.', metadata: { requestId: request.id }, userId })
  }
  const added = [...found].sort()
  if (added.length > 0 && request.memberIds.length + added.length > MAX_CLUSTER_MEMBERS) {
    if (newlyHeld.length > 0) await tx.customerClusterErasure.update({ where: { id: request.id }, data: { memberIdentityKeys: { ...saved, ...heldKeys } } })
    return { added: [], truncated: true }
  }
  if (added.length > 0 || newlyHeld.length > 0) {
    // the new members are live now: save their keys too, so an alias of THEM that arrives after they are erased is found as well
    await tx.customerClusterErasure.update({ where: { id: request.id }, data: { ...(added.length > 0 ? { memberIds: [...added, ...request.memberIds] } : {}), memberIdentityKeys: { ...saved, ...heldKeys, ...(added.length > 0 ? await identityDigests(tx, added) : {}) } } })
  }
  return { added, truncated }
}

/** What the Anonymise dialog shows for a PENDING request: the live records a resume would erase that joined since it was saved, and every record it would hold back (already saved as held, plus any it would hold back now). Read-only. */
export async function previewResumeGrowth(tx: Tx, request: GrowthRequest): Promise<{ joinedIds: string[]; heldIds: string[] }> {
  const held: HeldSet = new Set<string>()
  const { found } = await resolveGrowth(tx, request, held)
  return { joinedIds: [...found].sort(), heldIds: [...held] }
}

async function planErasure(customerId: string, options: Options, held: HeldSet): Promise<Plan> {
  return db.$transaction(async (tx): Promise<Plan> => {
    await lockCrmIdentity(tx)
    const open = await tx.customerClusterErasure.findFirst({ where: { status: 'PENDING', memberIds: { has: customerId } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
    if (open) {
      // A resume also picks up records that joined since the request was saved (they are erased first, before the saved list).
      const grown = await appendNewMembers(tx, open, held, options.userId)
      const members = [...grown.added, ...open.memberIds]
      // An open webshop payment of ANY record refuses the run here, before the storefront is asked about any of them.
      const unpaid = await cartErasureRefusalInTx(tx, members.filter((id) => !open.excludedMemberIds.includes(id)))
      return unpaid ? { ok: false, error: await paymentOpenError(tx, open.id, unpaid), code: CART_ERASURE_REFUSED_CODE } : { ok: true, requestId: open.id, members }
    }
    // The customer asked about is checked FIRST, so a refusal about it is reported before anything is touched.
    const self = await tx.customer.findUnique({ where: { id: customerId }, select: { gdprAnonymisedAt: true } })
    if (!self) return { ok: false, error: 'Customer not found' }
    if (self.gdprAnonymisedAt) return { ok: false, error: 'Customer already anonymised' }
    const cluster = await clusterForErasure(tx, customerId)
    if (cluster.truncated) return { ok: false, error: CLUSTER_TOO_LARGE_ERROR }
    // An open request that already covers or SPARED some record of this cluster (an excluded record is still joined to the person, an alias may have joined since) is
    // resumed or cancelled from one of its own records. A second request here would erase the very record the first one spared.
    const overlapping = await tx.customerClusterErasure.findFirst({ where: { status: 'PENDING', OR: [{ memberIds: { hasSome: cluster.ids } }, { excludedMemberIds: { hasSome: cluster.ids } }] }, select: { id: true } })
    if (overlapping) return { ok: false, error: PENDING_OVERLAP_ERROR }
    if ([...(options.expectedMemberIds ?? [])].sort().join('|') !== cluster.ids.join('|')) return { ok: false, error: CLUSTER_CHANGED_ERROR }
    // An open webshop payment of ANY record refuses here: no request is saved and the storefront is not asked, so nothing at all has been done.
    const unpaid = await cartErasureRefusalInTx(tx, cluster.order)
    if (unpaid) return { ok: false, error: `Nothing was erased and the storefront was not asked. ${unpaid}`, code: CART_ERASURE_REFUSED_CODE }
    const request = await tx.customerClusterErasure.create({ data: { requestedCustomerId: customerId, memberIds: cluster.order, requestedByUserId: options.userId, memberIdentityKeys: await identityDigests(tx, cluster.order) }, select: { id: true } })
    return { ok: true, requestId: request.id, members: cluster.order }
  }, { maxWait: 10_000, timeout: 30_000 })
}

/** The most rounds of "erase, then look for records that joined meanwhile" before the request is left PENDING with an operator notice. */
const MAX_RESYNC_ROUNDS = 5

type FinalPhase =
  | { kind: 'complete'; last: Awaited<ReturnType<EraseCustomerFn>> | null }
  /** `joined`: records that joined the person after the request was saved; otherwise records already on the saved list that are still live. */
  | { kind: 'extra'; extra: string[]; joined: boolean }
  | { kind: 'failed'; error: string; code?: typeof CART_ERASURE_REFUSED_CODE }
  | { kind: 'stop'; reason: 'truncated' | 'cancelled' | 'complete' }

export const ERASURE_CANCELLED_DURING_RUN_ERROR = 'This erasure request was cancelled while it was running. The records erased before that stay erased; nothing more was erased.'

const KEY_RETRIES = 3

/** A failure of a member's erasure transaction: logged by class name only (the exception text can echo the values being written) and reported as a failed result. */
async function recordFailure(customerId: string, options: Options, e: unknown): Promise<string> {
  try {
    await logActivity({ entityType: 'CUSTOMER', entityId: customerId, tag: 'sales', action: ERASURE_FAILURE_ACTION, level: 'ERROR', description: ERASURE_FAILURE_DESCRIPTION, metadata: { trigger: options.trigger, errorClass: e instanceof Error ? e.constructor.name : typeof e }, userId: options.userId })
  } catch (err) {
    console.error('cluster erasure failure notice: could not record', err instanceof Error ? err.constructor.name : typeof err)
  }
  return ERASURE_FAILURE_DESCRIPTION
}

/**
 * Take the locks of one member's erasure transaction in the GLOBAL order: the member's storefront key locks FIRST (the importer takes a key lock and then the shared CRM
 * lock, so taking the exclusive CRM lock before the key locks would invert that order and can stall behind an importer), then the exclusive CRM lock. The core re-takes
 * the key locks (a no-op on the same session) and throws CustomerKeysChanged when the member gained a storefront id meanwhile; the caller retries.
 */
async function lockForMember(tx: Tx, memberId: string): Promise<void> {
  await lockStorefrontCustomerKeys(tx, await readStorefrontCustomerIds(tx, memberId))
  await lockCrmIdentity(tx)
}

type MemberOutcome =
  | { kind: 'erased'; result: Extract<Awaited<ReturnType<EraseCustomerFn>>, { success: true }>; finish: () => Promise<void> }
  | { kind: 'skipped' }
  | { kind: 'cancelled' }
  | { kind: 'failed'; error: string; code?: typeof CART_ERASURE_REFUSED_CODE }

/**
 * ONE MEMBER, CHECKED AND ERASED IN ONE TRANSACTION under the exclusive CRM lock, the lock cancel and exclude take. The request is re-read first: if it is no longer PENDING
 * the member is NOT erased (cancelled); if the member was excluded or removed from the list it is skipped. Because the check and the erasure share the transaction (and
 * the lock), an exclude or cancel either commits before the check (and is seen by it) or waits until this member is erased and then applies to the rest. The erasure core
 * runs on this transaction (options.tx), so there is no second connection and no wait cycle with the importer.
 */
async function eraseMemberGuarded(requestId: string, memberId: string, options: Options, eraseCustomer: EraseCustomerFn): Promise<MemberOutcome> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await db.$transaction(async (tx): Promise<MemberOutcome> => {
        await lockForMember(tx, memberId)
        const request = await tx.customerClusterErasure.findUnique({ where: { id: requestId }, select: { status: true, memberIds: true, excludedMemberIds: true } })
        if (!request || request.status !== 'PENDING') return { kind: 'cancelled' }
        if (!request.memberIds.includes(memberId) || request.excludedMemberIds.includes(memberId)) return { kind: 'skipped' }
        const result = await eraseCustomer(memberId, { trigger: options.trigger, userId: options.userId, tx, storefrontVerdict: options.storefrontVerdictFor?.(memberId) })
        if (!result.success) return result.error === 'Customer already anonymised' ? { kind: 'skipped' } : { kind: 'failed', error: result.error, code: result.code }
        return { kind: 'erased', result, finish: result.afterCommit ?? (async () => {}) }
      }, { maxWait: 10_000, timeout: 120_000 })
    } catch (e) {
      if (e instanceof CustomerKeysChanged && attempt < KEY_RETRIES) continue
      return { kind: 'failed', error: await recordFailure(memberId, options, e) }
    }
  }
}

/**
 * THE LAST MEMBER, UNDER THE LOCK. Every member but the last has been erased. Under the global CRM lock, re-resolve the cluster from EVERY plan member (live ones through the
 * resolver, erased ones through their saved identity digests: see appendNewMembers) and append any record that joined since the snapshot or the previous round: those are
 * returned as `extra`, to be erased first. Only when nothing new is found is the last member erased, on THIS transaction and so on the connection that holds the lock (the
 * importer takes the shared mode of the lock when it creates a customer, so no record can join this person between the check and the erasure), and the request stamped
 * COMPLETE in the same transaction: the erasure of the last member and the COMPLETE stamp commit together or not at all. The re-resolve has to happen while a member is
 * still live. A cancelled request is reported as cancelled, not as success.
 */
async function finalPhase(requestId: string, finalId: string, options: Options, eraseCustomer: EraseCustomerFn, held: HeldSet): Promise<FinalPhase> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      let finish: () => Promise<void> = async () => {}
      const phase = await db.$transaction(async (tx): Promise<FinalPhase> => {
        await lockForMember(tx, finalId)
        const request = await tx.customerClusterErasure.findUnique({ where: { id: requestId } })
        if (!request) return { kind: 'stop', reason: 'cancelled' }
        if (request.status === 'COMPLETE') return { kind: 'stop', reason: 'complete' }
        if (request.status !== 'PENDING') return { kind: 'stop', reason: 'cancelled' }
        const grown = await appendNewMembers(tx, request, held, options.userId)
        if (grown.truncated) return { kind: 'stop', reason: 'truncated' }
        if (grown.added.length > 0) return { kind: 'extra', extra: grown.added, joined: true }
        if (!request.memberIds.includes(finalId) || request.excludedMemberIds.includes(finalId)) return { kind: 'failed', error: 'The request changed while it was running' }
        // COMPLETE is stamped only when EVERY saved member is erased (the excluded ones apart, and the last one, erased below in this transaction). A member another run appended and
        // has not erased yet, or one this run skipped, is still live: it is returned to be erased first, never left behind under a COMPLETE request.
        const stillLive = await tx.customer.findMany({ where: { id: { in: request.memberIds.filter((id) => id !== finalId && !request.excludedMemberIds.includes(id)) }, gdprAnonymisedAt: null }, select: { id: true } })
        if (stillLive.length > 0) return { kind: 'extra', extra: stillLive.map((r) => r.id).sort(), joined: false }
        let last: Awaited<ReturnType<EraseCustomerFn>> | null = null
        const row = await tx.customer.findUnique({ where: { id: finalId }, select: { gdprAnonymisedAt: true } })
        if (row && !row.gdprAnonymisedAt) {
          last = await eraseCustomer(finalId, { trigger: options.trigger, userId: options.userId, tx, storefrontVerdict: options.storefrontVerdictFor?.(finalId) })
          // already anonymised by someone else since: done; anything else leaves the request PENDING
          if (!last.success && last.error !== 'Customer already anonymised') return { kind: 'failed', error: last.error, code: last.code }
          if (last.success && last.afterCommit) finish = last.afterCommit
        }
        await tx.customerClusterErasure.update({ where: { id: requestId }, data: { status: 'COMPLETE', completedAt: new Date(), memberIdentityKeys: {} } })
        return { kind: 'complete', last: last && last.success ? last : null }
      }, { maxWait: 10_000, timeout: 120_000 })
      if (phase.kind === 'complete') await finish()
      return phase
    } catch (e) {
      if (e instanceof CustomerKeysChanged && attempt < KEY_RETRIES) continue
      return { kind: 'failed', error: await recordFailure(finalId, options, e) }
    }
  }
}

async function recordNotice(kind: 'grew' | 'listed-live' | 'listed-live-cap' | 'incomplete', customerId: string, requestId: string, count: number, userId: string | null): Promise<void> {
  try {
    if (kind === 'grew') {
      await logActivity({ entityType: 'CUSTOMER', entityId: customerId, tag: 'sales', level: 'WARNING', action: ERASURE_MEMBERS_GREW_ACTION, description: 'Records of the person joined after the erasure was requested and were erased with it (counts only).', metadata: { requestId, count }, userId, resolveUser: false })
    } else if (kind === 'listed-live') {
      await logActivity({ entityType: 'CUSTOMER', entityId: customerId, tag: 'sales', level: 'INFO', action: ERASURE_MEMBERS_LISTED_LIVE_ACTION, description: 'Records already on the erasure request were still live when the last record was reached (another run had not erased them yet) and were erased first (counts only).', metadata: { requestId, count }, userId, resolveUser: false })
    } else {
      const description = kind === 'listed-live-cap'
        ? 'A person erasure could not be completed: records already on the request were still live after repeated rounds (another run had not erased them). The request stays open.'
        : 'A person erasure could not be completed: records of the person kept appearing or the cluster is too large to re-check. The request stays open.'
      await logActivity({ entityType: 'CUSTOMER', entityId: customerId, tag: 'sales', level: 'WARNING', action: ERASURE_RESYNC_INCOMPLETE_ACTION, description, metadata: { requestId, count }, userId, resolveUser: false })
    }
  } catch (e) {
    console.error('cluster erasure notice: could not record', e instanceof Error ? e.constructor.name : typeof e)
  }
}

export const ERASURE_RESYNC_INCOMPLETE_ERROR = 'The erasure of the listed records is done, but more records of this person keep appearing (or the merged person is too large to re-check). The request stays open; run the erasure again, or cancel it.'

export const ERASURE_LISTED_LIVE_CAP_ERROR = 'The erasure of the records this run could erase is done, but records already on the request are still live: another run that is erasing the same request has not finished them. The request stays open; wait for that run to finish, then run the erasure again, or cancel it.'

/** A stop-complete from the storefront step is trusted only when the request itself says COMPLETE (the step's text alone is not proof that the erasure finished). */
async function requestIsComplete(requestId: string): Promise<boolean> {
  const row = await db.customerClusterErasure.findUnique({ where: { id: requestId }, select: { status: true } })
  return row?.status === 'COMPLETE'
}

export type ClusterErasureDeps = {
  eraseCustomer: EraseCustomerFn
  /** Test seam: awaited OUTSIDE any transaction, just before each member's guarded erasure, so a test can exclude or cancel between two members. */
  beforeMember?: (memberId: string) => Promise<void>
}

export async function eraseCustomerClusterPersonalData(
  customerId: string,
  options: Options,
  deps: ClusterErasureDeps = { eraseCustomer: eraseCustomerPersonalData },
): Promise<EraseClusterResult> {
  const held: HeldSet = new Set<string>()
  const result = await eraseClusterRun(customerId, options, deps, held)
  if (held.size === 0 && !held.incomplete) return result
  return { ...result, ...(held.size > 0 ? { heldBackCustomerIds: [...held].sort() } : {}), ...(held.incomplete ? { heldBackIncomplete: true as const } : {}) }
}

async function eraseClusterRun(customerId: string, options: Options, deps: ClusterErasureDeps, held: HeldSet): Promise<EraseClusterResult> {
  const plan = await planErasure(customerId, options, held)
  if (!plan.ok) return { success: false, error: plan.error, ...(plan.code ? { code: plan.code } : {}), erasedCustomerIds: [] }
  const finalId = plan.members[plan.members.length - 1]!
  const erased: string[] = []
  let requestId = ''
  let warehouse: ErasureWarehouseSummary = { ...EMPTY_WAREHOUSE_SUMMARY, openOrders: [], ambiguousOrders: [] }
  const absorb = (r: { erasedCustomerIds: string[]; requestId: string; warehouse: ErasureWarehouseSummary }) => {
    erased.push(...r.erasedCustomerIds)
    requestId = r.requestId || requestId
    warehouse = mergeWarehouse(warehouse, r.warehouse)
  }
  if (options.beforeMembers) {
    const refusal = await options.beforeMembers(plan.members, plan.requestId, 0, [...held])
    // Another click completed the request while the storefront step ran: nothing is left to do, which is a success (as in the final phase), not an error.
    if (refusal === STOREFRONT_STOP_COMPLETE && (await requestIsComplete(plan.requestId))) return { success: true, requestId: plan.requestId, erasedCustomerIds: erased, warehouse }
    if (refusal) return { success: false, error: refusal, erasedCustomerIds: [] }
  }
  // A member refused for an open payment is reported with what the whole request has erased, not with the count of this list of members.
  const paymentRefused = async (reason: string): Promise<EraseClusterResult> => ({ success: false, code: CART_ERASURE_REFUSED_CODE, error: await db.$transaction((tx) => paymentOpenError(tx, plan.requestId, reason)), erasedCustomerIds: erased })
  const head = await eraseMembers(plan.requestId, plan.members.slice(0, -1), options, deps)
  if (!head.success) {
    if (!head.code) return head
    erased.push(...head.erasedCustomerIds)
    return paymentRefused(head.error)
  }
  absorb(head)
  // Rounds that found records which JOINED the person, and rounds that only found listed records another run had not erased yet, are bounded separately: the second kind is not growth.
  let joinedRounds = 0
  let listedRounds = 0
  for (;;) {
    const phase = await finalPhase(plan.requestId, finalId, options, deps.eraseCustomer, held)
    if (phase.kind === 'failed' && phase.code) return paymentRefused(phase.error)
    if (phase.kind === 'failed') return { success: false, error: `${erased.length} of ${plan.members.length} customer records were erased before this one failed: ${phase.error}. Run the erasure again to finish.`, erasedCustomerIds: erased }
    if (phase.kind === 'complete') {
      if (phase.last?.success) {
        erased.push(finalId)
        requestId = phase.last.requestId || requestId
        warehouse = mergeWarehouse(warehouse, phase.last.warehouse)
      }
      return { success: true, requestId: requestId || plan.requestId, erasedCustomerIds: erased, warehouse }
    }
    if (phase.kind === 'stop' && phase.reason === 'complete') return { success: true, requestId: requestId || plan.requestId, erasedCustomerIds: erased, warehouse }
    if (phase.kind === 'stop' && phase.reason === 'cancelled') return { success: false, error: ERASURE_CANCELLED_DURING_RUN_ERROR, erasedCustomerIds: erased }
    if (phase.kind === 'stop' || (phase.joined ? joinedRounds : listedRounds) >= MAX_RESYNC_ROUNDS) {
      // The cap hit by rounds that only found listed records another run had not erased is not growth: it gets its own notice and error.
      const listedOnly = phase.kind === 'extra' && !phase.joined
      await recordNotice(listedOnly ? 'listed-live-cap' : 'incomplete', customerId, plan.requestId, erased.length, options.userId)
      return { success: false, error: listedOnly ? ERASURE_LISTED_LIVE_CAP_ERROR : ERASURE_RESYNC_INCOMPLETE_ERROR, erasedCustomerIds: erased }
    }
    if (phase.joined) joinedRounds += 1
    else listedRounds += 1
    await recordNotice(phase.joined ? 'grew' : 'listed-live', customerId, plan.requestId, phase.extra.length, options.userId)
    // The same for a record that joined while the run was under way, before the storefront is asked about it.
    const unpaid = await db.$transaction((tx) => cartErasureRefusalInTx(tx, phase.extra))
    if (unpaid) return paymentRefused(unpaid)
    if (options.beforeMembers) {
      const refusal = await options.beforeMembers(phase.extra, plan.requestId, erased.length, [...held])
      // The step's own text already says what was erased earlier and whether the request resumes (it is told the count), so it is passed through whole: a prefix repeated it, and for a cancel it was wrong.
      if (refusal === STOREFRONT_STOP_COMPLETE && (await requestIsComplete(plan.requestId))) return { success: true, requestId: requestId || plan.requestId, erasedCustomerIds: erased, warehouse }
      if (refusal) return { success: false, error: refusal, erasedCustomerIds: erased }
    }
    const next = await eraseMembers(plan.requestId, phase.extra, options, deps)
    if (!next.success && next.code) {
      erased.push(...next.erasedCustomerIds)
      return paymentRefused(next.error)
    }
    if (!next.success) return { ...next, erasedCustomerIds: [...erased, ...next.erasedCustomerIds] }
    absorb(next)
  }
}

function mergeWarehouse(a: ErasureWarehouseSummary, b: ErasureWarehouseSummary): ErasureWarehouseSummary {
  const out: ErasureWarehouseSummary = { ...EMPTY_WAREHOUSE_SUMMARY, openOrders: [...a.openOrders, ...b.openOrders], ambiguousOrders: [...a.ambiguousOrders, ...b.ambiguousOrders] }
  for (const key of ['linkedOrders', 'despatched', 'open', 'cancelled', 'notPushed', 'ambiguous', 'merged'] as const) out[key] = a[key] + b[key]
  return out
}

async function eraseMembers(requestId: string, members: string[], options: Options, deps: ClusterErasureDeps): Promise<EraseClusterResult> {
  const erased: string[] = []
  let lastRequestId = ''
  const warehouse: ErasureWarehouseSummary = { ...EMPTY_WAREHOUSE_SUMMARY, openOrders: [], ambiguousOrders: [] }
  for (const memberId of members) {
    if (deps.beforeMember) await deps.beforeMember(memberId)
    const outcome = await eraseMemberGuarded(requestId, memberId, options, deps.eraseCustomer)
    // A cancel stops the run: no further member is erased, and the result says so (it is NOT a success).
    if (outcome.kind === 'cancelled') return { success: false, error: ERASURE_CANCELLED_DURING_RUN_ERROR, erasedCustomerIds: erased }
    // Excluded or removed from the list, or erased by someone else since the cluster was read: nothing to do.
    if (outcome.kind === 'skipped') continue
    // anything else stops the loop and is reported
    if (outcome.kind === 'failed' && outcome.code) return { success: false, code: outcome.code, error: outcome.error, erasedCustomerIds: erased }
    if (outcome.kind === 'failed') return { success: false, error: `${erased.length} of ${members.length} customer records were erased before this one failed: ${outcome.error}. Run the erasure again to finish.`, erasedCustomerIds: erased }
    await outcome.finish()
    const result = outcome.result
    erased.push(memberId)
    lastRequestId = result.requestId
    for (const key of ['linkedOrders', 'despatched', 'open', 'cancelled', 'notPushed', 'ambiguous', 'merged'] as const) warehouse[key] += result.warehouse[key]
    warehouse.openOrders.push(...result.warehouse.openOrders)
    warehouse.ambiguousOrders.push(...result.warehouse.ambiguousOrders)
  }
  return { success: true, requestId: lastRequestId, erasedCustomerIds: erased, warehouse }
}
