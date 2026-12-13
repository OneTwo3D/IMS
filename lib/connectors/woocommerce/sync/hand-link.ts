import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import type { Prisma } from '@/app/generated/prisma/client'
import { raiseWmsOperatorTask, warehouseOrderRef } from '@/lib/domain/wms/operator-tasks'
import { WC_HAND_LINKED_STATUS_ENTITY_TYPE, WC_HAND_LINKED_STATUS_RECORD_KIND, wcHandLinkedStatusWhere } from '@/lib/domain/sales/wc-sync-row-families'

/**
 * HAND-LINKED ORDERS ARE HANDLED OUTSIDE IMPORT.
 *
 * An order the strict store-credit check refused is made by hand in IMS and then linked to the WooCommerce order (Sync > Exceptions, "Link hand-made
 * order"). The link carries `handLinked = true` (a column: the import rewrites the link's `metadata` on every delivery). From then on the order is
 * entirely the operator's to manage in IMS, so EVERY WooCommerce ingress route asks this question first and does nothing when the answer is yes: no
 * update, no refund replay, no receipt, no store-credit review, no "edited in WooCommerce" exception, no address or note overwrite, no status change,
 * no withdrawal transition, and nothing pushed to the warehouse from the import.
 *
 * The link itself stays so a later delivery finds the order and never creates a second one.
 */
export async function isWcOrderHandLinked(externalOrderId: string | number): Promise<boolean> {
  const link = await db.shoppingOrderLink.findUnique({
    where: { connector_externalOrderId: { connector: 'woocommerce', externalOrderId: String(externalOrderId) } },
    select: { handLinked: true },
  })
  return link?.handLinked === true
}

/** Same question from the IMS side (an outbound write to the storefront order). */
export async function isSalesOrderHandLinked(orderId: string): Promise<boolean> {
  const link = await db.shoppingOrderLink.findFirst({ where: { orderId, connector: 'woocommerce' }, select: { handLinked: true } })
  return link?.handLinked === true
}

/**
 * THE FENCE: the sales orders (of those given) with an OPEN hand-linked status-change row. The push sweep refuses to send such an order to the warehouse until an
 * operator marks the row handled ("held from the warehouse until handled"), whether the cancellation or withdrawal came before or after the link.
 */
export async function openHandLinkedStatusOrderIds(orderIds: string[]): Promise<Set<string>> {
  const unique = [...new Set(orderIds.filter(Boolean))]
  if (unique.length === 0) return new Set()
  const rows = await db.shoppingSyncLog.findMany({ where: { ...wcHandLinkedStatusWhere(), entityId: { in: unique } }, select: { entityId: true } })
  return new Set(rows.map((row) => row.entityId).filter((id): id is string => Boolean(id)))
}

/** The ONE log line a skipped delivery leaves (console only: a busy order must not fill the activity log). */
export function noteHandLinkedSkip(route: string, externalOrderId: string | number): void {
  console.info(`[wc-hand-link] ${route}: WooCommerce order ${externalOrderId} is linked by hand and handled outside import; delivery skipped`)
}

/** Which kind of operator-needing status a WooCommerce status is (cancelled, or one of the two configured withdrawal slugs), or null. */
export async function classifyHandLinkedWooStatus(rawStatus: string | null | undefined): Promise<{ status: string; kind: 'cancelled' | 'withdrawal' | null }> {
  const normalise = (value: string) => value.trim().toLowerCase().replace(/^wc-/, '')
  const status = normalise(String(rawStatus ?? ''))
  if (!status) return { status, kind: null }
  if (status === 'cancelled') return { status, kind: 'cancelled' }
  const { getWithdrawalStatuses } = await import('./withdrawal')
  const { submitted, approved } = await getWithdrawalStatuses()
  return { status, kind: status === normalise(submitted) || status === normalise(approved) ? 'withdrawal' : null }
}

export type HandLinkedStatusKind = 'cancelled' | 'withdrawal' | 'unverified'

/**
 * Is this push link PROOF that nothing was ever sent to the warehouse? Only these shapes are: no link at all, a create that was queued but never dispatched
 * (PENDING_CREATE with no dispatch stamp and no raised call floor), a payload that never built (VALIDATION_FAILED with no remote call), a link cancelled
 * before anything was created, and a HELD link the warehouse never held an order for (cancelledAt set). EVERY OTHER STATE (a create in flight, DEAD_LETTER,
 * AMBIGUOUS_CREATE, PENDING_VERIFY, SYNCED, MERGED, PENDING_CANCEL, a HELD order) may have a live order in the warehouse, and stopping it is a person's job.
 */
function pushLinkProvesNeverSent(link: { state: string; lastAttemptAt: Date | null; dispatchedCallFloor: number; pushedAt: Date | null; externalOrderId: string | null; cancelledAt: Date | null }): boolean {
  const noOrderRecorded = !link.pushedAt && !link.externalOrderId
  switch (link.state) {
    case 'PENDING_CREATE': return !link.lastAttemptAt && link.dispatchedCallFloor === 0 && noOrderRecorded
    case 'VALIDATION_FAILED': return link.dispatchedCallFloor === 0 && noOrderRecorded
    case 'CANCELLED': return noOrderRecorded && link.dispatchedCallFloor === 0
    case 'HELD': return Boolean(link.cancelledAt) && noOrderRecorded && link.dispatchedCallFloor === 0
    default: return false
  }
}

type HandLinkedRowTx = Pick<Prisma.TransactionClient, '$queryRaw' | 'shoppingSyncLog' | 'wmsOperatorTask' | 'wmsOrderPushLink'>

type InWarehouse = { connector: string; externalOrderId: string; externalOrderNumber: string | null; orderNumber: string | null }

/**
 * THE ONE WRITER of the open hand-linked status row (also used inside the link transaction). Takes the order lock, keeps ONE open row per order, never
 * re-raises a status the operator already marked handled (a status that is not a cancel or withdrawal RE-ARMS: see `rearmHandLinkedStatusRows`), and, for an
 * order that may already be in the warehouse, raises the operator task in the SAME transaction (a failure rolls the row back, so it is retried, never half done).
 * Whether the order is in the warehouse is read HERE, with the transaction client, AFTER the order lock: the push claim and the post-create write run under the same
 * lock, so the answer cannot go stale between the read and the row. A same-status redelivery that finds the order now in the warehouse raises the task then.
 * Throws on any failure. Returns true when a new open row was written.
 */
export async function writeHandLinkedStatusRow(tx: HandLinkedRowTx, input: {
  orderId: string
  externalOrderId: string
  label: string
  kind: HandLinkedStatusKind
  status: string
}): Promise<boolean> {
  const { orderId, kind, status, label } = input
  const summaryFor = (inWarehouse: InWarehouse | null) => kind === 'cancelled'
    ? `${label} was cancelled in WooCommerce, but this order is linked by hand and IMS did not cancel it. ${inWarehouse ? 'It is ALREADY IN THE WAREHOUSE: stop it in the warehouse system, then cancel the order here if it must not ship, then mark this row handled.' : 'It is held from the warehouse until handled: check with the customer, cancel the order here if it must not ship, then mark this row handled.'}`
    : kind === 'withdrawal'
      ? `${label} reports a right-of-withdrawal request ("${status}"), but this order is linked by hand and IMS did not cancel it. ${inWarehouse ? 'It is ALREADY IN THE WAREHOUSE: stop it in the warehouse system if it must not ship, then mark this row handled.' : 'It is held from the warehouse until handled: decide here whether it must not ship, then mark this row handled.'}`
      : `The WooCommerce status of ${label} could not be verified when this order was linked, so the order is held from the warehouse. Check the order in WooCommerce (a cancellation or withdrawal means it must not ship), then mark this row handled.`
  const fingerprint = JSON.stringify([kind, status])
  const rowWhere = {
    connector: 'woocommerce', direction: 'FROM_CONNECTOR' as const, entityType: WC_HAND_LINKED_STATUS_ENTITY_TYPE,
    recordKind: WC_HAND_LINKED_STATUS_RECORD_KIND, entityId: orderId,
  }
  await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${orderId} FOR UPDATE`
  const inWarehouse = await readInWarehouse(orderId, tx)
  const summary = summaryFor(inWarehouse)
  const raiseTask = async (w: InWarehouse) => {
    const ref = w.orderNumber ?? orderId
    await raiseWmsOperatorTask(tx, {
      connector: w.connector, orderId, externalOrderId: w.externalOrderId, reason: 'HAND_LINKED_WC_CANCEL',
      queryText: `IMS order ${ref} is linked by hand to WooCommerce order ${input.externalOrderId}, which the customer ${kind === 'cancelled' ? 'CANCELLED' : 'asked to WITHDRAW'} in WooCommerce. IMS did not cancel the order or warehouse order ${warehouseOrderRef(w.externalOrderNumber, w.externalOrderId)}. Please stop it in the warehouse system before despatch if it has not shipped, then mark the exception row handled in IMS.`,
      dedupeBasis: `hand-linked-status:${fingerprint}:${new Date().toISOString()}`,
      payload: { orderNumber: w.orderNumber, externalOrderNumber: w.externalOrderNumber },
    })
  }
  const open = await tx.shoppingSyncLog.findFirst({ where: { ...rowWhere, status: 'QUARANTINED' as const }, select: { id: true, payload: true } })
  if (open && (open.payload as { fingerprint?: string } | null)?.fingerprint === fingerprint) {
    // The same status again. If the order was NOT known to be in the warehouse when the row was written but is now (a create that was in flight, a row moved by
    // the migration with no warehouse state), the warehouse task is raised now, once, and the row records it.
    const openPayload = (open.payload ?? {}) as Record<string, unknown>
    if (inWarehouse && kind !== 'unverified' && openPayload.inWarehouse !== true) {
      await raiseTask(inWarehouse)
      await tx.shoppingSyncLog.update({ where: { id: open.id }, data: { createdAt: new Date(), errorMessage: summary, payload: { ...openPayload, differences: [summary], inWarehouse: true } as Prisma.InputJsonValue } })
      return false
    }
    await tx.shoppingSyncLog.update({ where: { id: open.id }, data: { createdAt: new Date() } })
    return false
  }
  // The operator already marked THIS status handled and nothing else has been delivered since (any other status deletes the handled row, see
  // `rearmHandLinkedStatusRows`): a redelivery with the same status is not a new event.
  const handled = await tx.shoppingSyncLog.findFirst({ where: { ...rowWhere, status: 'SYNCED' as const }, select: { payload: true } })
  if (handled && (handled.payload as { fingerprint?: string } | null)?.fingerprint === fingerprint) return false
  await tx.shoppingSyncLog.deleteMany({ where: { ...rowWhere, status: { in: ['QUARANTINED' as const, 'SYNCED' as const] } } })
  await tx.shoppingSyncLog.create({
    data: {
      connector: 'woocommerce', direction: 'FROM_CONNECTOR', status: 'QUARANTINED', entityType: WC_HAND_LINKED_STATUS_ENTITY_TYPE,
      recordKind: WC_HAND_LINKED_STATUS_RECORD_KIND, entityId: orderId, externalId: input.externalOrderId, errorMessage: summary,
      payload: { fingerprint, kind, differences: [summary], handLinkedStatus: status, inWarehouse: inWarehouse !== null },
    },
  })
  if (inWarehouse && kind !== 'unverified') await raiseTask(inWarehouse)
  return true
}

/** The live read proved a normal status: a link-time "not verified" hold is no longer needed (a real cancel/withdrawal row is left for an operator). */
export async function clearUnverifiedHandLinkedStatusRow(orderId: string): Promise<void> {
  await db.shoppingSyncLog.deleteMany({ where: { ...wcHandLinkedStatusWhere(), entityId: orderId, payload: { path: ['kind'], equals: 'unverified' } } })
}

/** A hand-linked order's WooCommerce status that is NOT a cancel or withdrawal re-arms it: the operator's earlier "handled" no longer covers a later cancel. */
async function rearmHandLinkedStatusRows(orderId: string): Promise<void> {
  await db.shoppingSyncLog.deleteMany({
    where: { connector: 'woocommerce', direction: 'FROM_CONNECTOR', entityType: WC_HAND_LINKED_STATUS_ENTITY_TYPE, recordKind: WC_HAND_LINKED_STATUS_RECORD_KIND, entityId: orderId, status: 'SYNCED' },
  })
}

export async function readInWarehouse(orderId: string, client: Pick<Prisma.TransactionClient, 'wmsOrderPushLink'> = db): Promise<InWarehouse | null> {
  const link = await client.wmsOrderPushLink.findUnique({
    where: { orderId },
    select: { connector: true, externalOrderId: true, externalOrderNumber: true, state: true, lastAttemptAt: true, dispatchedCallFloor: true, pushedAt: true, cancelledAt: true, order: { select: { orderNumber: true } } },
  })
  if (!link || pushLinkProvesNeverSent(link)) return null
  return { connector: link.connector, externalOrderId: link.externalOrderId ?? orderId, externalOrderNumber: link.externalOrderNumber ?? null, orderNumber: link.order.orderNumber ?? null }
}

/**
 * A WooCommerce CANCELLATION OR WITHDRAWAL ON A HAND-LINKED ORDER IS NEVER APPLIED, NEVER SILENT, AND NEVER LOST.
 *
 * The order is the operator's to manage, so the import must not cancel it or put it on a withdrawal hold. But the customer's cancellation or withdrawal is still
 * a fact the operator has to act on (the goods may be about to ship), so it is surfaced as ONE open row per order under Sync > Exceptions (its own section, with a
 * Mark handled action) plus a WARNING in the order's activity, and that open row HOLDS the order from the warehouse push until it is marked handled. For an order
 * already in the warehouse an operator task is raised too (IMS never cancels the warehouse order itself).
 *
 * FAILS CLOSED: this function THROWS when the row cannot be written, so the delivery that brought the status is retried (the webhook answers an error and
 * WooCommerce redelivers) instead of being acknowledged with nothing recorded. Idempotent: the same status on a redelivery only refreshes the row.
 * Returns true when the status is one that needs the operator.
 */
export async function surfaceHandLinkedWooStatusChange(wcOrder: { id: number | string; number?: string | null; status?: string | null }): Promise<boolean> {
  const status = String(wcOrder.status ?? '').trim().toLowerCase().replace(/^wc-/, '')
  if (!status) return false
  const link = await db.shoppingOrderLink.findUnique({
    where: { connector_externalOrderId: { connector: 'woocommerce', externalOrderId: String(wcOrder.id) } },
    select: { orderId: true, handLinked: true },
  })
  if (!link?.orderId || !link.handLinked) return false
  const orderId = link.orderId
  const { kind } = await classifyHandLinkedWooStatus(status)
  if (!kind) {
    // A delivery carrying an ordinary status is as much proof as the link-time live read: it re-arms handled rows AND clears a "not verified" hold.
    await rearmHandLinkedStatusRows(orderId)
    await clearUnverifiedHandLinkedStatusRow(orderId)
    return false
  }
  const label = wcOrder.number ? `WooCommerce order ${wcOrder.number}` : `WooCommerce order ${wcOrder.id}`
  const kindValue = kind
  const created = await db.$transaction(
    (tx) => writeHandLinkedStatusRow(tx, { orderId, externalOrderId: String(wcOrder.id), label, kind: kindValue, status }),
    { maxWait: 15_000, timeout: 20_000 },
  )
  if (created) {
    await logActivity({
      entityType: 'SALES_ORDER', entityId: orderId, action: 'wc_hand_linked_order_status_change', tag: 'sync', level: 'WARNING',
      description: `${label} is ${kind === 'cancelled' ? 'cancelled' : `in a withdrawal status ("${status}")`} in WooCommerce. This order is linked by hand and IMS did not cancel it; it is held from the warehouse until you mark the exception handled (listed under Sync > Exceptions)`,
      metadata: { connector: 'woocommerce', externalOrderId: String(wcOrder.id), status },
      resolveUser: false,
    }).catch(() => undefined)
  }
  return true
}
