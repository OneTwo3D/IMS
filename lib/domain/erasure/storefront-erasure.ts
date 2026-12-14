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
import { CLUSTER_CHANGED_ERROR, CLUSTER_TOO_LARGE_ERROR, currentErasureCluster } from './cluster-erasure'
import { STOREFRONT_ERASURE_REQUEST_ACTION } from './erasure-record'
import { isPlaceholderEmail } from '@/lib/connectors/woocommerce/sync/anonymisation'
import { wooErasureRequestShadow } from '@/lib/connectors/woocommerce/operator-action-seam'
import { isWooErasureRequestEnabled, requestWooErasure, type WooErasureOutcome } from '@/lib/connectors/woocommerce/erasure-request'

const CONNECTOR = 'woocommerce'

export type StorefrontStepResult =
  | { ok: true; mode: 'off' | 'local-only' | 'storefront'; requestIds: number[]; replayed: number }
  | { ok: false; error: string }

type Audit = { memberId: string; outcome: WooErasureOutcome['status'] | 'local-only'; requestId?: number | null; replayed?: boolean; httpStatus?: number }

async function audit(a: Audit, userId: string | null): Promise<void> {
  await logActivity({
    entityType: 'CUSTOMER',
    entityId: a.memberId,
    tag: 'sales',
    level: a.outcome === 'completed' || a.outcome === 'local-only' ? 'INFO' : 'WARNING',
    action: STOREFRONT_ERASURE_REQUEST_ACTION,
    description: 'Anonymise: storefront erasure request (see metadata for the request id and outcome)',
    metadata: { outcome: a.outcome, wooRequestId: a.requestId ?? null, replayed: a.replayed ?? false, httpStatus: a.httpStatus ?? null },
    userId,
    resolveUser: false,
  })
}

function failureText(outcome: Exclude<WooErasureOutcome, { status: 'completed' }>): string {
  switch (outcome.status) {
    case 'held': return `The storefront erasure request was not sent: ${outcome.notice}`
    case 'incomplete': return 'The storefront has not finished erasing this person yet. Click Anonymise again in a minute (it continues where it stopped).'
    case 'not_configured': return outcome.error
    case 'failed': return outcome.error
  }
}

export async function runStorefrontErasureStep(customerId: string, expectedMemberIds: ReadonlyArray<string>, userId: string | null): Promise<StorefrontStepResult> {
  if (!(await isWooErasureRequestEnabled())) return { ok: true, mode: 'off', requestIds: [], replayed: 0 }

  // WHO IS ASKED IS DECIDED BY THE SERVER, never by the browser's list. A new erasure: the live cluster, which the operator's list must equal exactly. An erasure of this
  // person already PENDING resumes from its own saved list: that list plus any record that has joined the cluster since, MINUS the records an operator excluded (an excluded
  // record is never erased, so it never gets a storefront request either), live ones only; the operator's list must equal that set.
  const open = await db.customerClusterErasure.findFirst({ where: { status: 'PENDING', memberIds: { has: customerId } }, select: { id: true, memberIds: true, excludedMemberIds: true } })
  const cluster = await currentErasureCluster(customerId)
  if (cluster.truncated) return { ok: false, error: CLUSTER_TOO_LARGE_ERROR }
  const excluded = new Set(open?.excludedMemberIds ?? [])
  const candidateIds = [...new Set([...(open?.memberIds ?? []), ...cluster.ids])].filter((id) => !excluded.has(id))
  const members = await db.customer.findMany({
    where: { id: { in: candidateIds }, gdprAnonymisedAt: null },
    select: { id: true, email: true, _count: { select: { shoppingLinks: { where: { connector: CONNECTOR } } } } },
  })
  if ([...expectedMemberIds].sort().join('|') !== members.map((m) => m.id).sort().join('|')) return { ok: false, error: CLUSTER_CHANGED_ERROR }
  const withOrders = await db.shoppingOrderLink.findMany({ where: { connector: CONNECTOR, order: { customerId: { in: members.map((m) => m.id) } } }, select: { order: { select: { customerId: true } } }, distinct: ['orderId'] })
  const hasOrders = new Set(withOrders.map((o) => o.order.customerId))

  // Decide everything that can be refused BEFORE the first request leaves, so a refusal never follows a storefront erasure.
  for (const m of members) {
    const linked = m._count.shoppingLinks > 0 || hasOrders.has(m.id)
    const email = (m.email ?? '').trim()
    if (linked && (!email || isPlaceholderEmail(email))) {
      return { ok: false, error: 'A record of this person has a storefront account or orders but no usable email address in IMS, so the storefront cannot be asked to erase it. Nothing was erased. That person has to be erased by hand in WP admin (Tools > Erase Personal Data), or the record fixed first.' }
    }
  }

  const requestIds: number[] = []
  let replayed = 0
  let asked = 0
  for (const m of members) {
    const linked = m._count.shoppingLinks > 0 || hasOrders.has(m.id)
    if (!linked) {
      await audit({ memberId: m.id, outcome: 'local-only' }, userId)
      continue
    }
    asked += 1
    // The producer-side hold first (a shadow is recorded and nothing is sent), then the egress barrier inside requestWooErasure.
    const shadow = await wooErasureRequestShadow(m.id)
    const outcome: WooErasureOutcome = shadow ? { status: 'held', notice: shadow.notice } : await requestWooErasure((m.email ?? '').trim())
    if (outcome.status === 'completed') {
      requestIds.push(outcome.requestId)
      if (outcome.replayed) replayed += 1
      await audit({ memberId: m.id, outcome: 'completed', requestId: outcome.requestId, replayed: outcome.replayed }, userId)
      continue
    }
    await audit({ memberId: m.id, outcome: outcome.status, requestId: 'requestId' in outcome ? outcome.requestId : null, httpStatus: outcome.status === 'failed' ? outcome.httpStatus : undefined }, userId)
    const earlier = requestIds.length
    const tail = earlier > 0
      ? ` The storefront already erased ${earlier} earlier record${earlier === 1 ? '' : 's'} of this person; IMS will mirror those orders on its next storefront sync. Nothing else was erased by this click, and clicking Anonymise again continues safely.`
      : ' Nothing was erased in IMS or at the storefront by this click.'
    return { ok: false, error: failureText(outcome) + tail }
  }
  return { ok: true, mode: asked > 0 ? 'storefront' : 'local-only', requestIds, replayed }
}
