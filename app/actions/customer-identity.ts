'use server'

import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { freshAuthFailureResult, requireFreshRole, requirePermission, requireRole } from '@/lib/auth/server'
import { clusterOf } from '@/lib/domain/crm/cluster-resolver'
import { loadCompanyGroup, type CompanyGroup } from '@/lib/domain/crm/company-group'
import { mergeCustomers, unmergeCustomer } from '@/lib/domain/crm/merge-service'
import { cancelClusterErasure, excludeClusterErasureMember } from '@/lib/domain/erasure/cluster-erasure-control'
import { previewResumeGrowth } from '@/lib/domain/erasure/cluster-erasure'
import { buildResumeLists, type ResumeLists } from '@/lib/domain/erasure/resume-lists'
import { savedHeldIds } from '@/lib/domain/erasure/spared-identity'
import { getSettingValue } from '@/lib/settings-store'
import { loadTimeline, type TimelinePage } from '@/lib/domain/crm/timeline'

/**
 * CRM server actions. Reads need the `sales` permission (every sales user, owner decision Q6); merge and unmerge need the MANAGER or ADMIN role (Q7).
 * Merge and unmerge also need a FRESH sign-in (requireFreshRole) and an explicit confirmation after the operator has seen both customers' names and emails. None of them writes to a Customer row, an order, or any external system.
 */

export type CustomerClusterMember = {
  id: string
  fullName: string
  email: string | null
  company: string | null
  orderCount: number
  anonymised: boolean
}

export type CustomerIdentityView = {
  customerId: string
  /** The cluster, the customer asked about first. One entry when the customer is not merged with anyone. */
  members: CustomerClusterMember[]
  /** True when the cluster is larger than the walk limit and only a part is shown. */
  truncated: boolean
  company: CompanyGroup
  canMerge: boolean
  /** A PENDING whole-person erasure that covers this customer's cluster, or null. Shown with cancel / exclude controls to MANAGER and ADMIN. */
  pendingErasure: PendingErasureView | null
}

export type PendingErasureView = {
  requestId: string
  requestedCustomerId: string
  /** The saved list: erased members have no name or email left. */
  members: Array<{ id: string; label: string; erased: boolean }>
  /** What a resume will and will not erase: the saved live records, the records that joined since, the spared ones and the held-back ones (the Anonymise dialog lists all four). */
  lists: ResumeLists
}

const MERGE_ROLES = ['MANAGER', 'ADMIN'] as const

export async function getCustomerIdentity(customerId: string): Promise<CustomerIdentityView | null> {
  const session = await requirePermission('sales')
  const exists = await db.customer.findUnique({ where: { id: customerId }, select: { id: true } })
  if (!exists) return null
  const cluster = await clusterOf(db, customerId)
  const rows = await db.customer.findMany({
    where: { id: { in: cluster.ids } },
    select: { id: true, firstName: true, lastName: true, email: true, company: true, gdprAnonymisedAt: true, _count: { select: { salesOrders: true } } },
  })
  const byId = new Map(rows.map((r) => [r.id, r]))
  const members = [customerId, ...cluster.ids.filter((id) => id !== customerId)].flatMap((id) => {
    const r = byId.get(id)
    return r ? [{ id: r.id, fullName: `${r.firstName} ${r.lastName}`.trim(), email: r.email, company: r.company, orderCount: r._count.salesOrders, anonymised: r.gdprAnonymisedAt !== null }] : []
  })
  const company = await loadCompanyGroup(db, customerId, cluster.ids)
  const pending = await db.customerClusterErasure.findFirst({ where: { status: 'PENDING', memberIds: { hasSome: cluster.ids } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
  let pendingErasure: PendingErasureView | null = null
  if (pending) {
    // The saved members, the spared and held ones, and every live record of the person now (a record that joined since is in none of the saved lists).
    // The page load does NOT run the resume's preview (one graph walk per member: too slow for a request near the member limit): `joined` stays empty here and the Anonymise dialog
    // asks getErasureResumeListsAction when it opens.
    const growth = { joinedIds: [] as string[], heldIds: [] as string[] }
    const held = [...new Set([...savedHeldIds(pending.memberIdentityKeys), ...growth.heldIds])]
    const wanted = [...new Set([...pending.memberIds, ...pending.excludedMemberIds, ...held, ...growth.joinedIds])]
    const saved = await db.customer.findMany({ where: { id: { in: wanted } }, select: { id: true, firstName: true, lastName: true, email: true, gdprAnonymisedAt: true } })
    const savedById = new Map(saved.map((r) => [r.id, r]))
    const label = (r: { id: string; firstName: string; lastName: string; email: string | null }) => [`${r.firstName} ${r.lastName}`.trim(), r.email].filter(Boolean).join(' - ') || r.id
    pendingErasure = {
      requestId: pending.id,
      requestedCustomerId: pending.requestedCustomerId,
      members: pending.memberIds.map((id) => {
        const r = savedById.get(id)
        if (!r || r.gdprAnonymisedAt) return { id, label: 'Erased record', erased: true }
        return { id, label: label(r), erased: false }
      }),
      lists: buildResumeLists({
        memberIds: pending.memberIds,
        excludedMemberIds: pending.excludedMemberIds,
        memberIdentityKeys: pending.memberIdentityKeys,
        joinedIds: growth.joinedIds,
        heldIds: growth.heldIds,
        currentId: customerId,
        people: new Map(saved.map((r) => [r.id, { label: label(r), erased: r.gdprAnonymisedAt !== null }] as const)),
      }),
    }
  }
  return { customerId, members, truncated: cluster.truncated, company, canMerge: (MERGE_ROLES as readonly string[]).includes(session.user.role), pendingErasure }
}

/**
 * The resume lists WITH the resume's own preview (same read-only check and spared-record walls as the resume: previewResumeGrowth), for the Anonymise dialog when it opens. Not run on page load:
 * it walks the merge graph once per member. Same permission as getCustomerIdentity. `{ open: false }` when no erasure of this person is open (not a failure); a failure throws, and the dialog then blocks Anonymise.
 */
export async function getErasureResumeListsAction(customerId: string): Promise<{ open: false } | { open: true; lists: ResumeLists }> {
  await requirePermission('sales')
  const exists = await db.customer.findUnique({ where: { id: customerId }, select: { id: true } })
  if (!exists) return { open: false }
  const cluster = await clusterOf(db, customerId)
  const pending = await db.customerClusterErasure.findFirst({ where: { status: 'PENDING', memberIds: { hasSome: cluster.ids } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
  if (!pending) return { open: false }
  // What the resume itself would do: a joined record sharing a spared record's mailbox is held, not erased.
  const growth = await previewResumeGrowth(db, pending)
  const held = [...new Set([...savedHeldIds(pending.memberIdentityKeys), ...growth.heldIds])]
  const wanted = [...new Set([...pending.memberIds, ...pending.excludedMemberIds, ...held, ...growth.joinedIds])]
  const rows = await db.customer.findMany({ where: { id: { in: wanted } }, select: { id: true, firstName: true, lastName: true, email: true, gdprAnonymisedAt: true } })
  const label = (r: { id: string; firstName: string; lastName: string; email: string | null }) => [`${r.firstName} ${r.lastName}`.trim(), r.email].filter(Boolean).join(' - ') || r.id
  return { open: true, lists: buildResumeLists({
    memberIds: pending.memberIds,
    excludedMemberIds: pending.excludedMemberIds,
    memberIdentityKeys: pending.memberIdentityKeys,
    joinedIds: growth.joinedIds,
    heldIds: growth.heldIds,
    currentId: customerId,
    people: new Map(rows.map((r) => [r.id, { label: label(r), erased: r.gdprAnonymisedAt !== null }] as const)),
  }) }
}

/** The timeline of one customer, or of its whole cluster (`scope: 'person'`, the default). Keyset pagination: pass the previous page's `nextCursor`. */
export async function getCustomerTimeline(
  customerId: string,
  options: { scope?: 'person' | 'customer'; cursor?: string | null } = {},
): Promise<TimelinePage | null> {
  await requirePermission('sales')
  const exists = await db.customer.findUnique({ where: { id: customerId }, select: { id: true } })
  if (!exists) return null
  const ids = options.scope === 'customer' ? [customerId] : (await clusterOf(db, customerId)).ids
  // Sent customer e-mails join the timeline only when the operator switched them on (Settings > Sales); off reads nothing from the outbox.
  const includeEmails = (await getSettingValue('crm_timeline_emails_enabled')) === 'true'
  return loadTimeline(db, ids, { cursor: options.cursor, includeEmails })
}

export type MergeActionResult = { success: true } | { success: false; error: string; code?: string; reason?: string }

export type MergePreviewCustomer = { id: string; fullName: string; email: string | null; company: string | null; orderCount: number }
export type MergePreview = { success: true; a: MergePreviewCustomer; b: MergePreviewCustomer } | { success: false; error: string }

const CONFIRM_REQUIRED = 'Confirm the merge after checking both customers. Nothing was changed.'

/**
 * What a merge would join: both customers' names and emails, for the confirmation step. A merge decides which strangers a later whole-person erasure
 * anonymises irreversibly, so the operator must see WHO before it is made. MANAGER or ADMIN only; reads only.
 */
export async function previewMergeAction(customerA: string, customerB: string): Promise<MergePreview> {
  await requireRole(...MERGE_ROLES)
  if (customerA === customerB) return { success: false, error: 'Choose two different customers' }
  const rows = await db.customer.findMany({
    where: { id: { in: [customerA, customerB] } },
    select: { id: true, firstName: true, lastName: true, email: true, company: true, gdprAnonymisedAt: true, _count: { select: { salesOrders: true } } },
  })
  const byId = new Map(rows.map((r) => [r.id, r]))
  const a = byId.get(customerA)
  const b = byId.get(customerB)
  if (!a || !b) return { success: false, error: 'Customer not found' }
  if (a.gdprAnonymisedAt || b.gdprAnonymisedAt) return { success: false, error: 'An anonymised customer cannot be merged' }
  const view = (r: typeof a): MergePreviewCustomer => ({ id: r.id, fullName: `${r.firstName} ${r.lastName}`.trim(), email: r.email, company: r.company, orderCount: r._count.salesOrders })
  return { success: true, a: view(a), b: view(b) }
}

/** Merge needs a FRESH sign-in (MANAGER or ADMIN) and an explicit `confirmed: true` given after the preview. */
export async function mergeCustomersAction(customerA: string, customerB: string, confirmed: boolean): Promise<MergeActionResult> {
  try {
    const session = await requireFreshRole(...MERGE_ROLES)
    if (confirmed !== true) return { success: false, error: CONFIRM_REQUIRED }
    const result = await mergeCustomers(customerA, customerB, session.user.id!)
    if (!result.success) return result
    revalidatePath(`/sales/contacts/${customerA}`)
    revalidatePath(`/sales/contacts/${customerB}`)
    return { success: true }
  } catch (error) {
    const fresh = freshAuthFailureResult(error)
    if (fresh) return fresh
    throw error
  }
}

/** Unmerge needs a FRESH sign-in (MANAGER or ADMIN) and an explicit `confirmed: true`. */
export async function unmergeCustomerAction(customerId: string, confirmed: boolean): Promise<MergeActionResult> {
  try {
    const session = await requireFreshRole(...MERGE_ROLES)
    if (confirmed !== true) return { success: false, error: CONFIRM_REQUIRED }
    const result = await unmergeCustomer(customerId, session.user.id!)
    if (!result.success) return result
    revalidatePath(`/sales/contacts/${customerId}`)
    for (const id of result.clusterIds) revalidatePath(`/sales/contacts/${id}`)
    return { success: true }
  } catch (error) {
    const fresh = freshAuthFailureResult(error)
    if (fresh) return fresh
    throw error
  }
}

/** Cancel a PENDING person erasure: MANAGER or ADMIN, FRESH sign-in, a reason, audited. Records already erased stay erased; the merge/unmerge block is released. */
export async function cancelClusterErasureAction(requestId: string, reason: string): Promise<MergeActionResult> {
  try {
    const session = await requireFreshRole(...MERGE_ROLES)
    const result = await cancelClusterErasure(requestId, reason, session.user.id!)
    if (!result.success) return result
    revalidatePath('/sales/contacts')
    return { success: true }
  } catch (error) {
    const fresh = freshAuthFailureResult(error)
    if (fresh) return fresh
    throw error
  }
}

/** Exclude one wrongly included member from a PENDING person erasure before it is resumed: MANAGER or ADMIN, FRESH sign-in, a reason, audited. */
export async function excludeClusterErasureMemberAction(requestId: string, customerId: string, reason: string): Promise<MergeActionResult> {
  try {
    const session = await requireFreshRole(...MERGE_ROLES)
    const result = await excludeClusterErasureMember(requestId, customerId, reason, session.user.id!)
    if (!result.success) return result
    revalidatePath(`/sales/contacts/${customerId}`)
    return { success: true }
  } catch (error) {
    const fresh = freshAuthFailureResult(error)
    if (fresh) return fresh
    throw error
  }
}
