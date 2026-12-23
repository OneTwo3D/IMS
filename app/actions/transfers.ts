'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { requireInternalUser, requirePermission } from '@/lib/auth/server'
import { enqueueStockSync } from '@/lib/shopping'
import { SYSTEM_IMPORT, withSystemActor, type SystemImportContext } from '@/lib/first-load/apply/system-import-capability'
import { lockStockLevels } from '@/lib/domain/sales/allocation-service'
import { allocateBackordersForProducts } from '@/lib/fulfillment/backorder-allocator'
import { releaseOverallocations } from '@/lib/fulfillment/overallocation-rebalancer'
import { isOperationalProductStatus } from '@/lib/products/lifecycle'
import { validateStockTransferStatusTransition } from '@/lib/domain/workflows/action-guards'
import type { Prisma } from '@/app/generated/prisma/client'
import { recreateTransferCostLayersFromSnapshotSlice } from '@/lib/domain/inventory/transfer-cost-layer-recreation'
import { uniqueViolationTargetsField } from '@/lib/db/prisma-unique-violation'
import { sliceTransferSnapshotForReceipt } from '@/lib/domain/wms/asn-reconciliation'
import {
  hasAnyLandedQty,
  isTransferLineFullyLanded,
  loadTransferLineLandedQty,
  requireLandedQty,
  transferLineOutstandingQty,
  type TransferLineLandedQty,
} from '@/lib/domain/inventory/transfer-landed-quantity'
import {
  previewReservedRelease,
  TransferNeedsReservedConfirmation,
  warningMatches,
} from '@/lib/domain/inventory/transfer-reserved-release'
import type { ConfirmedRelease, ReservedRelease, ReservedStockWarning } from '@/lib/domain/inventory/transfer-reserved-types'
import { validateSkipWmsGoodsIn } from '@/lib/domain/wms/transfer-skip-goods-in'
import { lockWmsAsnLineMapsForTransferLines } from '@/lib/domain/wms/transfer-asn-lock-order'
import { closeTransferAsnsForDispatchCancel, describeClosedTransferAsns, TransferAsnBlocksDispatchCancelError, type ClosedTransferAsn } from '@/lib/domain/wms/transfer-dispatch-cancel-asn'
import { planTransferPartialReceipt } from '@/lib/domain/inventory/transfer-partial-receipt'
import { toInventoryConstraintMessage } from '@/lib/domain/inventory/prisma-errors'
import { addMoney, floorQuantity, multiplyMoney, toDecimal } from '@/lib/domain/math/decimal'
import {
  buildStockMovementValueFieldsFromTotal,
} from '@/lib/domain/inventory/stock-movement-value'
import {
  TRANSFER_SELECT,
  applyTransferLineReceipt,
  dispatchTransferInTx,
  receiveTransferInTx,
} from '@/lib/domain/inventory/transfer-execution'
import { parcelOpenKey } from '@/lib/domain/inventory/parcel-open-key'

const STOCK_TX_OPTIONS = { maxWait: 5000, timeout: 20000 }

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type TransferLine = {
  productId: string
  sku: string
  productName: string
  qty: number
}

// o3qo: validate transfer line input. qty must be finite (rejects NaN/Infinity);
// 0/negative lines are filtered out downstream, matching prior leniency. sku and
// productName from the client are NOT trusted for persistence — the action
// re-derives them from the product record (see createTransfer/updateTransferDraft).
const transferLineSchema = z.object({
  productId: z.string().min(1, 'productId is required'),
  sku: z.string(),
  productName: z.string(),
  qty: z.number().refine(Number.isFinite, 'qty must be a finite number'),
})

export type TransferRow = {
  id: string
  reference: string
  fromWarehouseId: string
  fromWarehouseCode: string
  fromWarehouseName: string
  toWarehouseId: string
  toWarehouseCode: string
  toWarehouseName: string
  status: 'DRAFT' | 'IN_TRANSIT' | 'RECEIVED' | 'CANCELLED'
  notes: string | null
  /** Booked without a goods-in notice: no WMS ASN is raised, the units are already in the destination warehouse system. */
  skipWmsGoodsIn: boolean
  /** Name of the user who set `skipWmsGoodsIn` (null when not set, or the user no longer exists). */
  skipWmsGoodsInByName: string | null
  /** Packed with the handheld scanner as a parcel to the 3PL. */
  scannerParcel: boolean
  courier: string | null
  trackingNumber: string | null
  dispatchedAt: string | null
  completedAt: string | null
  createdAt: string
  lines: {
    id: string
    productId: string
    sku: string
    productName: string
    qty: number
    qtyReceived: number
    /**
     * How much of this line has already LANDED — `qtyReceived` plus any WMS
     * stock-sync alignment credit that column does not carry. The UI's
     * cancel-dispatch affordance asks THIS, not `qtyReceived`, so it agrees with the
     * server-side precondition in `cancelDispatchedTransfer` (6oyu.19 Codex r6).
     */
    landedQty: number
    /** How much of this line can still be received: `qty` less what has landed, never below zero. Read this; do not subtract on the client. */
    outstandingQty: number
  }[]
}

export type TransferResult = {
  success?: boolean
  message?: string
  transfer?: TransferRow
  /** Set (with `message`, and no `success`) when the units are on hand but reserved: show it and send the releases back to confirm. Nothing was changed. */
  needsReservedConfirm?: ReservedStockWarning
  /** What a dispatch released. */
  releasedReservations?: ReservedRelease[]
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeReference(): string {
  const now = new Date()
  const ymd = now.toISOString().slice(0, 10).replace(/-/g, '')
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase()
  return `TRF-${ymd}-${rand}`
}

async function validateTransferAvailability(
  tx: Prisma.TransactionClient,
  fromWarehouseId: string,
  lines: TransferLine[],
  // Products whose reserved units a confirmed transfer may take at dispatch: for these the limit is what is on hand. Nothing is released here.
  releasableProductIds: ReadonlySet<string> = new Set(),
) {
  const requestedByProduct = new Map<string, { qty: number; sku: string }>()
  for (const line of lines) {
    const existing = requestedByProduct.get(line.productId)
    requestedByProduct.set(line.productId, {
      qty: (existing?.qty ?? 0) + line.qty,
      sku: existing?.sku ?? line.sku,
    })
  }

  // One bulk lock in the shared ("productId","warehouseId") order BEFORE the per-row checks, so a transfer whose lines were entered B-then-A cannot
  // deadlock with an allocation/dispatch locking A-then-B. The per-row locks below then re-take rows already held.
  await lockStockLevels(tx, [...requestedByProduct.keys()], [fromWarehouseId])

  for (const [productId, requested] of requestedByProduct) {
    await tx.$queryRaw`
      SELECT "productId", "warehouseId"
      FROM stock_levels
      WHERE "productId" = ${productId}
        AND "warehouseId" = ${fromWarehouseId}
      FOR UPDATE
    `
    const level = await tx.stockLevel.findUnique({
      where: { productId_warehouseId: { productId, warehouseId: fromWarehouseId } },
      select: { quantity: true, reservedQty: true },
    })
    const reserved = releasableProductIds.has(productId) ? 0 : Number(level?.reservedQty ?? 0)
    const available = level ? Number(level.quantity) - reserved : 0
    if (available < requested.qty) {
      throw new Error(`Insufficient stock for ${requested.sku}: ${available} available, ${requested.qty} requested`)
    }
  }
}

/**
 * Map several transfers at once, loading the landed quantity for every line in ONE
 * query rather than one per transfer.
 */
async function mapRows(rows: Array<Parameters<typeof mapRow>[0]>): Promise<TransferRow[]> {
  const landed = await loadTransferLineLandedQty(db, rows.flatMap((row) => row.lines).map((line) => ({
    id: line.id,
    qtyReceived: line.qtyReceived as never,
  })))
  return Promise.all(rows.map((row) => mapRow(row, landed)))
}

async function mapRow(t: {
  id: string
  reference: string
  fromWarehouseId: string
  toWarehouseId: string
  status: string
  notes: string | null
  skipWmsGoodsIn: boolean
  skipWmsGoodsInById: string | null
  scannerParcel: boolean
  courier: string | null
  trackingNumber: string | null
  dispatchedAt: Date | null
  completedAt: Date | null
  createdAt: Date
  fromWarehouse: { code: string; name: string }
  toWarehouse: { code: string; name: string }
  lines: { id: string; productId: string; sku: string; productName: string; qty: unknown; qtyReceived: unknown }[]
}, landedByLineId?: ReadonlyMap<string, TransferLineLandedQty>): Promise<TransferRow> {
  const landed = landedByLineId ?? await loadTransferLineLandedQty(db, t.lines.map((line) => ({
    id: line.id,
    qtyReceived: line.qtyReceived as never,
  })))
  const skipSetBy = t.skipWmsGoodsIn && t.skipWmsGoodsInById
    ? await db.user.findUnique({ where: { id: t.skipWmsGoodsInById }, select: { name: true } })
    : null
  return {
    id: t.id,
    reference: t.reference,
    fromWarehouseId: t.fromWarehouseId,
    fromWarehouseCode: t.fromWarehouse.code,
    fromWarehouseName: t.fromWarehouse.name,
    toWarehouseId: t.toWarehouseId,
    toWarehouseCode: t.toWarehouse.code,
    toWarehouseName: t.toWarehouse.name,
    status: t.status as TransferRow['status'],
    notes: t.notes,
    skipWmsGoodsIn: t.skipWmsGoodsIn,
    skipWmsGoodsInByName: skipSetBy?.name ?? null,
    scannerParcel: t.scannerParcel,
    courier: t.courier,
    trackingNumber: t.trackingNumber,
    dispatchedAt: t.dispatchedAt?.toISOString() ?? null,
    completedAt: t.completedAt?.toISOString() ?? null,
    createdAt: t.createdAt.toISOString(),
    lines: t.lines.map((l) => ({
      id: l.id,
      productId: l.productId,
      sku: l.sku,
      productName: l.productName,
      qty: Number(l.qty),
      qtyReceived: Number(l.qtyReceived),
      landedQty: requireLandedQty(landed, l.id).qtyNumber,
      outstandingQty: transferLineOutstandingQty(l.qty as never, requireLandedQty(landed, l.id)).toNumber(),
    })),
  }
}


// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

/** The newest `limit` transfers, plus `includeId` (the one a link names) when it is older than those. */
export async function getTransfers(limit = 200, includeId?: string): Promise<TransferRow[]> {
  await requireInternalUser()
  const rows = await db.stockTransfer.findMany({
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: TRANSFER_SELECT,
  })
  if (typeof includeId === 'string' && includeId && !rows.some((row) => row.id === includeId)) {
    const named = await db.stockTransfer.findUnique({ where: { id: includeId }, select: TRANSFER_SELECT })
    if (named) rows.push(named)
  }
  return mapRows(rows)
}

/** The draft-saving side of the confirmation: the warning to answer with, or the products a save may let through. */
async function checkReservedForDraft(
  fromWarehouseId: string,
  lines: TransferLine[],
  confirmed: ConfirmedRelease[] | 'any',
): Promise<{ warning: ReservedStockWarning } | { releasable: ReadonlySet<string> }> {
  const warning = await previewReservedRelease(fromWarehouseId, lines, STOCK_TX_OPTIONS)
  if (!warning) return { releasable: new Set() }
  if (confirmed !== 'any' && !warningMatches(confirmed, warning)) return { warning }
  return { releasable: new Set(warning.shortfalls.map((s) => s.productId)) }
}

// ---------------------------------------------------------------------------
// Create (Draft)
// ---------------------------------------------------------------------------

async function logSkipWmsGoodsIn(transferId: string, row: Pick<TransferRow, 'reference' | 'fromWarehouseName' | 'toWarehouseName'>) {
  await logActivity({
    entityType: 'STOCK_TRANSFER',
    entityId: transferId,
    action: 'skip_wms_goods_in',
    tag: 'stock',
    description: `Transfer ${row.reference} from ${row.fromWarehouseName} to ${row.toWarehouseName} is booked without a goods-in notice: the units are already in the destination warehouse system, so no ASN is raised`,
    metadata: { reference: row.reference, skipWmsGoodsIn: true },
  })
}

/**
 * `skipWmsGoodsIn`: book the move in IMS without raising a goods-in notice (ASN) in the warehouse system, because the units are already in the
 * destination warehouse system. Only from a binding's returns warehouse into that binding's warehouse (see lib/domain/wms/transfer-skip-goods-in.ts).
 */
export type TransferOptions = {
  skipWmsGoodsIn?: boolean
  /** The reservation releases the operator confirmed (see `needsReservedConfirm`). */
  confirmReservedReleases?: ConfirmedRelease[]
}

export async function createTransfer(
  fromWarehouseId: string,
  toWarehouseId: string,
  lines: TransferLine[],
  notes?: string,
  reference?: string,
  options?: TransferOptions,
  system?: SystemImportContext,
): Promise<TransferResult> {
  // A system-actor context (the Qoblex delta sync) replaces the session check; anything that is not the real capability takes the permission check, so a forged argument fails closed.
  let session: Awaited<ReturnType<typeof requirePermission>> | null = null
  if (system?.systemImportToken !== SYSTEM_IMPORT) session = await requirePermission('stock_control.transfer')
  if (fromWarehouseId === toWarehouseId) {
    return { message: 'Source and destination warehouses must be different.' }
  }
  const parsed = z.array(transferLineSchema).safeParse(lines)
  if (!parsed.success) {
    return { message: parsed.error.issues[0]?.message ?? 'Invalid transfer line.' }
  }
  const validLines = parsed.data.filter((l) => l.qty > 0 && l.productId)
  if (validLines.length === 0) {
    return { message: 'Add at least one product with a quantity.' }
  }
  if (reference?.trim()) {
    const existing = await db.stockTransfer.findUnique({
      where: { reference: reference.trim() },
      select: { id: true },
    })
    if (existing) {
      return { message: `Transfer ${reference.trim()} already exists.` }
    }
  }
  const transferProducts = await db.product.findMany({
    where: { id: { in: [...new Set(validLines.map((line) => line.productId))] } },
    select: { id: true, sku: true, name: true, lifecycleStatus: true },
  })
  if (transferProducts.some((product) => !isOperationalProductStatus(product.lifecycleStatus))) {
    return { message: 'Archived products cannot be transferred.' }
  }
  // o3qo: re-derive sku/productName from the product record (never trust the
  // client-supplied values) and reject any line whose product doesn't exist.
  const productInfoMap = new Map(transferProducts.map((p) => [p.id, p]))
  if (validLines.some((l) => !productInfoMap.has(l.productId))) {
    return { message: 'Invalid product in transfer.' }
  }

  const skipWmsGoodsIn = options?.skipWmsGoodsIn === true
  if (skipWmsGoodsIn) {
    const refusal = await validateSkipWmsGoodsIn(db, { fromWarehouseId, toWarehouseId })
    if (refusal) return { message: refusal }
  }

  try {
    // vp70: an auto-generated reference (TRF-YYYYMMDD-<4 base36>) can collide on a
    // busy day; retry with a fresh one on a unique-constraint (P2002) violation.
    // An explicit caller-supplied reference is not retried (its uniqueness was
    // pre-checked and a clash should surface).
    const useAutoReference = !reference?.trim()
    const maxAttempts = useAutoReference ? 5 : 1
    const reservedCheck = await checkReservedForDraft(
      fromWarehouseId,
      validLines,
      system?.systemImportToken === SYSTEM_IMPORT ? 'any' : options?.confirmReservedReleases ?? [],
    )
    if ('warning' in reservedCheck) {
      return { message: new TransferNeedsReservedConfirmation(reservedCheck.warning).message, needsReservedConfirm: reservedCheck.warning }
    }

    const createOnce = () => db.$transaction(async (tx) => {
      await validateTransferAvailability(tx, fromWarehouseId, validLines, reservedCheck.releasable)
      return tx.stockTransfer.create({
        data: {
          reference: reference?.trim() || makeReference(),
          fromWarehouseId,
          toWarehouseId,
          notes: notes || null,
          skipWmsGoodsIn,
          skipWmsGoodsInById: skipWmsGoodsIn ? session?.user.id ?? null : null,
          lines: {
            create: validLines.map((l) => ({
              productId: l.productId,
              sku: productInfoMap.get(l.productId)!.sku,
              productName: productInfoMap.get(l.productId)!.name,
              qty: l.qty,
            })),
          },
        },
        select: TRANSFER_SELECT,
      })
    }, STOCK_TX_OPTIONS)

    let transfer: Awaited<ReturnType<typeof createOnce>> | null = null
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        transfer = await createOnce()
        break
      } catch (e) {
        // Only retry a unique-constraint (P2002) collision on the `reference`
        // field — don't mask any other (future/nested) unique violation.
        // o3d-5od: this used to read `meta.target`, which the pg driver adapter never
        // populates, so the auto-reference retry never actually fired and a colliding
        // generated reference failed the whole action.
        const isReferenceCollision = uniqueViolationTargetsField(e, 'reference')
        if (useAutoReference && attempt < maxAttempts && isReferenceCollision) continue
        throw e
      }
    }
    if (!transfer) throw new Error('Failed to create transfer after reference retries.')
    if (system?.systemImportToken !== SYSTEM_IMPORT) revalidatePath('/stock-control/transfers')

    const mapped = await mapRow(transfer)
    await logActivity(withSystemActor({
      entityType: 'STOCK_TRANSFER',
      entityId: transfer.id,
      action: 'created',
      tag: 'stock',
      description: `Created transfer from ${mapped.fromWarehouseName} to ${mapped.toWarehouseName}`,
    }, system))
    if (skipWmsGoodsIn) await logSkipWmsGoodsIn(transfer.id, mapped)

    return { success: true, transfer: mapped }
  } catch (e) {
    console.error(e)

    await logActivity(withSystemActor({
      entityType: 'STOCK_TRANSFER',
      action: 'create_failed',
      tag: 'stock',
      level: 'ERROR',
      description: e instanceof Error ? e.message : 'Failed to create transfer.',
    }, system))

    return { message: e instanceof Error ? e.message : 'Failed to create transfer.' }
  }
}

// ---------------------------------------------------------------------------
// Update Draft (lines + notes)
// ---------------------------------------------------------------------------

export async function updateTransferDraft(
  id: string,
  fromWarehouseId: string,
  toWarehouseId: string,
  lines: TransferLine[],
  notes?: string,
  options?: TransferOptions,
): Promise<TransferResult> {
  const session = await requirePermission('stock_control.transfer')
  if (fromWarehouseId === toWarehouseId) {
    return { message: 'Source and destination warehouses must be different.' }
  }
  const parsed = z.array(transferLineSchema).safeParse(lines)
  if (!parsed.success) {
    return { message: parsed.error.issues[0]?.message ?? 'Invalid transfer line.' }
  }
  const validLines = parsed.data.filter((l) => l.qty > 0 && l.productId)
  if (validLines.length === 0) {
    return { message: 'Add at least one product with a quantity.' }
  }
  const transferProducts = await db.product.findMany({
    where: { id: { in: [...new Set(validLines.map((line) => line.productId))] } },
    select: { id: true, sku: true, name: true, lifecycleStatus: true },
  })
  if (transferProducts.some((product) => !isOperationalProductStatus(product.lifecycleStatus))) {
    return { message: 'Archived products cannot be transferred.' }
  }
  // o3qo: re-derive sku/productName from the product record (never trust the
  // client-supplied values) and reject any line whose product doesn't exist.
  const productInfoMap = new Map(transferProducts.map((p) => [p.id, p]))
  if (validLines.some((l) => !productInfoMap.has(l.productId))) {
    return { message: 'Invalid product in transfer.' }
  }

  const skipWmsGoodsIn = options?.skipWmsGoodsIn === true
  if (skipWmsGoodsIn) {
    const refusal = await validateSkipWmsGoodsIn(db, { fromWarehouseId, toWarehouseId })
    if (refusal) return { message: refusal }
  }

  try {
    const existing = await db.stockTransfer.findUnique({ where: { id }, select: { status: true, skipWmsGoodsIn: true, skipWmsGoodsInById: true } })
    if (!existing) return { message: 'Transfer not found.' }
    if (existing.status !== 'DRAFT') return { message: 'Only draft transfers can be edited.' }

    const reservedCheck = await checkReservedForDraft(fromWarehouseId, validLines, options?.confirmReservedReleases ?? [])
    if ('warning' in reservedCheck) {
      return { message: new TransferNeedsReservedConfirmation(reservedCheck.warning).message, needsReservedConfirm: reservedCheck.warning }
    }

    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM stock_transfers WHERE id = ${id} FOR UPDATE`
      const lockedTransfer = await tx.stockTransfer.findUnique({ where: { id }, select: { status: true, parcelOpenKey: true } })
      if (!lockedTransfer) throw new Error('Transfer not found.')
      if (lockedTransfer.status !== 'DRAFT') throw new Error('Only draft transfers can be edited.')
      await validateTransferAvailability(tx, fromWarehouseId, validLines, reservedCheck.releasable)
      await tx.stockTransferLine.deleteMany({ where: { transferId: id } })
      await tx.stockTransfer.update({
        where: { id },
        data: {
          fromWarehouseId,
          toWarehouseId,
          notes: notes || null,
          skipWmsGoodsIn,
          // A draft moved to other warehouses is no longer a parcel to the 3PL.
          ...(lockedTransfer.parcelOpenKey && lockedTransfer.parcelOpenKey !== parcelOpenKey(fromWarehouseId, toWarehouseId)
            ? { parcelOpenKey: null, scannerParcel: false }
            : {}),
          // Who set it: kept while the flag stays on, otherwise (re)recorded for a newly set flag and cleared when turned off.
          skipWmsGoodsInById: skipWmsGoodsIn ? (existing.skipWmsGoodsIn ? existing.skipWmsGoodsInById : session.user.id) : null,
          lines: {
            create: validLines.map((l) => ({
              productId: l.productId,
              sku: productInfoMap.get(l.productId)!.sku,
              productName: productInfoMap.get(l.productId)!.name,
              qty: l.qty,
            })),
          },
        },
      })
    })

    const updated = await db.stockTransfer.findUniqueOrThrow({ where: { id }, select: TRANSFER_SELECT })
    revalidatePath('/stock-control/transfers')

    await logActivity({
      entityType: 'STOCK_TRANSFER',
      entityId: id,
      action: 'updated',
      tag: 'stock',
      description: 'Updated transfer draft',
    })
    const updatedRow = await mapRow(updated)
    if (skipWmsGoodsIn && !existing.skipWmsGoodsIn) await logSkipWmsGoodsIn(id, updatedRow)
    if (!skipWmsGoodsIn && existing.skipWmsGoodsIn) {
      const setter = existing.skipWmsGoodsInById
        ? await db.user.findUnique({ where: { id: existing.skipWmsGoodsInById }, select: { name: true } })
        : null
      await logActivity({
        entityType: 'STOCK_TRANSFER',
        entityId: id,
        action: 'skip_wms_goods_in_cleared',
        tag: 'stock',
        description: `Transfer ${updatedRow.reference}: "book only, no goods-in notice" was cleared (it had been set by ${setter?.name ?? 'an unknown user'}); it is no longer protected from a goods-in notice`,
        metadata: { reference: updatedRow.reference, skipWmsGoodsIn: false, previouslySetById: existing.skipWmsGoodsInById },
      })
    }

    return { success: true, transfer: updatedRow }
  } catch (e) {
    console.error(e)

    await logActivity({
      entityType: 'STOCK_TRANSFER',
      entityId: id,
      action: 'update_failed',
      tag: 'stock',
      level: 'ERROR',
      description: e instanceof Error ? e.message : 'Failed to update transfer.',
    })

    return { message: e instanceof Error ? e.message : 'Failed to update transfer.' }
  }
}

// ---------------------------------------------------------------------------
// Dispatch (DRAFT → IN_TRANSIT): books stock out of source warehouse
// ---------------------------------------------------------------------------

export async function dispatchTransfer(
  id: string,
  system?: SystemImportContext,
  confirm?: { confirmReservedReleases?: ConfirmedRelease[] },
): Promise<TransferResult> {
  try {
    if (system?.systemImportToken !== SYSTEM_IMPORT) await requirePermission('stock_control.transfer')
    // A system actor records a move that has already happened, so it confirms for itself; anyone else must send back the releases they were shown.
    const reservedStock = system?.systemImportToken === SYSTEM_IMPORT
      ? { acceptAny: true as const }
      : { confirmed: confirm?.confirmReservedReleases ?? [] }
    const released = await db.$transaction((tx) => dispatchTransferInTx(tx, id, { reservedStock }), STOCK_TX_OPTIONS)

    if (system?.systemImportToken !== SYSTEM_IMPORT) {
      revalidatePath('/stock-control/transfers')
      revalidatePath('/inventory')
      if (released.length > 0) {
        revalidatePath('/sales')
        for (const orderId of new Set(released.map((r) => r.orderId))) revalidatePath(`/sales/${orderId}`)
      }
    }

    const dispatched = await db.stockTransfer.findUnique({
      where: { id },
      select: { reference: true, fromWarehouseId: true, fromWarehouse: { select: { name: true } }, toWarehouse: { select: { name: true } }, lines: { select: { id: true } } },
    })
    await logActivity(withSystemActor({
      entityType: 'STOCK_TRANSFER',
      entityId: id,
      action: 'dispatched',
      tag: 'stock',
      description: `Dispatched transfer from ${dispatched?.fromWarehouse.name ?? id} to ${dispatched?.toWarehouse.name ?? id}`,
    }, system))
    await logActivity(withSystemActor({
      entityType: 'STOCK_ADJUSTMENT',
      entityId: id,
      action: 'transfer_out',
      tag: 'stock',
      description: `Transfer ${dispatched?.reference ?? id}: dispatched ${dispatched?.lines.length ?? 0} items from ${dispatched?.fromWarehouse.name ?? id}`,
    }, system))
    const transferProducts = await db.stockTransferLine.findMany({
      where: { transferId: id },
      select: { productId: true },
    })
    const dispatchedProductIds = [...new Set(transferProducts.map((line) => line.productId))]
    const sourceWarehouseId = dispatched?.fromWarehouseId ?? null

    if (sourceWarehouseId) {
      try {
        await releaseOverallocations(
          dispatchedProductIds.map((productId) => ({ productId, warehouseId: sourceWarehouseId })),
          { source: 'transfer_dispatch', referenceId: id, referenceLabel: `transfer dispatch ${dispatched?.reference ?? id}` },
        )
      } catch (rebalanceError) {
        console.error(rebalanceError)
      }
    }

    // Orders that lost a reservation above are covered from other stock now, oldest first, instead of waiting for the reallocation sweep.
    // Orders the warehouse already holds are refused by the allocation itself while their "Stock moved" task is open.
    if (released.length > 0) {
      try {
        await allocateBackordersForProducts([...new Set(released.map((r) => r.productId))], {
          source: 'transfer_dispatch',
          referenceId: id,
          referenceLabel: `transfer dispatch ${dispatched?.reference ?? id}`,
          queueStockSync: system?.systemImportToken !== SYSTEM_IMPORT,
        })
      } catch (allocError) {
        console.error(allocError)
      }
    }

    // A system actor (the Qoblex delta sync) queues no outbound stock push: the stores stay as the held settings leave them.
    if (system?.systemImportToken !== SYSTEM_IMPORT) try {
      await enqueueStockSync(dispatchedProductIds, 'IMS_CHANGE')
    } catch (syncError) {
      console.error(syncError)
    }

    return released.length > 0 ? { success: true, releasedReservations: released } : { success: true }
  } catch (e: unknown) {
    // Not a failure: nothing changed, and the operator is asked.
    if (e instanceof TransferNeedsReservedConfirmation) return { message: e.message, needsReservedConfirm: e.warning }
    console.error(e)
    const msg = toInventoryConstraintMessage(e, 'Failed to dispatch transfer.')

    await logActivity(withSystemActor({
      entityType: 'STOCK_TRANSFER',
      entityId: id,
      action: 'dispatch_failed',
      tag: 'stock',
      level: 'ERROR',
      description: msg,
    }, system))

    return { message: msg }
  }
}

// ---------------------------------------------------------------------------
// Receive (IN_TRANSIT → RECEIVED): books stock into destination warehouse
// ---------------------------------------------------------------------------



export async function receiveTransfer(id: string, system?: SystemImportContext): Promise<TransferResult> {
  try {
    if (system?.systemImportToken !== SYSTEM_IMPORT) await requirePermission('stock_control.transfer')
    await db.$transaction((tx) => receiveTransferInTx(tx, id), STOCK_TX_OPTIONS)

    if (system?.systemImportToken !== SYSTEM_IMPORT) {
      revalidatePath('/stock-control/transfers')
      revalidatePath('/inventory')
    }

    const received = await db.stockTransfer.findUnique({
      where: { id },
      select: { reference: true, toWarehouse: { select: { name: true } }, lines: { select: { id: true } } },
    })
    await logActivity(withSystemActor({
      entityType: 'STOCK_TRANSFER',
      entityId: id,
      action: 'received',
      tag: 'stock',
      description: `Received transfer at ${received?.toWarehouse.name ?? id}`,
    }, system))
    await logActivity(withSystemActor({
      entityType: 'STOCK_ADJUSTMENT',
      entityId: id,
      action: 'transfer_in',
      tag: 'stock',
      description: `Transfer ${received?.reference ?? id}: received ${received?.lines.length ?? 0} items at ${received?.toWarehouse.name ?? id}`,
    }, system))
    const receivedTransferProducts = await db.stockTransferLine.findMany({
      where: { transferId: id },
      select: { productId: true },
    })
    const receivedProductIds = [...new Set(receivedTransferProducts.map((line) => line.productId))]

    try {
      await allocateBackordersForProducts(receivedProductIds, {
        source: 'transfer_receive',
        referenceId: id,
        referenceLabel: `transfer receive ${received?.reference ?? id}`,
      })
    } catch (allocError) {
      console.error(allocError)
    }

    // A system actor (the Qoblex delta sync) queues no outbound stock push: the stores stay as the held settings leave them.
    if (system?.systemImportToken !== SYSTEM_IMPORT) try {
      await enqueueStockSync(receivedProductIds, 'IMS_CHANGE')
    } catch (syncError) {
      console.error(syncError)
    }

    return { success: true }
  } catch (e: unknown) {
    console.error(e)
    const msg = toInventoryConstraintMessage(e, 'Failed to receive transfer.')

    await logActivity(withSystemActor({
      entityType: 'STOCK_TRANSFER',
      entityId: id,
      action: 'receive_failed',
      tag: 'stock',
      level: 'ERROR',
      description: msg,
    }, system))

    return { message: msg }
  }
}

const partialReceiptInputSchema = z
  .array(
    z.object({
      lineId: z.string().min(1),
      qty: z.number().refine(Number.isFinite, 'qty must be a finite number').positive('qty must be greater than zero'),
    }),
  )
  .min(1, 'Select at least one line to receive')

/**
 * Receive PART of an in-transit transfer: book the operator-specified per-line
 * quantities (capped at each line's remaining) into the destination, leaving the
 * transfer IN_TRANSIT until every line is fully received. Shares the per-line
 * receipt + FIFO recreation with receiveTransfer (applyTransferLineReceipt).
 */
export async function receiveTransferPartial(id: string, lineDeltas: unknown, submissionToken: unknown): Promise<TransferResult> {
  try {
    await requirePermission('stock_control.transfer')

    const parsed = partialReceiptInputSchema.safeParse(lineDeltas)
    if (!parsed.success) {
      return { message: parsed.error.issues[0]?.message ?? 'Invalid receive request.' }
    }
    const requested = parsed.data
    // Client-supplied per-submit token makes each line's receipt idempotent, so a
    // retry/double-submit of the same partial cannot double-book stock.
    const token = typeof submissionToken === 'string' ? submissionToken.trim().slice(0, 100) : ''
    if (!token) return { message: 'Missing receive token — refresh and try again.' }

    let receivedProductIds: string[] = []
    let bookedCount = 0
    // Lines where more was entered than was still outstanding under the lock, so the operator is told the figure was reduced.
    let shortfalls: string[] = []
    await db.$transaction(async (tx) => {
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
      if (!transfer) throw new Error('Transfer not found')
      if (transfer.status !== 'IN_TRANSIT') throw new Error('Only in-transit transfers can be partially received.')

      const lineById = new Map(transfer.lines.map((l) => [l.id, l]))
      // Fail loudly on lines that aren't part of this transfer (no silent skip).
      for (const item of requested) {
        if (!lineById.has(item.lineId)) throw new Error(`Transfer line ${item.lineId} is not part of this transfer.`)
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
      const { plan } = planTransferPartialReceipt(
        transfer.lines.map((l) => ({ id: l.id, qty: Number(l.qty), landed: requireLandedQty(landedByLineId, l.id) })),
        requested.map((r) => ({ lineId: r.lineId, qty: r.qty })),
      )
      shortfalls = requested.flatMap((item) => {
        const line = lineById.get(item.lineId)!
        const outstanding = transferLineOutstandingQty(line.qty, requireLandedQty(landedByLineId, line.id))
        return toDecimal(item.qty).gt(outstanding) ? [`${line.sku}: ${item.qty} entered, ${outstanding.toNumber()} still outstanding`] : []
      })
      // Empty plan = the selected lines are already fully received (e.g. an
      // idempotent retry whose first submit completed them) — a no-op success,
      // not an error.
      const planProductIds = [...new Set(plan.map((p) => lineById.get(p.lineId)!.productId))]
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
          idempotencyKey: `transfer-partial:${token}:${line.id}`,
        })
        if (!booked) continue // retry of an already-booked line — don't double-count

        await tx.stockTransferLine.update({
          where: { id: line.id },
          data: { qtyReceived: addMoney(qtyReceivedDecimal, receiveDecimal).toFixed(4) },
        })
        bookedCount++
      }

      receivedProductIds = planProductIds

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
      const allReceived = updatedLines.every((l) => isTransferLineFullyLanded(l.qty, requireLandedQty(updatedLanded, l.id)))
      if (allReceived) {
        const closed = await tx.stockTransfer.updateMany({
          where: { id, status: 'IN_TRANSIT' },
          data: { status: 'RECEIVED', completedAt: transfer.completedAt ?? new Date() },
        })
        if (closed.count === 0) throw new Error('Transfer was already received')
      }
    }, STOCK_TX_OPTIONS)

    // Nothing newly booked (idempotent retry, or lines already fully received):
    // succeed quietly without a redundant receive activity or stock re-sync.
    const message = shortfalls.length > 0
      ? `Some of the quantity entered had already been received, so only what was outstanding could be taken (${shortfalls.join('; ')}).`
      : undefined
    if (bookedCount === 0) return { success: true, message }

    revalidatePath('/stock-control/transfers')
    revalidatePath('/inventory')

    const after = await db.stockTransfer.findUnique({
      where: { id },
      select: { reference: true, status: true, toWarehouse: { select: { name: true } } },
    })
    const fullyReceived = after?.status === 'RECEIVED'
    await logActivity({
      entityType: 'STOCK_TRANSFER',
      entityId: id,
      action: fullyReceived ? 'received' : 'partially_received',
      tag: 'stock',
      description: `${fullyReceived ? 'Received' : 'Partially received'} transfer ${after?.reference ?? id} at ${after?.toWarehouse.name ?? id}`,
    })

    try {
      await allocateBackordersForProducts(receivedProductIds, {
        source: 'transfer_receive',
        referenceId: id,
        referenceLabel: `transfer partial receive ${after?.reference ?? id}`,
      })
    } catch (allocError) {
      console.error(allocError)
    }
    try {
      await enqueueStockSync(receivedProductIds, 'IMS_CHANGE')
    } catch (syncError) {
      console.error(syncError)
    }

    return { success: true, message }
  } catch (e: unknown) {
    console.error(e)
    const msg = toInventoryConstraintMessage(e, 'Failed to receive transfer.')
    await logActivity({
      entityType: 'STOCK_TRANSFER',
      entityId: id,
      action: 'receive_failed',
      tag: 'stock',
      level: 'ERROR',
      description: msg,
    })
    return { message: msg }
  }
}

// ---------------------------------------------------------------------------
// Cancel (DRAFT only)
// ---------------------------------------------------------------------------

export async function cancelTransfer(id: string): Promise<TransferResult> {
  try {
    await requirePermission('stock_control.transfer')
    const existing = await db.stockTransfer.findUnique({ where: { id }, select: { status: true } })
    if (!existing) return { message: 'Transfer not found.' }
    const transition = validateStockTransferStatusTransition(existing.status, 'CANCELLED')
    if (!transition.success) return { message: transition.error }
    // The state machine also models IN_TRANSIT -> CANCELLED (cancelDispatchedTransfer), but the PLAIN cancel
    // performs no stock movement, so it is only safe from DRAFT. That restriction belongs here, not in the map.
    if (existing.status !== 'DRAFT') return { message: 'Only a draft transfer can be cancelled here; cancel a dispatched transfer with cancelDispatchedTransfer.' }

    // 7ddn: close the dispatch/cancel race. Without the lock + conditional guard, a
    // concurrent dispatchTransfer (DRAFT→IN_TRANSIT, which decrements source stock)
    // could be overwritten by this unconditional update, flipping IN_TRANSIT→CANCELLED
    // and stranding the already-dispatched stock with no compensating movement. Lock
    // the transfer row and transition only if it is still DRAFT, mirroring the other
    // state mutations (dispatch/receive). The pre-checks above stay for nice messages;
    // this conditional update is the authoritative guard.
    const cancelled = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM stock_transfers WHERE id = ${id} FOR UPDATE`
      const updated = await tx.stockTransfer.updateMany({
        where: { id, status: 'DRAFT' },
        data: { status: 'CANCELLED', parcelOpenKey: null },
      })
      return updated.count === 1
    }, STOCK_TX_OPTIONS)
    if (!cancelled) return { message: 'Transfer is no longer in a cancellable state.' }
    revalidatePath('/stock-control/transfers')

    await logActivity({
      entityType: 'STOCK_TRANSFER',
      entityId: id,
      action: 'cancelled',
      tag: 'stock',
      description: 'Cancelled transfer',
    })

    return { success: true }
  } catch (e) {
    console.error(e)

    await logActivity({
      entityType: 'STOCK_TRANSFER',
      entityId: id,
      action: 'cancel_failed',
      tag: 'stock',
      level: 'ERROR',
      description: e instanceof Error ? e.message : 'Failed to cancel transfer.',
    })

    return { message: 'Failed to cancel transfer.' }
  }
}

// ---------------------------------------------------------------------------
// Cancel dispatch (IN_TRANSIT → CANCELLED): compensating action that books the
// stranded stock back into the SOURCE warehouse when a dispatched transfer will
// never be received (audit-C5). The state machine intentionally does NOT allow
// IN_TRANSIT → CANCELLED for the plain cancel path (which performs no stock
// movement); this dedicated action restores stock + cost layers from the
// dispatch-time snapshot, so it owns its own guard and conditional update.
// ---------------------------------------------------------------------------

export async function cancelDispatchedTransfer(id: string): Promise<TransferResult> {
  try {
    await requirePermission('stock_control.transfer')
    let restoredLineCount = 0
    let linesMissingCostLayers = 0
    let closedAsns: ClosedTransferAsn[] = []
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM stock_transfers WHERE id = ${id} FOR UPDATE`
      const transfer = await tx.stockTransfer.findUnique({
        where: { id },
        select: { ...TRANSFER_SELECT, status: true },
      })
      if (!transfer) throw new Error('Transfer not found')
      if (transfer.status !== 'IN_TRANSIT') {
        throw new Error('Only an in-transit transfer can have its dispatch cancelled')
      }
      const cancelTransition = validateStockTransferStatusTransition(transfer.status, 'CANCELLED')
      if (!cancelTransition.success) throw new Error(cancelTransition.error)

      // STEP 3 of the lock order, before the line locks (step 4) below. Closes the transfer's open ASN in IMS so it
      // stops holding align-down and cannot be booked against a cancelled parent (o3d-hqvrp.120). No warehouse write.
      closedAsns = await closeTransferAsnsForDispatchCancel(tx, { transferId: id, transferReference: transfer.reference, now: new Date() })

      const lines = await tx.stockTransferLine.findMany({
        where: { transferId: id },
        select: { id: true, productId: true, qty: true, qtyReceived: true, costLayerSnapshot: true },
      })

      // STEP 4 of the global transfer/ASN lock order (6oyu.19, Codex round-9).
      //
      // This path never WRITES these rows, but it reads them — through
      // `loadTransferLineLandedQty` immediately below — and then restores the full
      // outstanding line quantity to source on the strength of that read. An
      // alignment crediting `qtyAccountedViaSnapshot` between the read and the
      // restore makes the answer stale in the one direction that duplicates stock:
      // "nothing has landed" when units just did. The transfer lock above already
      // serialises this against alignment, which now takes that lock first; this
      // second lock is what stops the same staleness arriving from the WMS webhook
      // book-in, which holds no transfer lock until it has these rows.
      await lockWmsAsnLineMapsForTransferLines(tx, lines.map((line) => line.id))

      // A partly-landed transfer (a WMS webhook book-in, a manual partial receipt or
      // a WMS stock-sync alignment has already brought some units to rest and laid
      // their cost layers) cannot be cleanly cancel-dispatched: restoring the
      // remainder to source while leaving the landed units where they are would
      // split the transfer across both warehouses under a CANCELLED status. Close
      // such a transfer out via the receive path instead.
      //
      // 6oyu.19 (Codex round-6 HIGH-1): this asked `qtyReceived > 0` alone, which is
      // ZERO for a line the stock-sync ALIGNMENT landed — that path increments
      // `wms_asn_line_maps.qtyAccountedViaSnapshot` and never touches the transfer
      // line. The guard passed, the restore below created a SECOND replacement cost
      // layer linked to the same source layer, and a later landed-cost revaluation
      // propagated into both and posted the inventory reclassification twice. It now
      // asks the one definition of "already landed", which counts both routes.
      const landedByLineId = await loadTransferLineLandedQty(tx, lines)
      if (lines.some((line) => hasAnyLandedQty(requireLandedQty(landedByLineId, line.id)))) {
        throw new Error('This transfer has already been partly received — finish receiving it instead of cancelling the dispatch.')
      }

      const productIds = [...new Set(lines.map((line) => line.productId))]
      if (productIds.length > 0) {
        await tx.stockLevel.createMany({
          data: productIds.map((productId) => ({ productId, warehouseId: transfer.fromWarehouseId, quantity: 0 })),
          skipDuplicates: true,
        })
        await tx.$queryRaw`
          SELECT "productId", "warehouseId"
          FROM stock_levels
          WHERE "productId" = ANY(${productIds}::text[])
            AND "warehouseId" = ${transfer.fromWarehouseId}
          ORDER BY "productId", "warehouseId"
          FOR UPDATE
        `
      }

      for (const line of lines) {
        // Anything already landed is not stranded, so restore only the portion that
        // never arrived — measured with the same landed definition the guard above
        // uses, and sliced from the same offset, so the two can never disagree about
        // which units are still in transit.
        // 4ve5: subtract the Decimal(12,4) quantities in the Decimal engine, not via
        // JS floats, so the restored qty persisted back to the source movement, stock
        // level and value fields carries no IEEE-754 drift.
        const alreadyLanded = requireLandedQty(landedByLineId, line.id)
        const restoreQty = transferLineOutstandingQty(line.qty, alreadyLanded).toNumber()
        if (restoreQty <= 0) continue

        const snapshotSlice = sliceTransferSnapshotForReceipt({
          snapshot: line.costLayerSnapshot,
          alreadyLanded,
          qtyReceived: restoreQty,
        })
        // No snapshot (dispatched before snapshot tracking, or source had no FIFO
        // layers): stock is still restored but no source layers are recreated —
        // surface it so the stock/cost-layer reconciliation can be reviewed.
        if (snapshotSlice.length === 0) linesMissingCostLayers += 1
        const totalValueBase = snapshotSlice.reduce(
          (sum, entry) => addMoney(sum, multiplyMoney(entry.qty, entry.unitCostBase)),
          toDecimal(0),
        )

        await tx.stockMovement.create({
          data: {
            type: 'TRANSFER_IN',
            productId: line.productId,
            fromWarehouseId: null,
            toWarehouseId: transfer.fromWarehouseId,
            qty: restoreQty.toString(),
            note: `Transfer ${transfer.reference} dispatch cancelled — restored ${restoreQty} to source`,
            referenceType: 'StockTransfer',
            referenceId: id,
            ...buildStockMovementValueFieldsFromTotal({ qty: restoreQty, totalValueBase }),
          },
        })
        await tx.stockLevel.upsert({
          where: { productId_warehouseId: { productId: line.productId, warehouseId: transfer.fromWarehouseId } },
          create: { productId: line.productId, warehouseId: transfer.fromWarehouseId, quantity: restoreQty.toString() },
          update: { quantity: { increment: restoreQty } },
        })

        // Recreate FIFO layers at the SOURCE from the snapshot slice (mirrors the
        // destination recreation in receiveTransfer, targeting fromWarehouseId).
        // Note: the ORIGINAL layers consumed at dispatch are NOT un-consumed; this
        // creates equivalent replacement layers (same cost basis + source-line
        // provenance), so source quantity reconciles with cost layers. Same shared
        // helper as the receipt path, for the same two guarantees: each replacement
        // layer is reachable by propagation, and the layers cover the whole restored
        // quantity (this path has no balancing step of its own, so a layer the helper
        // declined would leave the restored stock unlayered — Codex round-4 HIGH).
        //
        // It REFUSES a snapshot entry whose unit cost is negative (Codex round-5
        // HIGH, o3d-gd2f), creating nothing and aborting this transaction rather
        // than let the restore above commit alone. Do NOT wrap this call in a try
        // or a savepoint.
        //
        // A cancellation is the OTHER way in-transit units come to rest, and it posts
        // nothing either, by design (o3d-nrl4 PR B): a revaluation that landed mid-transit
        // already capitalised these units' share at revaluation time (DR Inventory / CR
        // Transit, via capitaliseInTransitResidue) and rewrote the snapshot the
        // replacement layers are costed from, so there is nothing owed. From here on the
        // units are in the replacement layers, which propagation reaches.
        //
        // `bookedQty` is the restore increment above (Codex round-8 HIGH-1). This
        // path restores the FULL outstanding line quantity, and the snapshot can
        // cover less than that — a source that dispatched legacy/uncosted stock is
        // the ordinary case, and `linesMissingCostLayers` above counts only the
        // TOTALLY uncovered one. A partial shortfall used to pass the helper's
        // slice-scoped check and leave restored stock unlayered at the source.
        await recreateTransferCostLayersFromSnapshotSlice(
          tx,
          {
            productId: line.productId,
            warehouseId: transfer.fromWarehouseId,
            transferLineId: line.id,
            contextLabel: `transfer ${transfer.reference} dispatch cancellation`,
            bookedQty: restoreQty,
            uncostedShortfall: 'BALANCE_AT_ZERO_COST',
          },
          snapshotSlice,
        )
        restoredLineCount += 1
      }

      // Conditional status update — only from IN_TRANSIT (guards a concurrent receive).
      const updated = await tx.stockTransfer.updateMany({
        where: { id, status: 'IN_TRANSIT' },
        data: { status: 'CANCELLED', completedAt: new Date() },
      })
      if (updated.count === 0) throw new Error('Transfer is no longer in transit')
    }, STOCK_TX_OPTIONS)

    revalidatePath('/stock-control/transfers')
    revalidatePath('/inventory')

    const cancelled = await db.stockTransfer.findUnique({
      where: { id },
      select: { reference: true, fromWarehouseId: true, fromWarehouse: { select: { name: true } }, lines: { select: { productId: true } } },
    })
    await logActivity({
      entityType: 'STOCK_TRANSFER',
      entityId: id,
      action: 'dispatch_cancelled',
      tag: 'stock',
      level: 'WARNING',
      description: `Cancelled dispatch of transfer ${cancelled?.reference ?? id} — restored ${restoredLineCount} line(s) to ${cancelled?.fromWarehouse.name ?? 'source'}${linesMissingCostLayers > 0 ? ` (${linesMissingCostLayers} line(s) had no cost-layer snapshot — review reconciliation)` : ''}`,
      metadata: { reference: cancelled?.reference ?? id, restoredLineCount, linesMissingCostLayers, fromWarehouseId: cancelled?.fromWarehouseId ?? null, closedAsnIds: closedAsns.map((a) => a.externalAsnId) },
    })
    const asnNotice = describeClosedTransferAsns(cancelled?.reference ?? id, closedAsns)

    const restoredProductIds = [...new Set((cancelled?.lines ?? []).map((line) => line.productId))]
    if (restoredProductIds.length > 0) {
      try {
        await allocateBackordersForProducts(restoredProductIds, {
          source: 'transfer_cancel',
          referenceId: id,
          referenceLabel: `transfer dispatch cancel ${cancelled?.reference ?? id}`,
        })
      } catch (allocError) {
        console.error(allocError)
      }
      try {
        await enqueueStockSync(restoredProductIds, 'IMS_CHANGE')
      } catch (syncError) {
        console.error(syncError)
      }
    }

    return { success: true, ...(asnNotice ? { message: asnNotice } : {}) }
  } catch (e: unknown) {
    console.error(e)
    const msg = e instanceof TransferAsnBlocksDispatchCancelError ? e.message : toInventoryConstraintMessage(e, 'Failed to cancel transfer dispatch.')
    await logActivity({
      entityType: 'STOCK_TRANSFER',
      entityId: id,
      action: 'dispatch_cancel_failed',
      tag: 'stock',
      level: 'ERROR',
      description: msg,
    })
    return { message: msg }
  }
}
