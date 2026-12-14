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
import { clusterForErasure } from '@/lib/domain/crm/cluster-resolver'
import { CLUSTER_CHANGED_ERROR, CLUSTER_TOO_LARGE_ERROR } from './cluster-erasure'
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
    case 'held': return `The storefront erasure request was not sent: ${outcome.notice} Nothing was erased in IMS.`
    case 'incomplete': return 'The storefront has not finished erasing this person yet. Nothing was erased in IMS; click Anonymise again in a minute (it continues safely).'
    case 'not_configured': return `${outcome.error} Nothing was erased in IMS.`
    case 'failed': return outcome.error
  }
}

export async function runStorefrontErasureStep(customerId: string, expectedMemberIds: ReadonlyArray<string>, userId: string | null): Promise<StorefrontStepResult> {
  if (!(await isWooErasureRequestEnabled())) return { ok: true, mode: 'off', requestIds: [], replayed: 0 }

  // The list the operator saw must still be the person's cluster (unless an erasure of this person is already open: that one resumes from its own saved list).
  const open = await db.customerClusterErasure.findFirst({ where: { status: 'PENDING', memberIds: { has: customerId } }, select: { id: true } })
  if (!open) {
    const cluster = await clusterForErasure(db, customerId)
    if (cluster.truncated) return { ok: false, error: CLUSTER_TOO_LARGE_ERROR }
    if ([...expectedMemberIds].sort().join('|') !== cluster.ids.join('|')) return { ok: false, error: CLUSTER_CHANGED_ERROR }
  }

  const members = await db.customer.findMany({
    where: { id: { in: [...expectedMemberIds] }, gdprAnonymisedAt: null },
    select: { id: true, email: true, _count: { select: { shoppingLinks: { where: { connector: CONNECTOR } } } } },
  })
  const withOrders = await db.shoppingOrderLink.findMany({ where: { connector: CONNECTOR, order: { customerId: { in: members.map((m) => m.id) } } }, select: { order: { select: { customerId: true } } }, distinct: ['orderId'] })
  const hasOrders = new Set(withOrders.map((o) => o.order.customerId))

  const requestIds: number[] = []
  let replayed = 0
  let asked = 0
  for (const m of members) {
    const linked = m._count.shoppingLinks > 0 || hasOrders.has(m.id)
    const email = (m.email ?? '').trim()
    if (!linked || !email || isPlaceholderEmail(email)) {
      await audit({ memberId: m.id, outcome: 'local-only' }, userId)
      continue
    }
    asked += 1
    // The producer-side hold first (a shadow is recorded and nothing is sent), then the egress barrier inside requestWooErasure.
    const shadow = await wooErasureRequestShadow(m.id)
    const outcome: WooErasureOutcome = shadow ? { status: 'held', notice: shadow.notice } : await requestWooErasure(email)
    if (outcome.status === 'completed') {
      requestIds.push(outcome.requestId)
      if (outcome.replayed) replayed += 1
      await audit({ memberId: m.id, outcome: 'completed', requestId: outcome.requestId, replayed: outcome.replayed }, userId)
      continue
    }
    await audit({ memberId: m.id, outcome: outcome.status, requestId: 'requestId' in outcome ? outcome.requestId : null, httpStatus: outcome.status === 'failed' ? outcome.httpStatus : undefined }, userId)
    return { ok: false, error: failureText(outcome) }
  }
  return { ok: true, mode: asked > 0 ? 'storefront' : 'local-only', requestIds, replayed }
}
