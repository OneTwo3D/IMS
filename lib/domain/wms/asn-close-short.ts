import type { Prisma } from '@/app/generated/prisma/client'
import { lockPurchaseOrders, lockWmsAsnMaps } from '@/lib/domain/wms/transfer-asn-lock-order'
import { WMS_INBOUND_EVENT_PROCESSING_STATUS } from '@/lib/domain/wms/inbound-event-status'
import { bookedInDeltaIsActionable, resolveRemoteBookedInQuantity } from '@/lib/domain/wms/asn-reconciliation'
import type { WmsAsnRef } from '@/lib/connectors/wms/types'

/**
 * CLOSE A SHORT-DELIVERED PURCHASE-ORDER ASN (o3d-hqvrp.117).
 *
 * THE PROBLEM. IMS closed an ASN (`closedAt`) in exactly one place: when every line's `lastProcessedReceivedQty`
 * reached `expectedQty`. A supplier that ships less than the ASN expected left the ASN PARTIALLY_BOOKED_IN with
 * `closedAt` null for ever, and every "open ASN" reader then treated the missing units as still inbound: manual
 * receipt of the remainder was refused, a new ASN could not be created (the open one was returned), and align-down
 * for the SKU was held ("Open ASN lines still expect N inbound").
 *
 * WHY A PERSON DECIDES AND NOT THE MINTSOFT STATUS. DISCREPANCY, PARTIALLYBOOKED and BOOKEDIN-PARTIAL all map to
 * PARTIALLY_BOOKED_IN (asn-status.ts), and Mintsoft keeps booking in against an ASN in those statuses: none is a
 * terminal status the warehouse commits to, and Mintsoft has no cancel route. Closing automatically on one of them
 * would drop the later booking of the rest. "This delivery is over" is a business fact only the buyer knows, so it
 * is an operator action.
 *
 * WHAT CLOSING DOES. It sets `closedAt` (status stays PARTIALLY_BOOKED_IN, which is true of the warehouse). Every
 * "open ASN" reader filters on `closedAt IS NULL`, so the remainder is released at once: the PO line's outstanding
 * quantity (`qty - landed`) is unchanged and no longer blocked, so it can be received by hand or put on a new ASN,
 * and align-down stops counting it as pending. Nothing is booked, written off or journalled: what was received stays
 * received.
 *
 * WHAT IT REFUSES. Anything that is not a PARTIALLY_BOOKED_IN purchase-order ASN that is still open; and an ASN with
 * a booked-in event that is not yet processed, because closing under it would drop quantity the warehouse has
 * already booked in. Re-check the ASN first.
 *
 * THE FENCE AGAINST A LATE BOOKING (the close-short race). Three layers, because no single one is enough:
 *   1. Closure and event PROCESSING serialise on the same rows (purchase order, then ASN header, the global order below), and event
 *      INGESTION takes the ASN header FOR SHARE around its insert (`createMintsoftWebhookEventRepository`): an insert either commits
 *      before the close takes the header, so the unprocessed-event count below sees it and refuses, or waits for the close and lands
 *      on an ASN that is already closed.
 *   2. The caller reads the warehouse's CURRENT booked quantities (read-only, before the transaction: no network call inside it) and
 *      this function refuses when the warehouse shows more booked in than IMS has recorded, or when it cannot be read at all. A
 *      booking the warehouse made that no event has delivered yet is invisible to the event count.
 *   3. An event that still arrives for an ASN closed short is not dropped and not applied silently: the booked-in processor parks it
 *      in Sync > Exceptions (REQUIRES_REVIEW) where an operator can approve the receipt.
 *
 * LOCKING: parent (purchase order) -> ASN header, the global order in transfer-asn-lock-order.ts.
 */

export type CloseAsnShortResult =
  | {
      kind: 'closed'
      asnMapId: string
      externalAsnId: string
      purchaseOrderId: string
      /** True when an administrator closed it although the warehouse ASN or an item of it no longer exists. */
      acceptedAbsentRemote: boolean
      shortLines: Array<{ sku: string; sourceLineId: string; expectedQty: number; receivedQty: number; shortQty: number }>
    }
  | { kind: 'refused'; error: string; /** The warehouse ASN or an item of it is definitively gone: an administrator may close anyway. */ warehouseAsnGone?: true }

type CloseShortClient = Prisma.TransactionClient

export async function closeAsnShort(
  tx: CloseShortClient,
  input: {
    connector: string
    externalAsnId: string
    now: Date
    /** The warehouse's current view of this ASN, read (read-only) just before the transaction. */
    remote: RemoteAsnForClose
    /** Administrator override: close although the warehouse ASN or an item of it no longer exists. Never skips a readable quantity that is ahead. */
    acceptAbsentRemote?: boolean
  },
): Promise<CloseAsnShortResult> {
  const found = await tx.wmsAsnMap.findUnique({
    where: { connector_externalAsnId: { connector: input.connector, externalAsnId: input.externalAsnId } },
    select: { id: true, sourceType: true, sourceId: true },
  })
  if (!found) return { kind: 'refused', error: `ASN ${input.externalAsnId} is not known to IMS.` }
  if (found.sourceType !== 'PURCHASE_ORDER') {
    return { kind: 'refused', error: 'Only a purchase-order ASN can be closed short. A transfer ASN is settled on the transfer.' }
  }

  // PARENT first, then the ASN header.
  await lockPurchaseOrders(tx, [found.sourceId])
  await lockWmsAsnMaps(tx, [found.id])

  const asn = await tx.wmsAsnMap.findUnique({
    where: { id: found.id },
    select: {
      id: true,
      status: true,
      closedAt: true,
      lines: {
        select: { sku: true, sourceLineId: true, externalAsnLineId: true, expectedQty: true, lastProcessedReceivedQty: true },
      },
    },
  })
  if (!asn) return { kind: 'refused', error: `ASN ${input.externalAsnId} is not known to IMS.` }
  if (asn.closedAt !== null) return { kind: 'refused', error: `ASN ${input.externalAsnId} is already closed.` }
  if (asn.status !== 'PARTIALLY_BOOKED_IN') {
    return {
      kind: 'refused',
      error: `ASN ${input.externalAsnId} is ${asn.status}. Only a partially booked-in ASN can be closed short.`,
    }
  }

  const unprocessed = await tx.wmsInboundReceiptEvent.count({
    where: {
      connector: input.connector,
      externalAsnId: input.externalAsnId,
      processingStatus: { notIn: [WMS_INBOUND_EVENT_PROCESSING_STATUS.processed, WMS_INBOUND_EVENT_PROCESSING_STATUS.discarded] },
    },
  })
  if (unprocessed > 0) {
    return {
      kind: 'refused',
      error: `ASN ${input.externalAsnId} has ${unprocessed} booked-in event(s) not yet processed. Re-check the ASN and resolve them before closing it short.`,
    }
  }

  const remoteRefusal = assessRemoteBookedAheadOfIms(input.externalAsnId, input.remote, asn.lines, { acceptAbsentRemote: input.acceptAbsentRemote })
  if (remoteRefusal) {
    return { kind: 'refused', error: remoteRefusal.message, ...(remoteRefusal.code === 'absent' ? { warehouseAsnGone: true as const } : {}) }
  }

  const shortLines = asn.lines
    .map((line) => {
      const expectedQty = Number(line.expectedQty)
      const receivedQty = Number(line.lastProcessedReceivedQty)
      return { sku: line.sku, sourceLineId: line.sourceLineId, expectedQty, receivedQty, shortQty: Math.max(0, expectedQty - receivedQty) }
    })
    .filter((line) => line.shortQty > 0)

  // Compare-and-set on the header: closed only if it is still the open, partially booked-in row read above.
  const updated = await tx.wmsAsnMap.updateMany({
    where: { id: asn.id, closedAt: null, status: 'PARTIALLY_BOOKED_IN' },
    data: { closedAt: input.now, sloAlertedAt: null },
  })
  if (updated.count !== 1) return { kind: 'refused', error: `ASN ${input.externalAsnId} changed while it was being closed. Try again.` }

  return {
    kind: 'closed',
    asnMapId: asn.id,
    externalAsnId: input.externalAsnId,
    purchaseOrderId: found.sourceId,
    shortLines,
    acceptedAbsentRemote: input.acceptAbsentRemote === true && assessRemoteBookedAheadOfIms(input.externalAsnId, input.remote, asn.lines) !== null,
  }
}

export type RemoteAsnForClose =
  | {
      kind: 'read'
      asn: WmsAsnRef
      /** The served body carried items that could not be normalised (no id), so a line with no match is NOT proof that the warehouse deleted it. */
      itemsDropped?: boolean
    }
  /** The warehouse served something IMS could not interpret (not a 404): never "gone". */
  | { kind: 'unreadable' }
  /** The warehouse answered and does not hold this ASN (a definitive "not there"). */
  | { kind: 'absent' }
  /** The read failed or timed out: nothing is known, which is transient. */
  | { kind: 'unreachable' }

export type RemoteCloseAssessment = { code: 'ahead' | 'unreadable' | 'unreachable' | 'absent'; message: string }

/**
 * Whether the warehouse's view blocks the close, or null when it shows nothing booked in beyond what IMS has recorded.
 * Four refusals, kept apart because the operator's way out differs:
 *   ahead       the warehouse booked more than IMS recorded: recheck first.
 *   unreadable  a quantity was served but cannot be read: transient, try again.
 *   unreachable the warehouse could not be asked: transient, try again.
 *   absent      the warehouse ASN, or one of its items, no longer exists: not transient. An administrator may close short anyway
 *               (`acceptAbsentRemote`), which skips ONLY this refusal; a readable quantity that is ahead still refuses.
 */
export function assessRemoteBookedAheadOfIms(
  externalAsnId: string,
  remote: RemoteAsnForClose,
  lines: Array<{ sku: string; sourceLineId: string; externalAsnLineId: string; lastProcessedReceivedQty: unknown }>,
  options: { acceptAbsentRemote?: boolean } = {},
): RemoteCloseAssessment | null {
  if (remote.kind === 'unreachable') {
    return { code: 'unreachable', message: `ASN ${externalAsnId} could not be read from the warehouse just now, so IMS cannot tell whether more has been booked in. Try again shortly.` }
  }
  if (remote.kind === 'unreadable') {
    return { code: 'unreadable', message: `The warehouse answered for ASN ${externalAsnId} but IMS could not read the reply, so it cannot tell whether more has been booked in. Try again shortly; if it persists, check the ASN in the warehouse system or contact support.` }
  }
  if (remote.kind === 'absent') {
    if (options.acceptAbsentRemote) return null
    return { code: 'absent', message: `The warehouse no longer holds ASN ${externalAsnId}, so IMS cannot confirm what was booked in. If it was deleted there, an administrator can close it short anyway.` }
  }
  const byExternalId = new Map(remote.asn.lines.map((line) => [line.externalLineId, line]))
  const bySourceId = new Map(remote.asn.lines.map((line) => [line.sourceLineId, line]))
  const ahead: string[] = []
  const unreadable: string[] = []
  const absent: string[] = []
  for (const line of lines) {
    const remoteLine = byExternalId.get(line.externalAsnLineId) ?? bySourceId.get(line.sourceLineId)
    const resolved = resolveRemoteBookedInQuantity(remoteLine)
    if (resolved.bookedIntoStockQty === null) {
      if (resolved.refusal?.code === 'missing_remote_line' && !remote.itemsDropped) absent.push(line.sku)
      else unreadable.push(line.sku)
      continue
    }
    const recorded = Number(line.lastProcessedReceivedQty)
    if (bookedInDeltaIsActionable(resolved.bookedIntoStockQty, recorded)) {
      ahead.push(`${line.sku}: warehouse ${resolved.bookedIntoStockQty}, IMS ${recorded}`)
    }
  }
  if (ahead.length > 0) {
    return { code: 'ahead', message: `The warehouse shows more booked in on ASN ${externalAsnId} than IMS has recorded (${ahead.join('; ')}). Press Recheck booked-in so the receipt is applied, then close it short.` }
  }
  if (unreadable.length > 0) {
    return { code: 'unreadable', message: `The warehouse did not report a readable booked-in quantity for ${unreadable.join(', ')} on ASN ${externalAsnId}, so IMS cannot tell whether more has been booked in. Try again shortly.` }
  }
  if (absent.length > 0 && !options.acceptAbsentRemote) {
    return { code: 'absent', message: `The warehouse ASN ${externalAsnId} no longer has an item for ${absent.join(', ')}, so IMS cannot confirm what was booked in. If it was removed there, an administrator can close it short anyway.` }
  }
  return null
}
