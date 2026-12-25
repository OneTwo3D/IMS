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

/** The time WooCommerce says the order was last modified (GMT), or null when the delivery carries none. */
function wooModifiedAt(wcOrder: { date_modified_gmt?: string | null; date_modified?: string | null }): Date | null {
  const gmt = wcOrder.date_modified_gmt
  if (gmt) { const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(gmt) ? gmt : `${gmt}Z`); if (!Number.isNaN(d.getTime())) return d }
  return null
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

/** `idKnown` is false when the push link records no warehouse order id yet (a create in flight): `externalOrderId` is then only the IMS order id, as a placeholder. */
type InWarehouse = { connector: string; externalOrderId: string; idKnown: boolean; externalOrderNumber: string | null; orderNumber: string | null; state: string }

type OpenRowPayload = { fingerprint?: string; kind?: string; handLinkedStatus?: string; inWarehouse?: boolean; label?: string; differences?: string[] }

function summaryFor(kind: HandLinkedStatusKind, label: string, status: string, inWarehouse: InWarehouse | null): string {
  return kind === 'cancelled'
    ? `${label} was cancelled in WooCommerce, but this order is linked by hand and IMS did not cancel it. ${inWarehouse ? 'It is ALREADY IN THE WAREHOUSE: stop it in the warehouse system, then cancel the order here if it must not ship, then mark this row handled.' : 'It is held from the warehouse until handled: check with the customer, cancel the order here if it must not ship, then mark this row handled.'}`
    : kind === 'withdrawal'
      ? `${label} reports a right-of-withdrawal request ("${status}"), but this order is linked by hand and IMS did not cancel it. ${inWarehouse ? 'It is ALREADY IN THE WAREHOUSE: stop it in the warehouse system if it must not ship, then mark this row handled.' : 'It is held from the warehouse until handled: decide here whether it must not ship, then mark this row handled.'}`
      : inWarehouse
        ? `The WooCommerce status of ${label} could not be verified when this order was linked, and the order is IN THE WAREHOUSE (status not verified). Check the order in WooCommerce: a cancellation or withdrawal means it must be stopped in the warehouse system and must not ship. Then mark this row handled.`
        : `The WooCommerce status of ${label} could not be verified when this order was linked, so the order is held from the warehouse. Check the order in WooCommerce (a cancellation or withdrawal means it must not ship), then mark this row handled.`
}

function taskQueryFor(kind: HandLinkedStatusKind, wcOrderId: string, w: InWarehouse, orderId: string, alreadyHandled = false): string {
  const ref = w.orderNumber ?? orderId
  const what = kind === 'cancelled' ? 'CANCELLED' : kind === 'withdrawal' ? 'asked to WITHDRAW' : 'may have CANCELLED or asked to WITHDRAW (the WooCommerce status could not be verified when the order was linked)'
  const which = w.idKnown
    ? `IMS did not cancel the order or warehouse order ${warehouseOrderRef(w.externalOrderNumber, w.externalOrderId)}.`
    : w.state === 'DEAD_LETTER'
      ? `IMS did not cancel the order. The warehouse create for it failed after calls whose outcome IMS never saw, so a warehouse order may exist and its id is not recorded: search the warehouse system by the order reference ${ref}.`
      : `IMS did not cancel the order. A warehouse order may already exist for it (its warehouse order id was not yet known when this was raised): search the warehouse system by the order reference ${ref}.`
  const lead = kind === 'unverified' ? `IMS order ${ref} is linked by hand to WooCommerce order ${wcOrderId}, which ${what}.` : `IMS order ${ref} is linked by hand to WooCommerce order ${wcOrderId}, which the customer ${what} in WooCommerce.`
  const first = kind === 'unverified' ? 'Check the order in WooCommerce first; if it is cancelled or withdrawn, please stop it in the warehouse system before despatch if it has not shipped' : 'Please stop it in the warehouse system before despatch if it has not shipped'
  const handled = alreadyHandled ? ' The exception row was marked handled while the order was not in the warehouse, so that decision no longer holds: check it again.' : ''
  return `${lead} ${which} ${first}, then mark the exception row handled in IMS.${handled}`
}

/** Raise the warehouse task for an open row (the caller holds the order lock). Returns true when a new task was written. */
async function raiseHandLinkedTask(tx: HandLinkedRowTx, input: { orderId: string; wcOrderId: string; kind: HandLinkedStatusKind; fingerprint: string; alreadyHandled?: boolean }, w: InWarehouse): Promise<boolean> {
  return raiseWmsOperatorTask(tx, {
    connector: w.connector, orderId: input.orderId, externalOrderId: w.externalOrderId, reason: 'HAND_LINKED_WC_CANCEL',
    queryText: taskQueryFor(input.kind, input.wcOrderId, w, input.orderId, input.alreadyHandled),
    dedupeBasis: `hand-linked-status:${input.fingerprint}:${new Date().toISOString()}`,
    payload: { orderNumber: w.orderNumber, externalOrderNumber: w.externalOrderNumber, handLinked: { kind: input.kind, wcOrderId: input.wcOrderId, fingerprint: input.fingerprint, warehouseIdUnknown: !w.idKnown, ...(input.alreadyHandled ? { alreadyHandled: true } : {}) } },
  })
}

/**
 * A task raised while the create was in flight names only the IMS order id (the warehouse id did not exist yet). Once the push link records the real id, the open
 * task is pointed at it and re-worded. Runs under the order lock; a no-op when nothing is waiting.
 */
async function healUnknownWarehouseIdTasks(tx: HandLinkedRowTx, orderId: string, w: InWarehouse): Promise<void> {
  if (!w.idKnown) return
  const waiting = await tx.wmsOperatorTask.findMany({
    where: { orderId, reason: 'HAND_LINKED_WC_CANCEL', status: 'OPEN', externalOrderId: orderId, payload: { path: ['handLinked', 'warehouseIdUnknown'], equals: true } },
    select: { id: true, payload: true },
  })
  for (const task of waiting) {
    const info = ((task.payload ?? {}) as { handLinked?: { kind?: string; wcOrderId?: string; fingerprint?: string; alreadyHandled?: boolean } }).handLinked
    if (!info?.wcOrderId || (info.kind !== 'cancelled' && info.kind !== 'withdrawal' && info.kind !== 'unverified')) continue
    // The real-id task may already exist (the unique key): leave this one as it is rather than collide (a failed statement would abort the transaction).
    const target = await tx.wmsOperatorTask.findFirst({ where: { orderId, reason: 'HAND_LINKED_WC_CANCEL', externalOrderId: w.externalOrderId, status: 'OPEN' }, select: { id: true } })
    if (target) continue
    await tx.wmsOperatorTask.update({
      where: { id: task.id },
      data: {
        externalOrderId: w.externalOrderId,
        queryText: taskQueryFor(info.kind, info.wcOrderId, w, orderId, info.alreadyHandled === true),
        payload: { ...((task.payload ?? {}) as object), externalOrderNumber: w.externalOrderNumber, handLinked: { ...info, warehouseIdUnknown: false } } as Prisma.InputJsonValue,
      },
    })
  }
}

/** What writing the row did: a new open row, and/or a warehouse task raised. */
export type HandLinkedWriteOutcome = { created: boolean; raised: boolean }

/**
 * THE ONE WRITER of the open hand-linked status row (also used inside the link transaction). Takes the order lock, keeps ONE open row per order, never
 * re-raises a status the operator already marked handled (a status that is not a cancel or withdrawal RE-ARMS: see `rearmHandLinkedStatusRows`), and, for an
 * order that may already be in the warehouse, raises the operator task in the SAME transaction (a failure rolls the row back, so it is retried, never half done).
 * Whether the order is in the warehouse is read HERE, with the transaction client, AFTER the order lock: the push claim and the post-create write run under the same
 * lock, so the answer cannot go stale between the read and the row. A same-status redelivery that finds the order now in the warehouse raises the task then.
 * Throws on any failure. `keepCreatedAt` leaves the arrival time of an existing row alone (the backfill and the bridge adoption re-surface a row; they are not a new delivery).
 */
export async function writeHandLinkedStatusRowOutcome(tx: HandLinkedRowTx, input: {
  orderId: string
  externalOrderId: string
  label: string
  kind: HandLinkedStatusKind
  status: string
  keepCreatedAt?: boolean
  /** The legacy-bridge adoption only: a "not verified" hold of an order that is now in the warehouse also raises the check-it task (link-time writes never do). */
  raiseForUnverified?: boolean
}): Promise<HandLinkedWriteOutcome> {
  const { orderId, kind, status, label } = input
  const fingerprint = JSON.stringify([kind, status])
  const rowWhere = {
    connector: 'woocommerce', direction: 'FROM_CONNECTOR' as const, entityType: WC_HAND_LINKED_STATUS_ENTITY_TYPE,
    recordKind: WC_HAND_LINKED_STATUS_RECORD_KIND, entityId: orderId,
  }
  await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${orderId} FOR UPDATE`
  const inWarehouse = await readInWarehouse(orderId, tx)
  const summary = summaryFor(kind, label, status, inWarehouse)
  const touch = input.keepCreatedAt ? {} : { createdAt: new Date() }
  const wantsTask = kind !== 'unverified' || input.raiseForUnverified === true
  const open = await tx.shoppingSyncLog.findFirst({ where: { ...rowWhere, status: 'QUARANTINED' as const }, select: { id: true, payload: true, createdAt: true } })
  if (open && (open.payload as { fingerprint?: string } | null)?.fingerprint === fingerprint) {
    // The same status again. If the order was NOT known to be in the warehouse when the row was written but is now (a create that was in flight, a row moved by
    // the migration with no warehouse state, an order the legacy bridge adopted), the warehouse task is raised now, once, and the row records it.
    const openPayload = (open.payload ?? {}) as Record<string, unknown>
    if (inWarehouse) await healUnknownWarehouseIdTasks(tx, orderId, inWarehouse)
    // A link-time "not verified" hold of an order that was ALREADY in the warehouse is written as in-the-warehouse with no task (link-time writes never raise
    // it); the bridge adoption and the post-link live read re-surface it here, so the check-it task is raised once (an open task for the order stops a second).
    const unverifiedWithoutTask = kind === 'unverified' && openPayload.inWarehouse === true
      && !(await tx.wmsOperatorTask.findFirst({ where: { orderId, reason: 'HAND_LINKED_WC_CANCEL', status: 'OPEN' }, select: { id: true } }))
    if (inWarehouse && wantsTask && (openPayload.inWarehouse !== true || unverifiedWithoutTask)) {
      const raised = await raiseHandLinkedTask(tx, { orderId, wcOrderId: input.externalOrderId, kind, fingerprint }, inWarehouse)
      await tx.shoppingSyncLog.update({ where: { id: open.id }, data: { ...touch, errorMessage: summary, payload: { ...openPayload, differences: [summary], inWarehouse: true, label } as Prisma.InputJsonValue } })
      return { created: false, raised }
    }
    if (!input.keepCreatedAt) await tx.shoppingSyncLog.update({ where: { id: open.id }, data: touch })
    return { created: false, raised: false }
  }
  // The operator already marked THIS status handled and nothing else has been delivered since (any other status deletes the handled row, see
  // `rearmHandLinkedStatusRows`): a redelivery with the same status is not a new event.
  const handled = await tx.shoppingSyncLog.findFirst({ where: { ...rowWhere, status: 'SYNCED' as const }, select: { payload: true } })
  if (handled && (handled.payload as { fingerprint?: string } | null)?.fingerprint === fingerprint) return { created: false, raised: false }
  await tx.shoppingSyncLog.deleteMany({ where: { ...rowWhere, status: { in: ['QUARANTINED' as const, 'SYNCED' as const] } } })
  await tx.shoppingSyncLog.create({
    data: {
      // A re-surface (the backfill, the bridge adoption) is not a new delivery: the row it replaces keeps its arrival time.
      ...(input.keepCreatedAt && open ? { createdAt: open.createdAt } : {}),
      connector: 'woocommerce', direction: 'FROM_CONNECTOR', status: 'QUARANTINED', entityType: WC_HAND_LINKED_STATUS_ENTITY_TYPE,
      recordKind: WC_HAND_LINKED_STATUS_RECORD_KIND, entityId: orderId, externalId: input.externalOrderId, errorMessage: summary,
      payload: { fingerprint, kind, differences: [summary], handLinkedStatus: status, inWarehouse: inWarehouse !== null, label },
    },
  })
  let raised = false
  if (inWarehouse && wantsTask) raised = await raiseHandLinkedTask(tx, { orderId, wcOrderId: input.externalOrderId, kind, fingerprint }, inWarehouse)
  return { created: true, raised }
}

/** Returns true when a new open row was written. */
export async function writeHandLinkedStatusRow(tx: HandLinkedRowTx, input: Parameters<typeof writeHandLinkedStatusRowOutcome>[1]): Promise<boolean> {
  return (await writeHandLinkedStatusRowOutcome(tx, input)).created
}

/**
 * A PUSH LINK THAT APPEARS WITHOUT THE CREATE CLAIM (the legacy-bridge adoption of a warehouse order) must not leave a hand-linked hold unannounced: the row was
 * written while no link existed ("held from the warehouse"), and WooCommerce does not redeliver an unchanged status. Call this INSIDE the transaction that wrote
 * the link, under the order lock. It re-reads the row and, now that the order is in the warehouse, raises the task with the real warehouse order id:
 *  - an OPEN cancel/withdrawal row: the task is raised and the row rewritten to "in the warehouse";
 *  - an OPEN "not verified" row: the row is rewritten to "in the warehouse, status not verified: check it" and a check-it task is raised;
 *  - a row the operator already marked HANDLED while the order was not in the warehouse: the task is raised too (that decision was taken on a premise that is no
 *    longer true) and the row records it, so it is raised once.
 * A link the warehouse has already cancelled (state CANCELLED) is not "in the warehouse": nothing to stop, nothing raised. Returns true when a task was raised.
 * Never touches the row's arrival time.
 */
export async function resurfaceHandLinkedHoldAfterLinkWrite(tx: HandLinkedRowTx, orderId: string): Promise<boolean> {
  const rowWhere = { ...wcHandLinkedStatusWhere(), entityId: orderId }
  const open = await tx.shoppingSyncLog.findFirst({ where: rowWhere, select: { externalId: true, errorMessage: true, payload: true } })
  if (open?.externalId) {
    const payload = (open.payload ?? {}) as OpenRowPayload
    if (payload.kind !== 'cancelled' && payload.kind !== 'withdrawal' && payload.kind !== 'unverified') return false
    const kind = payload.kind as HandLinkedStatusKind
    const message = open.errorMessage ?? ''
    const label = payload.label ?? /^(.*?) (?:was cancelled in WooCommerce|reports a right-of-withdrawal)/.exec(message)?.[1] ?? /^The WooCommerce status of (.*?) could not be verified/.exec(message)?.[1] ?? `WooCommerce order ${open.externalId}`
    const out = await writeHandLinkedStatusRowOutcome(tx, { orderId, externalOrderId: open.externalId, label, kind, status: payload.handLinkedStatus ?? kind, keepCreatedAt: true, raiseForUnverified: true })
    return out.raised
  }
  const handled = await tx.shoppingSyncLog.findFirst({ where: { ...rowWhere, status: 'SYNCED' as const }, select: { id: true, externalId: true, payload: true } })
  if (!handled?.externalId) return false
  const handledPayload = (handled.payload ?? {}) as OpenRowPayload
  if ((handledPayload.kind !== 'cancelled' && handledPayload.kind !== 'withdrawal') || handledPayload.inWarehouse === true || !handledPayload.fingerprint) return false
  await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${orderId} FOR UPDATE`
  const inWarehouse = await readInWarehouse(orderId, tx)
  if (!inWarehouse) return false
  const raised = await raiseHandLinkedTask(tx, { orderId, wcOrderId: handled.externalId, kind: handledPayload.kind, fingerprint: handledPayload.fingerprint, alreadyHandled: true }, inWarehouse)
  await tx.shoppingSyncLog.update({ where: { id: handled.id }, data: { payload: { ...(handled.payload as object), inWarehouse: true } as Prisma.InputJsonValue } })
  return raised
}

/**
 * Called by the push sweep right after it records the real warehouse order id on a link (its own transaction, after the link write: a failure here must never
 * undo a recorded create, so it is best effort and the caller ignores an error). Under the order lock it points any task raised while the id was unknown at the
 * real id. A no-op for an order with no such task.
 */
export async function healHandLinkedWarehouseIdTasks(orderId: string, options: { freshlyLinked?: boolean } = {}): Promise<void> {
  // Cheap unlocked pre-check: nearly every order is not hand-linked, and those must not queue on the order lock (a stall of up to the transaction timeout).
  // The check must NOT be "a placeholder task exists": the raiser (writeHandLinkedStatusRowOutcome) may be mid-transaction under the order lock, writing a placeholder
  // task that is not committed yet, and this pre-check would then miss it. What is already committed before ANY raise is the hand-link itself (a task is only ever
  // raised for a hand-linked storefront order), so that is what is tested; the locked transaction below then waits for a raiser in flight and sees its committed task.
  // freshlyLinked: the caller is the hand-link action, AFTER its link transaction committed. The link is then certainly there, so testing for it proves nothing and
  // would queue every link on the order lock; the committed task is the real question. That pre-check is sound here (unlike in the push sweep): every task the link
  // transaction raised is committed together with the link.
  const candidate = (options.freshlyLinked ? null : await db.shoppingOrderLink.findFirst({ where: { orderId, handLinked: true }, select: { id: true } }))
    ?? await db.wmsOperatorTask.findFirst({
      where: { orderId, reason: 'HAND_LINKED_WC_CANCEL', status: 'OPEN', externalOrderId: orderId, payload: { path: ['handLinked', 'warehouseIdUnknown'], equals: true } },
      select: { id: true },
    })
  if (!candidate) return
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${orderId} FOR UPDATE`
    const inWarehouse = await readInWarehouse(orderId, tx)
    if (inWarehouse) await healUnknownWarehouseIdTasks(tx, orderId, inWarehouse)
  }, { maxWait: 15_000, timeout: 20_000 })
}

/**
 * After a hand-link commits and the live status read has run: a "not verified" hold that is still standing on an order that is ALREADY in the warehouse gets its
 * check-it task now (the link transaction itself never raises it). No-op when the hold is gone, the order is not in the warehouse, or a task is already open.
 * Best effort, in its own transaction; the caller ignores an error (the hold row is already in place).
 */
export async function raiseTaskForStandingUnverifiedHold(orderId: string): Promise<boolean> {
  const standing = await db.shoppingSyncLog.findFirst({ where: { ...wcHandLinkedStatusWhere(), entityId: orderId, payload: { path: ['kind'], equals: 'unverified' } }, select: { id: true } })
  if (!standing) return false
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${orderId} FOR UPDATE`
    return resurfaceHandLinkedHoldAfterLinkWrite(tx, orderId)
  }, { maxWait: 15_000, timeout: 20_000 })
}

/** WooCommerce statuses that prove nothing about a cancellation: never clear a "not verified" hold. */
const NON_CLEARING_STATUSES = new Set(['refunded', 'failed', 'trash', 'checkout-draft', 'auto-draft'])

/**
 * Clear a link-time "not verified" hold. Only on proof: an ordinary status that is not refunded/failed/trash, taken under the order lock, and either the explicit
 * live read (`live`) or a delivery whose modified time is NEWER than the hold (a stale or out-of-order delivery, or one with no modified time, clears nothing).
 * Leaves an activity entry. A real cancel/withdrawal row is never touched here. Returns true when a hold was cleared.
 */
export async function clearUnverifiedHandLinkedStatusRow(orderId: string, proof: { status: string; live?: boolean; modifiedAt?: Date | null }): Promise<boolean> {
  const status = proof.status.trim().toLowerCase().replace(/^wc-/, '')
  if (!status || NON_CLEARING_STATUSES.has(status)) return false
  const cleared = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${orderId} FOR UPDATE`
    const row = await tx.shoppingSyncLog.findFirst({ where: { ...wcHandLinkedStatusWhere(), entityId: orderId, payload: { path: ['kind'], equals: 'unverified' } }, select: { id: true, createdAt: true } })
    if (!row) return false
    if (!proof.live && !(proof.modifiedAt && proof.modifiedAt.getTime() > row.createdAt.getTime())) return false
    await tx.shoppingSyncLog.delete({ where: { id: row.id } })
    return true
  }, { maxWait: 15_000, timeout: 20_000 })
  if (cleared) {
    await logActivity({
      entityType: 'SALES_ORDER', entityId: orderId, action: 'wc_hand_linked_unverified_hold_cleared', tag: 'sync', level: 'INFO',
      description: `The "WooCommerce status not verified" hold on this hand-linked order was cleared automatically: ${proof.live ? 'the live WooCommerce status' : 'a newer WooCommerce delivery'} reads "${status}"`,
      metadata: { connector: 'woocommerce', status, source: proof.live ? 'live-read' : 'delivery' },
      resolveUser: false,
    }).catch(() => undefined)
  }
  return cleared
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
  // A link whose warehouse order is CANCELLED has nothing left to stop (the legacy bridge writes such links).
  if (!link || pushLinkProvesNeverSent(link) || link.state === 'CANCELLED') return null
  return { state: link.state, connector: link.connector, externalOrderId: link.externalOrderId ?? orderId, idKnown: Boolean(link.externalOrderId), externalOrderNumber: link.externalOrderNumber ?? null, orderNumber: link.order.orderNumber ?? null }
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
export async function surfaceHandLinkedWooStatusChange(wcOrder: { id: number | string; number?: string | null; status?: string | null; date_modified_gmt?: string | null; date_modified?: string | null }): Promise<boolean> {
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
    // A delivery carrying an ordinary status re-arms handled rows. It clears a "not verified" hold only when it is provably newer than the hold (see `clearUnverifiedHandLinkedStatusRow`).
    await rearmHandLinkedStatusRows(orderId)
    await clearUnverifiedHandLinkedStatusRow(orderId, { status, modifiedAt: wooModifiedAt(wcOrder) })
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
