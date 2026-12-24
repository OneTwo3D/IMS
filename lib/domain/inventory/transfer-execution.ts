import type { Prisma } from '@/app/generated/prisma/client'
import { consumeFifoLayersStrict } from '@/lib/cost-layers'
import { recreateTransferCostLayersFromSnapshotSlice } from '@/lib/domain/inventory/transfer-cost-layer-recreation'
import { sliceTransferSnapshotForReceipt } from '@/lib/domain/wms/asn-reconciliation'
import {
  absorbWmsSnapshotCreditIntoQtyReceived,
  isTransferLineFullyLanded,
  loadTransferLineLandedQty,
  requireLandedQty,
  transferLineOutstandingQty,
  type TransferLineLandedQty,
} from '@/lib/domain/inventory/transfer-landed-quantity'
import { planTransferPartialReceipt } from '@/lib/domain/inventory/transfer-partial-receipt'
import { releaseReservedForTransferInTx } from '@/lib/domain/inventory/transfer-reserved-release'
import type { ReservedRelease, ReservedStockPolicy } from '@/lib/domain/inventory/transfer-reserved-types'
import { validateSkipWmsGoodsIn } from '@/lib/domain/wms/transfer-skip-goods-in'
import { lockWmsAsnLineMapsForTransferLines } from '@/lib/domain/wms/transfer-asn-lock-order'
import { isStockMovementIdempotencyConflict } from '@/lib/domain/inventory/stock-movement-idempotency'
import { transferReceiptMovementKey } from '@/lib/domain/inventory/transfer-receipt-replay'
import { canDispatchTransferQty, isCostLayerCoverageSufficient } from '@/lib/domain/inventory/transfer-availability'
import { validateStockTransferStatusTransition } from '@/lib/domain/workflows/action-guards'
import { addMoney, floorQuantity, multiplyMoney, toDecimal } from '@/lib/domain/math/decimal'
import { serializeCostLayerSnapshot } from '@/lib/cost-layer-snapshots'
import { buildStockMovementValueFieldsFromConsumed, buildStockMovementValueFieldsFromTotal } from '@/lib/domain/inventory/stock-movement-value'
import { withSavepoint } from '@/lib/db/savepoint'

// Transfer dispatch/receive booking, run inside a caller-owned transaction. The server actions in
// app/actions/transfers.ts keep the permission check, transaction options, revalidation, activity
// logging, over-allocation release, backorder allocation and stock sync. Statement and lock order
// is unchanged from when this code lived in the actions.

export const TRANSFER_SELECT = {
  id: true,
  reference: true,
  fromWarehouseId: true,
  toWarehouseId: true,
  status: true,
  notes: true,
  skipWmsGoodsIn: true,
  skipWmsGoodsInById: true,
  scannerParcel: true,
  courier: true,
  trackingNumber: true,
  dispatchedAt: true,
  completedAt: true,
  createdAt: true,
  fromWarehouse: { select: { code: true, name: true } },
  toWarehouse: { select: { code: true, name: true } },
  lines: {
    select: {
      id: true,
      productId: true,
      sku: true,
      productName: true,
      qty: true,
      qtyReceived: true,
    },
  },
} as const

/**
 * `reservedStock` (off by default: reserved units are refused) lets the dispatch take units reserved for sales orders, releasing the reservations in
 * this transaction. It returns what was released. See lib/domain/inventory/transfer-reserved-release.ts.
 */
export async function dispatchTransferInTx(
  tx: Prisma.TransactionClient,
  id: string,
  options?: { reservedStock?: ReservedStockPolicy },
): Promise<ReservedRelease[]> {
  // Lock the transfer row to prevent concurrent dispatch
  await tx.$queryRaw`SELECT id FROM stock_transfers WHERE id = ${id} FOR UPDATE`
  const transfer = await tx.stockTransfer.findUnique({
    where: { id },
    select: { ...TRANSFER_SELECT, status: true },
  })
  if (!transfer) throw new Error('Transfer not found')
  const transition = validateStockTransferStatusTransition(transfer.status, 'IN_TRANSIT')
  if (!transition.success) throw new Error(transition.error)

  // The flag was checked when it was set; the binding may have been re-pointed since, so check again before stock moves.
  if (transfer.skipWmsGoodsIn) {
    const refusal = await validateSkipWmsGoodsIn(tx, { fromWarehouseId: transfer.fromWarehouseId, toWarehouseId: transfer.toWarehouseId })
    if (refusal) throw new Error(`${refusal} The warehouse binding has changed since this draft was saved: edit the draft and untick the box (it is cleared when you save), then dispatch.`)
  }

  // vp70: a draft with no lines would otherwise flip to IN_TRANSIT with no
  // stock movement and could then be "received" as a no-op. Reject it.
  if (transfer.lines.length === 0) {
    throw new Error('Cannot dispatch a transfer with no lines.')
  }

  // Before the stock-level lock: the release locks sales_orders first.
  const releases = options?.reservedStock
    ? await releaseReservedForTransferInTx(tx, {
      id,
      reference: transfer.reference,
      fromWarehouseId: transfer.fromWarehouseId,
      lines: transfer.lines.map((l) => ({ productId: l.productId, sku: l.sku, qty: Number(l.qty) })),
    }, options.reservedStock)
    : []

  // Lock stock levels for all affected products in the source warehouse
  const productIds = transfer.lines.map((l) => l.productId)
  if (productIds.length > 0) {
    await tx.$queryRaw`SELECT "productId", "warehouseId" FROM stock_levels WHERE "productId" = ANY(${productIds}::text[]) AND "warehouseId" = ${transfer.fromWarehouseId} ORDER BY "productId", "warehouseId" FOR UPDATE`
  }

  // Validate available stock for each line before making any changes
  for (const line of transfer.lines) {
    const qty = Number(line.qty)
    const level = await tx.stockLevel.findUnique({
      where: { productId_warehouseId: { productId: line.productId, warehouseId: transfer.fromWarehouseId } },
      select: { quantity: true, reservedQty: true },
    })
    // audit-M-stock #1: net the source warehouse's reserved (allocated)
    // quantity so a transfer can't drain stock an order is holding there.
    if (!canDispatchTransferQty(level?.quantity, level?.reservedQty, qty)) {
      // Report the raw (unclamped) delta so an over-reservation (negative)
      // stays a visible diagnostic, not silently shown as 0.
      const rawAvailable = Number(level?.quantity ?? 0) - Number(level?.reservedQty ?? 0)
      throw new Error(`Insufficient stock for ${line.sku}: ${rawAvailable} available, ${qty} requested`)
    }
    // TRANSFER_OUT is a costed outbound movement, so dispatch consumes FIFO
    // layers STRICTLY (consumeFifoLayersStrict below). A source with positive
    // stock_level but insufficient cost layers (stock/cost-layer desync) would
    // pass the availability check above and then hard-fail mid-dispatch. Surface
    // that here, in the same pre-flight phase, with an actionable message. This
    // is advisory; the FOR UPDATE consume remains the authoritative guard.
    const layerCoverage = await tx.costLayer.aggregate({
      where: { productId: line.productId, warehouseId: transfer.fromWarehouseId, remainingQty: { gt: 0 } },
      _sum: { remainingQty: true },
    })
    const coveredQty = layerCoverage._sum.remainingQty
    if (!isCostLayerCoverageSufficient(coveredQty, qty)) {
      throw new Error(
        `Cannot dispatch ${line.sku}: ${toDecimal(coveredQty ?? 0).toString()} unit(s) covered by cost layers, ${qty} requested ` +
        `(stock/cost-layer desync — repair the cost layers for ${transfer.fromWarehouse.code} before transferring).`,
      )
    }
  }

  // Book stock out of source warehouse for each line, consuming FIFO
  // layers and storing the snapshot so receiveTransfer can recreate
  // equivalent layers at the destination warehouse.
  for (const line of transfer.lines) {
    const qtyDecimal = toDecimal(line.qty)
    const qty = qtyDecimal.toNumber()
    // Two-phase value write: create the movement to obtain its id, consume
    // FIFO, then update reporting value fields inside the same transaction.
    // Partial NULL value state is not visible outside the transaction.
    const movement = await tx.stockMovement.create({
      data: {
        type: 'TRANSFER_OUT',
        productId: line.productId,
        fromWarehouseId: transfer.fromWarehouseId,
        toWarehouseId: null,
        qty: qty.toString(),
        note: `Transfer ${transfer.reference} dispatched`,
        referenceType: 'StockTransfer',
        referenceId: id,
      },
      select: { id: true },
    })
    const updatedStock = await tx.stockLevel.updateMany({
      where: {
        productId: line.productId,
        warehouseId: transfer.fromWarehouseId,
        quantity: { gte: qtyDecimal.toString() },
      },
      data: { quantity: { decrement: qty } },
    })
    if (updatedStock.count !== 1) {
      const currentStock = await tx.stockLevel.findUnique({
        where: {
          productId_warehouseId: {
            productId: line.productId,
            warehouseId: transfer.fromWarehouseId,
          },
        },
        select: { quantity: true },
      })
      if (!currentStock) {
        throw new Error(`No stock at ${transfer.fromWarehouse.code} for ${line.sku}`)
      }
      throw new Error(
        `Insufficient stock for ${line.sku}: ${currentStock.quantity} on hand, ${qtyDecimal.toString()} requested`,
      )
    }

    // Consume FIFO layers from source warehouse — STRICT: TRANSFER_OUT is a
    // costed outbound movement, so the dispatched qty must be fully covered by
    // cost layers (un-layered positive stock is a desync, rejected up front
    // above). Store consumed entries on the transfer line so receiveTransfer
    // can split/recreate equivalent layers at the destination.
    const { consumed } = await consumeFifoLayersStrict(tx, line.productId, transfer.fromWarehouseId, qty)
    await tx.stockMovement.update({
      where: { id: movement.id },
      data: buildStockMovementValueFieldsFromConsumed(consumed, qty),
    })
    if (consumed.length > 0) {
      await tx.stockTransferLine.update({
        where: { id: line.id },
        data: {
          costLayerSnapshot: serializeCostLayerSnapshot(consumed.map((c) => ({
            costLayerId: c.costLayerId,
            qty: c.qty,
            unitCostBase: c.unitCostBase,
          }))),
        },
      })
    }
  }

  // Conditional status update — only transitions from DRAFT
  const updated = await tx.stockTransfer.updateMany({
    where: { id, status: 'DRAFT' },
    // A dispatched draft is no longer the scanner's open parcel, whoever dispatched it.
    data: { status: 'IN_TRANSIT', dispatchedAt: new Date(), parcelOpenKey: null },
  })
  if (updated.count === 0) throw new Error('Transfer was already dispatched')
  return releases
}

/**
 * Books `qtyToReceive` units of one transfer line into the destination
 * warehouse: a TRANSFER_IN movement, a stock-level increment, and recreated
 * FIFO cost layers sliced from the dispatch snapshot (walking past
 * `alreadyReceivedQty` so a WMS or earlier partial receipt is not double-costed),
 * with a £0 balancing layer for any uncosted shortfall. Shared by the full
 * (receiveTransfer) and partial (receiveTransferPartial) receive paths so they
 * never drift. Caller is responsible for the line's qtyReceived update + status.
 */
export async function applyTransferLineReceipt(
  tx: Prisma.TransactionClient,
  params: {
    transferId: string
    transferLineId: string
    transferReference: string
    toWarehouseId: string
    productId: string
    snapshot: Prisma.JsonValue | null | undefined
    /**
     * How much of this line had ALREADY landed before this receipt — the offset
     * into the dispatch snapshot. A `TransferLineLandedQty` rather than a number so
     * that it can only have come from lib/domain/inventory/transfer-landed-quantity
     * (6oyu.19 Codex r6): this path used to pass `qtyReceived` alone, which reads
     * zero for a line the WMS stock-sync alignment has already landed and layered,
     * and re-laid those layers.
     */
    alreadyLanded: TransferLineLandedQty
    qtyToReceive: number
    /** When set, makes the receipt movement idempotent (skips if already booked). */
    idempotencyKey?: string
  },
): Promise<{ booked: boolean }> {
  const { transferId, transferLineId, transferReference, toWarehouseId, productId, snapshot, alreadyLanded, qtyToReceive, idempotencyKey } = params
  const alreadyReceivedQty = alreadyLanded.qtyNumber

  const snapshotSlice = sliceTransferSnapshotForReceipt({
    snapshot,
    alreadyLanded,
    qtyReceived: qtyToReceive,
  })
  const totalValueBase = snapshotSlice.reduce(
    (sum, entry) => addMoney(sum, multiplyMoney(entry.qty, entry.unitCostBase)),
    toDecimal(0),
  )
  try {
    // o3d-slrn: returning { booked: false } leaves the caller continuing on this same tx, so
    // the failing insert must be savepointed or everything after it hits a 25P02.
    await withSavepoint(tx, () => tx.stockMovement.create({
      data: {
        type: 'TRANSFER_IN',
        productId,
        fromWarehouseId: null,
        toWarehouseId,
        qty: qtyToReceive.toString(),
        note: alreadyReceivedQty > 0
          ? `Transfer ${transferReference} received (${qtyToReceive} after ${alreadyReceivedQty} already booked)`
          : `Transfer ${transferReference} received`,
        referenceType: 'StockTransfer',
        referenceId: transferId,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...buildStockMovementValueFieldsFromTotal({ qty: qtyToReceive, totalValueBase }),
      },
    }))
  } catch (error) {
    // Idempotent path only: a duplicate submit/retry already booked this line, so
    // skip the rest of its booking (stock level, layers were applied the first time).
    if (idempotencyKey && isStockMovementIdempotencyConflict(error)) return { booked: false }
    throw error
  }
  await tx.stockLevel.upsert({
    where: { productId_warehouseId: { productId, warehouseId: toWarehouseId } },
    create: { productId, warehouseId: toWarehouseId, quantity: qtyToReceive.toString() },
    update: { quantity: { increment: qtyToReceive } },
  })

  // Recreate FIFO layers at the destination from the unconsumed slice of the
  // dispatch snapshot (the slicer walks past alreadyReceivedQty and returns the
  // next qtyToReceive units). The shared helper GUARANTEES two things about the
  // layers it creates — each is reachable by propagateLandedCostToOutputs, and
  // together they cover the slice's whole quantity — so never open-code this.
  //
  // It REFUSES a snapshot entry whose unit cost is negative (Codex round-5 HIGH,
  // o3d-gd2f): nothing downstream can carry the sign, so it creates nothing and
  // aborts this transaction rather than let the stock increment above commit
  // alone. Do NOT wrap this call in a try or a savepoint.
  //
  // It posts NOTHING to the ledger, by design (o3d-nrl4 PR B). A landed-cost
  // revaluation that landed while these units were in transit already capitalised
  // their share at revaluation time (DR Inventory / CR Transit, via
  // capitaliseInTransitResidue) and rewrote the snapshot this slice is costed from,
  // so the layer created here is at the revalued cost and nothing is owed: a transfer
  // posts no entry, so the units never left GL Inventory. See the contract on
  // STOCK_TRANSFER_SOURCE_LAYER_CONSUMPTION.IN_TRANSIT.
  //
  // `bookedQty` is the stock increment made immediately above, and the helper's
  // coverage postcondition is measured against IT, not against the slice (Codex
  // round-8 HIGH-1). cogs-audit scjz.5's £0 balancing layer for an under-recording
  // dispatch snapshot is now the helper's `BALANCE_AT_ZERO_COST` policy: it used to
  // be built here, and the three other call sites — which increment stock the same
  // way — did not build one at all.
  await recreateTransferCostLayersFromSnapshotSlice(
    tx,
    {
      productId,
      warehouseId: toWarehouseId,
      transferLineId,
      contextLabel: `transfer ${transferReference} receipt`,
      bookedQty: qtyToReceive,
      uncostedShortfall: 'BALANCE_AT_ZERO_COST',
    },
    snapshotSlice,
  )

  return { booked: true }
}

export async function receiveTransferInTx(tx: Prisma.TransactionClient, id: string): Promise<void> {
  // Lock the transfer row to prevent concurrent receive
  await tx.$queryRaw`SELECT id FROM stock_transfers WHERE id = ${id} FOR UPDATE`
  const transfer = await tx.stockTransfer.findUnique({
    where: { id },
    select: { ...TRANSFER_SELECT, status: true },
  })
  if (!transfer) throw new Error('Transfer not found')
  const transition = validateStockTransferStatusTransition(transfer.status, 'RECEIVED')
  if (!transition.success) throw new Error(transition.error)

  // STEP 4 of the global transfer/ASN lock order, taken HERE rather than where
  // the rows are written (6oyu.19, Codex round-9 MEDIUM-1).
  //
  // Round 6 gave this path `absorbWmsSnapshotCreditIntoQtyReceived` below, which
  // UPDATEs the line's `wms_asn_line_maps` rows. That write was the point at
  // which this transaction first took an ASN row lock — after the stock-level
  // lock a few lines down, and while booked-in reconciliation was taking the
  // same two rows the other way round. Taking the lock here puts every
  // acquisition in the one order, and it also makes the `loadTransferLineLandedQty`
  // read below a read of rows this transaction holds: the credit it absorbs can
  // no longer be moved by an alignment between the read and the write.
  // See lib/domain/wms/transfer-asn-lock-order.ts.
  await lockWmsAsnLineMapsForTransferLines(tx, transfer.lines.map((line) => line.id))

  // Load cost layer snapshots stored at dispatch time
  const linesWithSnapshots = await tx.stockTransferLine.findMany({
    where: { transferId: id },
    select: { id: true, productId: true, costLayerSnapshot: true },
  })
  const snapshotByLineId = new Map(linesWithSnapshots.map((l) => [l.id, l.costLayerSnapshot]))
  // Sorted, so that two receipts insert missing stock rows in the same order.
  const productIds = [...new Set(transfer.lines.map((line) => line.productId))].sort()
  if (productIds.length > 0) {
    await tx.stockLevel.createMany({
      data: productIds.map((productId) => ({
        productId,
        warehouseId: transfer.toWarehouseId,
        quantity: 0,
      })),
      skipDuplicates: true,
    })
    await tx.$queryRaw`
      SELECT "productId", "warehouseId"
      FROM stock_levels
      WHERE "productId" = ANY(${productIds}::text[])
        AND "warehouseId" = ${transfer.toWarehouseId}
      ORDER BY "productId", "warehouseId"
      FOR UPDATE
    `
  }

  // 6oyu.19 (Codex r6): how much of each line has ALREADY landed, from the one
  // definition. `qtyReceived` alone reads zero for a line the WMS stock-sync
  // alignment has already brought into stock and laid into cost layers, and
  // receiving from that offset re-lays every one of those layers.
  const landedByLineId = await loadTransferLineLandedQty(tx, transfer.lines)

  for (const line of transfer.lines) {
    // A WMS connector callback or a stock-sync alignment may already have
    // booked in part of this line — cost layers and a TRANSFER_IN movement for
    // that portion are already down. Receive only the outstanding quantity to
    // avoid double-counting; skip the line entirely if it is already fully
    // landed.
    // 4ve5: subtract the Decimal(12,4) quantities in the Decimal engine, not via
    // JS floats, so the remaining qty persisted to the movement, stock level and
    // value fields carries no last-place IEEE-754 drift.
    const alreadyLanded = requireLandedQty(landedByLineId, line.id)
    const remainingQty = transferLineOutstandingQty(line.qty, alreadyLanded).toNumber()

    if (remainingQty > 0) {
      await applyTransferLineReceipt(tx, {
        transferId: id,
        transferLineId: line.id,
        transferReference: transfer.reference,
        toWarehouseId: transfer.toWarehouseId,
        productId: line.productId,
        snapshot: snapshotByLineId.get(line.id),
        alreadyLanded,
        qtyToReceive: remainingQty,
      })
    }

    // Mark line as fully received regardless of which path got us here.
    // 4ve5: persist the exact Decimal line qty, not a JS-float round-trip.
    await tx.stockTransferLine.update({
      where: { id: line.id },
      data: { qtyReceived: line.qty },
    })
    // Setting qtyReceived to the WHOLE line quantity swallows any alignment
    // credit into that column, so the credit must stop counting through the
    // snapshot arm or the line reads as over-landed for ever. See
    // absorbWmsSnapshotCreditIntoQtyReceived — this is the manual-path
    // equivalent of the qtyAccountedViaReceipt increment the WMS webhook has
    // always made.
    await absorbWmsSnapshotCreditIntoQtyReceived(tx, line.id, alreadyLanded.fromUnabsorbedWmsSnapshot)
  }

  // Conditional status update — only transitions from IN_TRANSIT
  const updated = await tx.stockTransfer.updateMany({
    where: { id, status: 'IN_TRANSIT' },
    data: { status: 'RECEIVED', completedAt: new Date() },
  })
  if (updated.count === 0) throw new Error('Transfer was already received')
}

/** A receipt the transfer's state does not allow. Its text is shown to the operator and carries no cost or price. */
export class TransferReceiptRefusal extends Error {
  constructor(message: string, readonly reason: 'not_found' | 'refused' = 'refused') {
    super(message)
    this.name = 'TransferReceiptRefusal'
  }
}

/** What a caller of `receiveTransferPartialInTx` may look at, under the locks, before anything is booked. */
export type TransferReceiptCheck = (state: {
  toWarehouseId: string
  lines: Array<{ id: string; sku: string; outstanding: ReturnType<typeof transferLineOutstandingQty> }>
}) => Promise<void>

/**
 * Books part (or all) of an in-transit transfer into its destination: the engine of the transfers page's partial receipt and of the
 * scanner's. `token` makes each line idempotent. A figure above what is outstanding is cut down to it and named in `shortfalls`;
 * a caller that must not do that throws from `check`, which runs under the same locks as the booking.
 */
export async function receiveTransferPartialInTx(
  tx: Prisma.TransactionClient,
  input: { id: string; requested: ReadonlyArray<{ lineId: string; qty: number }>; token: string; check?: TransferReceiptCheck },
): Promise<{ receivedProductIds: string[]; bookedCount: number; shortfalls: string[]; completed: boolean }> {
  const { id, requested, token, check } = input
  let bookedCount = 0
  await tx.$queryRaw`SELECT id FROM stock_transfers WHERE id = ${id} FOR UPDATE`
  const transfer = await tx.stockTransfer.findUnique({
    where: { id },
    select: {
      id: true,
      reference: true,
      status: true,
      toWarehouseId: true,
      completedAt: true,
      lines: { select: { id: true, productId: true, sku: true, qty: true, qtyReceived: true, costLayerSnapshot: true } },
    },
  })
  if (!transfer) throw new TransferReceiptRefusal('Transfer not found', 'not_found')
  if (transfer.status !== 'IN_TRANSIT') throw new TransferReceiptRefusal('Only in-transit transfers can be partially received.')

  const lineById = new Map(transfer.lines.map((l) => [l.id, l]))
  // Fail loudly on lines that aren't part of this transfer (no silent skip).
  for (const item of requested) {
    if (!lineById.has(item.lineId)) throw new TransferReceiptRefusal(`Transfer line ${item.lineId} is not part of this transfer.`)
  }

  // STEP 4 of the global transfer/ASN lock order, before the stock-level lock
  // below (6oyu.19, Codex round-9). Like the cancellation path this one only
  // READS the ASN rows, and like it the read is what the receipt is sized from:
  // an alignment crediting them in between offers up quantity that has already
  // landed and been layered.
  await lockWmsAsnLineMapsForTransferLines(tx, transfer.lines.map((line) => line.id))

  // 6oyu.19 (Codex r6): cap against what has already LANDED, from the one
  // definition — `qtyReceived` alone offers up quantity a WMS alignment has
  // already booked in and layered.
  const landedByLineId = await loadTransferLineLandedQty(tx, transfer.lines)
  const outstandingOf = (lineId: string) =>
    transferLineOutstandingQty(lineById.get(lineId)!.qty, requireLandedQty(landedByLineId, lineId))
  if (check) {
    await check({
      toWarehouseId: transfer.toWarehouseId,
      lines: transfer.lines.map((l) => ({ id: l.id, sku: l.sku, outstanding: outstandingOf(l.id) })),
    })
  }
  const { plan } = planTransferPartialReceipt(
    transfer.lines.map((l) => ({ id: l.id, qty: Number(l.qty), landed: requireLandedQty(landedByLineId, l.id) })),
    requested.map((r) => ({ lineId: r.lineId, qty: r.qty })),
  )
  const shortfalls = requested.flatMap((item) => {
    const line = lineById.get(item.lineId)!
    const outstanding = outstandingOf(line.id)
    return toDecimal(item.qty).gt(outstanding) ? [`${line.sku}: ${item.qty} entered, ${outstanding.toNumber()} still outstanding`] : []
  })
  // Empty plan = the selected lines are already fully received (e.g. an
  // idempotent retry whose first submit completed them) — a no-op success,
  // not an error.
  // Sorted, so that two receipts insert missing stock rows in the same order.
  const planProductIds = [...new Set(plan.map((p) => lineById.get(p.lineId)!.productId))].sort()
  await tx.stockLevel.createMany({
    data: planProductIds.map((productId) => ({ productId, warehouseId: transfer.toWarehouseId, quantity: 0 })),
    skipDuplicates: true,
  })
  await tx.$queryRaw`
    SELECT "productId", "warehouseId"
    FROM stock_levels
    WHERE "productId" = ANY(${planProductIds}::text[])
      AND "warehouseId" = ${transfer.toWarehouseId}
    ORDER BY "productId", "warehouseId"
    FOR UPDATE
  `

  for (const planLine of plan) {
    const line = lineById.get(planLine.lineId)!
    // Exact-decimal cap against the locked remaining, so qtyReceived reaches
    // its line qty precisely (no JS-float drift on Decimal(12,4) quantities).
    const qtyReceivedDecimal = toDecimal(line.qtyReceived)
    const alreadyLanded = requireLandedQty(landedByLineId, line.id)
    const remainingDecimal = transferLineOutstandingQty(line.qty, alreadyLanded)
    let receiveDecimal = toDecimal(planLine.receiveQty)
    if (receiveDecimal.gt(remainingDecimal)) receiveDecimal = remainingDecimal
    // Floor to the transfer line's 4dp precision so the SAME value drives both
    // the receipt movement and the qtyReceived set (no movement-vs-qtyReceived
    // drift), and a sub-0.0001 request can never round UP and over-book — it
    // floors to 0 and is skipped below.
    receiveDecimal = floorQuantity(receiveDecimal, 4)
    if (receiveDecimal.lte(0)) continue

    const { booked } = await applyTransferLineReceipt(tx, {
      transferId: id,
      transferLineId: line.id,
      transferReference: transfer.reference,
      toWarehouseId: transfer.toWarehouseId,
      productId: line.productId,
      snapshot: line.costLayerSnapshot,
      alreadyLanded,
      qtyToReceive: receiveDecimal.toNumber(),
      idempotencyKey: transferReceiptMovementKey(token, line.id),
    })
    if (!booked) continue // retry of an already-booked line — don't double-count

    await tx.stockTransferLine.update({
      where: { id: line.id },
      data: { qtyReceived: addMoney(qtyReceivedDecimal, receiveDecimal).toFixed(4) },
    })
    bookedCount++
  }

  // Recompute completion from the locked, updated rows (Decimal-exact) rather
  // than the float plan, so the RECEIVED flip is precise.
  const updatedLines = await tx.stockTransferLine.findMany({
    where: { transferId: id },
    select: { id: true, qty: true, qtyReceived: true },
  })
  // Completion is a question about LANDED quantity, not about one column: a line
  // whose units arrived via a WMS stock-sync alignment has a qtyReceived of zero
  // and is nonetheless fully accounted for (6oyu.19 Codex r6).
  const updatedLanded = await loadTransferLineLandedQty(tx, updatedLines)
  const completed = updatedLines.every((l) => isTransferLineFullyLanded(l.qty, requireLandedQty(updatedLanded, l.id)))
  if (completed) {
    const closed = await tx.stockTransfer.updateMany({
      where: { id, status: 'IN_TRANSIT' },
      data: { status: 'RECEIVED', completedAt: transfer.completedAt ?? new Date() },
    })
    if (closed.count === 0) throw new Error('Transfer was already received')
  }

  return { receivedProductIds: planProductIds, bookedCount, shortfalls, completed }
}
