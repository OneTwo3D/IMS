'use server'

import { revalidatePath } from 'next/cache'
import { cache } from 'react'
import { z } from 'zod'
import { db } from '@/lib/db'
import { logActivity, logActivityInTransaction } from '@/lib/activity-log'
import { requireInternalUser, requirePermission } from '@/lib/auth/server'
import { canViewDashboardCostFigures } from '@/lib/security/dashboard-cost-redaction'
import { wcFetch } from '@/lib/connectors/woocommerce/api'
import { accountingPostingVerdictForChart, getAccountingSettings } from '@/lib/accounting'
import { enqueueStockSync } from '@/lib/shopping'
import { getSettingValue } from '@/lib/settings-store'
import { allocateBackordersForProducts } from '@/lib/fulfillment/backorder-allocator'
import { releaseOverallocations } from '@/lib/fulfillment/overallocation-rebalancer'
import type { Prisma } from '@/app/generated/prisma/client'
import { cogsEntryDataFromConsumed, consumeFifoLayersStrict, createCostLayer, getAverageUnitCost, getHistoricalAverageUnitCost, lockStockLevelRow } from '@/lib/cost-layers'
import { decimalToNumber } from '@/lib/decimal'
import {
  buildStockLevelMap,
  isEmptyStockLevelMapScope,
  normalizeStockLevelMapScope,
  type StockLevelMap,
  type StockLevelMapScope,
} from '@/lib/domain/inventory/stock-level-map'
import { loadBundleAvailability } from '@/lib/products/bundle-availability'
import { toInventoryConstraintMessage } from '@/lib/domain/inventory/prisma-errors'
import { adjustmentJournalMayHaveReachedLedger, calculateAdjustmentStockDelta, assertAdjustmentEditFifoFeasible } from '@/lib/domain/inventory/stock-adjustment-edit'
import { addMoney, roundQuantity, toDecimal } from '@/lib/domain/math/decimal'
import {
  buildStockMovementValueFields,
  buildStockMovementValueFieldsFromConsumed,
} from '@/lib/domain/inventory/stock-movement-value'
import { applyStockAdjustment } from '@/lib/domain/inventory/stock-adjustment-apply'
import { logStockSideEffectFailure, runStockAdjustmentFollowUps } from '@/lib/domain/inventory/stock-adjustment-followups'
import {
  adjustmentEditRefusal,
  defaultCostCapMessage,
  editChangesValueRefusedMessage,
  getLatestLayerUnitCost,
  MAX_DEFAULT_COST_PAIRS,
  readStockAdjustmentReasonCostRequired,
} from '@/lib/domain/inventory/stock-adjustment-policy'

const STOCK_TX_OPTIONS = { maxWait: 5000, timeout: 20000 }

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AdjustmentFormState = {
  errors?: Record<string, string[]>
  message?: string
  success?: boolean
  /** The same submission had already been booked; nothing was written now. */
  replayed?: boolean
}

// applyOpeningStock (an internal transaction-scoped helper) was relocated to
// lib/domain/inventory/opening-stock.ts so it is not exposed as a server action.

// ---------------------------------------------------------------------------
// Single product adjustment
// ---------------------------------------------------------------------------

const adjustSchema = z.object({
  productId: z.string().min(1),
  warehouseId: z.string().min(1),
  qty: z.string().refine((v) => !isNaN(Number(v)) && Number(v) !== 0, {
    message: 'Quantity must be a non-zero number',
  }),
  reasonId: z.string().optional(),
  note: z.string().optional(),
  unitCostBase: z.string().optional().refine(
    (v) => v == null || v === '' || (!isNaN(Number(v)) && Number(v) >= 0),
    { message: 'Unit cost must be zero or greater' },
  ),
})

export async function adjustStock(
  _prev: AdjustmentFormState,
  formData: FormData
): Promise<AdjustmentFormState> {
  const session = await requirePermission('stock_control.adjust')
  const parsed = adjustSchema.safeParse({
    productId: formData.get('productId'),
    warehouseId: formData.get('warehouseId'),
    qty: formData.get('qty'),
    reasonId: formData.get('reasonId') || undefined,
    note: formData.get('note') || undefined,
    unitCostBase: formData.get('unitCostBase') || undefined,
  })

  if (!parsed.success) {
    return { errors: parsed.error.flatten().fieldErrors }
  }

  const { productId, warehouseId, qty, reasonId, note, unitCostBase } = parsed.data
  const unitCostBaseNum = unitCostBase != null && unitCostBase !== '' ? Number(unitCostBase) : undefined
  const qtyNum = Number(qty)
  // 0tr0: per-submission idempotency token from the form (hidden field). Dedups a
  // double-submit of this single adjustment; the movement key is derived from it +
  // the payload inside applyStockAdjustment.
  const idempotencyToken = (formData.get('idempotencyToken') || '').toString().trim() || undefined

  let logWarehouseName = ''
  let replayed = false

  // o3d-hqvrp.80 (flag, off by default): a removal into reserved stock releases the newest orders'
  // allocations in the same transaction instead of being refused.
  const releaseReservedForRemoval = qtyNum < 0 && (await getSettingValue('stock_adjustment_release_reserved')) === 'true'

  // A change of the stock level to a new figure (changeStockLevel): one request key, and the figure it was made from.
  const levelFrom = formData.get('levelFrom')
  const levelTo = formData.get('levelTo')

  try {
    const levelChange = typeof levelFrom === 'string' && typeof levelTo === 'string'
      ? { fromQty: toDecimal(levelFrom), toQty: toDecimal(levelTo) }
      : undefined
    await db.$transaction(async (tx) => {
      const applied = await applyStockAdjustment({
        tx,
        releaseReservedForRemoval,
        levelChange,
        // Sent by scrapStock for the handheld scanner; it can only refuse more.
        respectHolds: formData.get('respectHolds') === 'true',
        productId,
        warehouseId,
        qty: qtyNum,
        reasonId,
        note,
        unitCostBase: unitCostBaseNum,
        idempotencyToken,
        // Goods in: one request key books at most once, even if a retry carries different content.
        tokenBooksOnce: formData.get('idempotencyScope') === 'request',
      })
      logWarehouseName = applied.warehouseName
      replayed = applied.replayed === true
      // Commits or rolls back with the booking: a repeat writes nothing, so an entry written afterwards could be lost for good.
      if (!replayed) {
        await logActivityInTransaction(tx, {
          userId: session.user.id,
          entityType: 'STOCK_ADJUSTMENT',
          entityId: productId,
          action: 'adjusted',
          tag: 'stock',
          description: `Adjusted stock for ${applied.productSku}: ${qtyNum} units at ${applied.warehouseName}`,
        })
      }
    }, STOCK_TX_OPTIONS)

    revalidatePath(`/inventory/${productId}`)
    revalidatePath('/stock-control')
    // Run on a repeat too: the first attempt may have stopped after its commit, before this.
    await runStockAdjustmentFollowUps({ productId, warehouseId, qty: qtyNum, warehouseName: logWarehouseName })
    return replayed ? { success: true, replayed: true } : { success: true }
  } catch (e) {
    const message = toInventoryConstraintMessage(e, 'Failed to save adjustment. Please try again.')
    console.error(e)

    await logActivity({
      entityType: 'STOCK_ADJUSTMENT',
      entityId: productId,
      action: 'adjusted',
      tag: 'stock',
      level: 'ERROR',
      description: message,
    })

    return { message }
  }
}

// ---------------------------------------------------------------------------
// Bulk adjustment (per-line warehouse + reason)
// ---------------------------------------------------------------------------

export type BulkAdjustLine = {
  productId: string
  warehouseId: string
  reasonId: string   // '' = no reason selected
  qty: number
  // Optional explicit base-currency unit cost for a positive line. Required (per
  // cogs-audit scjz.2) when the product has no derivable cost basis, otherwise the
  // line throws rather than booking £0 stock. Omit to use the derived average.
  unitCostBase?: number | null
  // tllm: a stable per-line identity from the client (a dialog-session key that
  // survives retries of the same submission, unlike array position). Combined with
  // the submission token it gives each line a distinct, retry-stable idempotency key
  // — so two lines with identical content don't collapse to a single movement, and
  // removing/reordering a line on retry can't shift another line's key.
  lineId: string
  // vzlk-2a: optional per-line free-text note (combined with the reason name on the
  // movement, mirroring the single adjustment form).
  note?: string | null
}

export type BulkAdjustFormState = {
  message?: string
  success?: boolean
  count?: number
}

// rfdl: schema for a bulk-adjust line. qty must be finite (0 lines are filtered
// out, not rejected, to match the prior lenient behaviour); unitCostBase, when
// present, must be a finite number >= 0 (or null for the derived average).
const bulkAdjustLineSchema = z.object({
  productId: z.string().min(1, 'productId is required'),
  warehouseId: z.string().min(1, 'warehouseId is required'),
  reasonId: z.string(),
  // tllm: stable per-line id, restricted to idempotency-key-safe characters so it
  // can be composed into the per-line submission token without escaping.
  lineId: z.string().min(1, 'lineId is required').regex(/^[A-Za-z0-9._-]+$/, 'lineId has invalid characters'),
  note: z.string().max(500, 'Note must be 500 characters or fewer').nullable().optional(),
  qty: z.number().refine(Number.isFinite, 'qty must be a finite number'),
  unitCostBase: z
    .number()
    .refine(Number.isFinite, 'unitCostBase must be a finite number')
    .nonnegative('unitCostBase must be zero or greater')
    .nullable()
    .optional(),
})

export async function bulkAdjustStock(
  lines: BulkAdjustLine[],
  idempotencyToken?: string,
): Promise<BulkAdjustFormState> {
  const session = await requirePermission('stock_control.adjust')

  // rfdl: validate every line (parity with single adjustStock). Reject non-finite
  // qty, negative unitCostBase, and missing/non-string ids before any write.
  const parsed = z.array(bulkAdjustLineSchema).safeParse(lines)
  if (!parsed.success) {
    return { message: parsed.error.issues[0]?.message ?? 'Invalid bulk adjustment line.' }
  }
  const valid = parsed.data.filter((l) => l.qty !== 0 && l.productId && l.warehouseId)

  if (valid.length === 0) {
    return { message: 'No adjustments to save.' }
  }

  // Pre-fetch accounting settings ONCE for the whole batch (8biu: avoid a per-line
  // getAccountingSettings() inside the transaction loop). The reason name is resolved
  // per line inside applyStockAdjustment.
  const accountingSettings = await getAccountingSettings()
  // o3d-hqvrp.80 (flag, off by default). A one-line batch only: a longer one would take sales-order
  // locks after an earlier line's stock-level lock, against the sales_orders -> stock_levels order.
  const releaseReservedForRemoval = valid.length === 1
    && valid[0].qty < 0
    && (await getSettingValue('stock_adjustment_release_reserved')) === 'true'

  try {
    await db.$transaction(async (tx) => {
      // The lines this call booked; on a repeat of the submission there are none.
      const booked: typeof valid = []
      for (const line of valid) {
        const applied = await applyStockAdjustment({
          tx,
          releaseReservedForRemoval,
          productId: line.productId,
          warehouseId: line.warehouseId,
          qty: line.qty,
          reasonId: line.reasonId,
          // vzlk-2a: pass the per-line free-text note (not the reason name — that was
          // double-counted, since applyStockAdjustment already prefixes the reason
          // name, producing "Damaged: Damaged"). Now: reason name [+ ": <note>"].
          note: line.note ?? null,
          unitCostBase: line.unitCostBase,
          settings: accountingSettings,
          // 0tr0/tllm: per-line token = submission token + the line's STABLE client
          // id (not its array position). applyStockAdjustment then keys the movement
          // by a content fingerprint of that token + payload, so: a re-submitted batch
          // dedups line-for-line; two lines with identical content stay distinct; and
          // removing/reordering a line on retry can't shift a key onto another line.
          idempotencyToken: idempotencyToken ? `${idempotencyToken}.${line.lineId}` : undefined,
        })
        if (!applied.replayed) booked.push(line)
      }
      // In the booking's transaction, so it cannot be lost after the commit.
      if (booked.length > 0) {
        await logActivityInTransaction(tx, {
          userId: session.user.id,
          entityType: 'STOCK_ADJUSTMENT',
          action: 'bulk_adjusted',
          tag: 'stock',
          description: `Bulk adjusted stock for ${booked.length} products`,
          // 27f9: record per-line detail so a bulk adjustment is auditable line-by-line
          // (which product/warehouse/qty), not just an opaque "N products" summary.
          metadata: {
            lineCount: booked.length,
            lines: booked.map((l) => ({ productId: l.productId, warehouseId: l.warehouseId, qty: l.qty, reasonId: l.reasonId || null })),
          },
        })
      }
    }, STOCK_TX_OPTIONS)

    revalidatePath('/stock-control')
    revalidatePath('/inventory')

    const positiveProductIds = [...new Set(valid.filter((l) => l.qty > 0).map((l) => l.productId))]
    const negativePairs = valid
      .filter((l) => l.qty < 0)
      .map((l) => ({ productId: l.productId, warehouseId: l.warehouseId }))

    // Release BEFORE allocate: when a bulk adjustment both removes stock
    // from one warehouse and adds it to another for the same SKU, the
    // old reservation must be freed first. Otherwise a newer backorder
    // could consume the newly-added stock while the older fully-allocated
    // order still looks covered — violating oldest-first allocation.
    if (negativePairs.length > 0) {
      try {
        await releaseOverallocations(negativePairs, {
          source: 'stock_adjustment',
          referenceLabel: `bulk stock adjustment (${valid.length} lines)`,
        })
      } catch (rebalanceError) {
        await logStockSideEffectFailure('overallocation_release', rebalanceError)
      }
    }
    if (positiveProductIds.length > 0) {
      try {
        await allocateBackordersForProducts(positiveProductIds, {
          source: 'stock_adjustment',
          referenceLabel: `bulk stock adjustment (${valid.length} lines)`,
        })
      } catch (allocError) {
        await logStockSideEffectFailure('backorder_allocation', allocError)
      }
    }

    try {
      await enqueueStockSync(
        [...new Set(valid.map((line) => line.productId))],
        'IMS_CHANGE',
      )
    } catch (syncError) {
      await logStockSideEffectFailure('stock_sync_enqueue', syncError)
    }

    return { success: true, count: valid.length }
  } catch (e) {
    const message = toInventoryConstraintMessage(e, 'Failed to save adjustments. Please try again.')
    console.error(e)

    await logActivity({
      entityType: 'STOCK_ADJUSTMENT',
      action: 'bulk_adjusted',
      tag: 'stock',
      level: 'ERROR',
      description: message,
    })

    return { message }
  }
}

// ---------------------------------------------------------------------------
// Adjustment history
// ---------------------------------------------------------------------------

export type AdjustmentMovementRow = {
  id: string
  productId: string
  productSku: string
  productName: string
  imageUrl: string | null
  warehouseId: string
  warehouseName: string
  warehouseCode: string
  signedQty: number   // positive = addition, negative = removal
  note: string | null
  createdAt: string   // ISO string
  editBlockedReason: string | null  // why the row cannot be edited; null = editable
}

export async function getAdjustmentHistory(limit = 200): Promise<AdjustmentMovementRow[]> {
  await requirePermission('stock_control')
  const rows = await db.stockMovement.findMany({
    where: { type: 'ADJUSTMENT' },
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: {
      id: true,
      productId: true,
      fromWarehouseId: true,
      toWarehouseId: true,
      qty: true,
      note: true,
      createdAt: true,
      referenceType: true,
      referenceId: true,
      product: { select: { sku: true, name: true, imageUrl: true, parent: { select: { imageUrl: true } } } },
      fromWarehouse: { select: { id: true, code: true, name: true } },
      toWarehouse: { select: { id: true, code: true, name: true } },
    },
  })

  return rows.map((r) => {
    const isAddition = r.toWarehouseId !== null
    const warehouse = isAddition ? r.toWarehouse : r.fromWarehouse
    return {
      id: r.id,
      productId: r.productId,
      productSku: r.product.sku,
      productName: r.product.name,
      imageUrl: r.product.imageUrl ?? r.product.parent?.imageUrl ?? null,
      warehouseId: warehouse?.id ?? '',
      warehouseName: warehouse?.name ?? '',
      warehouseCode: warehouse?.code ?? '',
      signedQty: isAddition ? Number(r.qty) : -Number(r.qty),
      note: r.note,
      createdAt: r.createdAt.toISOString(),
      editBlockedReason: adjustmentEditRefusal(r),
    }
  })
}

/** The verdict that decides whether an inventory-adjustment journal would be posted (or is owed): the same one applyStockAdjustment uses. */
async function accountingPostingAppliesToAdjustments(): Promise<boolean> {
  const settings = await getAccountingSettings()
  if (!settings.connector) return false
  const { verdict } = await accountingPostingVerdictForChart(settings.connector, 'INVENTORY_ADJUSTMENT')
  return verdict === 'post' || verdict === 'chart-retired'
}

const ADJUSTMENT_GONE_MESSAGE = 'This adjustment no longer exists. Reload the page.'

export type UpdateAdjustmentResult = {
  success?: boolean
  message?: string
}

export async function updateAdjustmentMovement(
  id: string,
  newSignedQty: number,
  newNote: string | null
): Promise<UpdateAdjustmentResult> {
  await requirePermission('stock_control.adjust')
  if (newSignedQty === 0) {
    return { message: 'Quantity must be non-zero.' }
  }

  let oldSignedQtyForLog = 0

  try {
    await db.$transaction(async (tx) => {
      // Read first only for what an edit never changes: which row to lock (product, warehouse) and whether this movement may be edited at all.
      const identity = await tx.stockMovement.findUnique({
        where: { id },
        select: { type: true, productId: true, fromWarehouseId: true, toWarehouseId: true, referenceType: true, referenceId: true },
      })
      if (!identity) throw new Error(ADJUSTMENT_GONE_MESSAGE)
      if (identity.type !== 'ADJUSTMENT') {
        throw new Error('Only stock adjustments can be edited')
      }
      // Always, whatever the settings: a movement that belongs to another document is corrected there, never here.
      const editRefusal = adjustmentEditRefusal(identity)
      if (editRefusal) throw new Error(editRefusal)

      // Lock order, as every stock writer: the stock_levels row, then the movement, then its cost layers. Everything the edit decides on is read
      // AFTER both locks, so a second edit of the same adjustment starts from what the first one committed and not from what it replaced.
      // The stock-level lock also goes before the guards below read anything, and covers the average cost and candidate layers (scjz.3).
      await lockStockLevelRow(tx, identity.productId, (identity.toWarehouseId ?? identity.fromWarehouseId)!)
      // The movement row itself: retention deletes movements without taking a stock-level lock. NO KEY UPDATE, not UPDATE: a writer adding
      // a cost layer that points at this movement (a foreign key check) must not be made to wait, which could close a lock cycle.
      const held = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM stock_movements WHERE id = ${id} FOR NO KEY UPDATE`
      if (held.length === 0) throw new Error(ADJUSTMENT_GONE_MESSAGE)

      const movement = await tx.stockMovement.findUnique({
        where: { id },
        select: {
          productId: true,
          fromWarehouseId: true,
          toWarehouseId: true,
          qty: true,
          createdAt: true,
          totalValueBase: true,
          cogsEntries: {
            select: { id: true, costLayerId: true, qty: true },
          },
          adjustmentLayers: {
            select: { id: true, receivedQty: true, remainingQty: true, unitCostBase: true },
          },
        },
      })
      if (!movement) throw new Error(ADJUSTMENT_GONE_MESSAGE)
      const reasonCostRequired = await readStockAdjustmentReasonCostRequired(tx)

      const oldIsAddition = movement.toWarehouseId !== null
      const oldWarehouseId = (oldIsAddition ? movement.toWarehouseId : movement.fromWarehouseId)!
      const oldQty = decimalToNumber(movement.qty)
      const oldSignedQty = oldIsAddition ? oldQty : -oldQty
      oldSignedQtyForLog = oldSignedQty

      const newIsAddition = newSignedQty > 0
      const newAbsQty = Math.abs(newSignedQty).toString()
      if (newSignedQty === oldSignedQty) {
        await tx.stockMovement.update({
          where: { id },
          data: { note: newNote || null },
        })
        return
      }

      const laterMovementCount = await tx.stockMovement.count({
        where: {
          id: { not: id },
          productId: movement.productId,
          createdAt: { gt: movement.createdAt },
          OR: [
            { fromWarehouseId: oldWarehouseId },
            { toWarehouseId: oldWarehouseId },
          ],
        },
      })
      if (laterMovementCount > 0) {
        throw new Error(
          'This adjustment has later stock movements for the same product and warehouse. ' +
          'Create a reversing adjustment instead of editing it in place.',
        )
      }

      // ycnj: an in-place edit re-books qty/cost layers/COGS but cannot revise an
      // accounting journal that was already posted for this movement — that would
      // silently drift the GL sub-ledger from inventory. Block the edit once a
      // journal exists; the operator posts a reversing adjustment (which carries
      // its own compensating journal) instead.
      // PENDING/PROCESSING/SYNCED block (posted or will post); FAILED also blocks because it
      // can be re-queued by reconciliation and would then post the OLD value, drifting from the
      // edited inventory.
      //
      // o3d-f709: AND SO DOES AN UNRESOLVED CANCELLED ROW. This used to read `status: { not:
      // 'CANCELLED' }` under a comment saying a cancelled row is "deliberately abandoned — never
      // re-queued, so they never reach the ledger". Abandonment is not a statement about the
      // ledger: the processors post BEFORE they persist SYNCED, so a row abandoned after it was
      // claimed may already carry a journal. The rule is stated once in `ledger-standing.ts`;
      // only a row carrying its own proof of a pre-call abandonment stops blocking the edit.
      const postedJournal = await adjustmentJournalMayHaveReachedLedger(tx, id)
      if (postedJournal) {
        throw new Error(
          'This adjustment has been posted to accounting. Create a reversing adjustment ' +
          'instead of editing it in place, so the ledger stays consistent.',
        )
      }

      const newWarehouseId = oldWarehouseId // warehouse can't be changed via edit; its stock-level row is locked above
      const currentLevel = await tx.stockLevel.findUnique({
        where: { productId_warehouseId: { productId: movement.productId, warehouseId: newWarehouseId } },
        select: { quantity: true, reservedQty: true },
      })
      const { stockDelta, resultingQuantity } = calculateAdjustmentStockDelta({
        oldSignedQty,
        newSignedQty,
        currentQuantity: currentLevel?.quantity,
        currentReservedQty: currentLevel?.reservedQty,
      })

      // audit-H9: validate the edit is feasible BEFORE mutating anything. The
      // old cleanup deleted the existing COGS/restored layers and only then
      // re-ran the strict FIFO consumption, so an impossible edit threw a
      // low-level "insufficient layers" error that just the surrounding
      // transaction rollback saved. Front-loading these checks rejects the edit
      // atomically with a clear, actionable message and zero mutation.
      let restorableConsumedQty: Prisma.Decimal = toDecimal(0)
      let removableLayerQty: Prisma.Decimal = toDecimal(0)
      if (oldIsAddition) {
        const layer = movement.adjustmentLayers[0]
        if (!layer) {
          throw new Error(
            'This adjustment does not have tracked cost-layer history. ' +
            'Create a reversing adjustment instead of editing it in place.',
          )
        }
        const consumedQty = Number(layer.receivedQty) - Number(layer.remainingQty)
        if (consumedQty > 0.000001) {
          throw new Error(
            'This adjustment layer has already been consumed. ' +
            'Create a reversing adjustment instead of editing it in place.',
          )
        }
        removableLayerQty = toDecimal(layer.remainingQty)
      } else {
        if (movement.cogsEntries.length === 0) {
          throw new Error(
            'This adjustment was created before FIFO edit tracking was enabled. ' +
            'Create a reversing adjustment instead of editing it in place.',
          )
        }
        // Decimal accumulation: avoid IEEE-754 drift across many COGS entries.
        restorableConsumedQty = movement.cogsEntries.reduce(
          (sum, entry) => addMoney(sum, entry.qty),
          toDecimal(0),
        )
      }

      if (!newIsAddition) {
        // Match consumeFifoLayersStrict's filter: only layers with remainingQty > 0 form the pool.
        const layerAgg = await tx.costLayer.aggregate({
          where: { productId: movement.productId, warehouseId: newWarehouseId, remainingQty: { gt: 0 } },
          _sum: { remainingQty: true },
        })
        assertAdjustmentEditFifoFeasible({
          newIsAddition,
          newAbsQty: Math.abs(newSignedQty),
          currentRemainingLayerQty: layerAgg._sum.remainingQty,
          restorableConsumedQty,
          removableLayerQty,
        })
      }

      if (stockDelta !== 0) {
        await tx.stockLevel.upsert({
          where: { productId_warehouseId: { productId: movement.productId, warehouseId: newWarehouseId } },
          create: {
            productId: movement.productId,
            warehouseId: newWarehouseId,
            quantity: resultingQuantity.toString(),
          },
          update: { quantity: { increment: stockDelta } },
        })
      }

      // Cleanup — feasibility and the layer/cogs preconditions were already
      // validated above, so these are pure mutations now.
      if (oldIsAddition) {
        await tx.costLayer.deleteMany({ where: { adjustmentMovementId: id } })
      } else {
        for (const entry of movement.cogsEntries) {
          await tx.costLayer.update({
            where: { id: entry.costLayerId },
            data: { remainingQty: { increment: Number(entry.qty) } },
          })
        }
        await tx.cogsEntry.deleteMany({ where: { movementId: id } })
      }

      let nextMovementValueFields: ReturnType<typeof buildStockMovementValueFields> | ReturnType<typeof buildStockMovementValueFieldsFromConsumed>
      if (newIsAddition) {
        // ycnj: preserve the ORIGINAL addition layer's unit cost on a qty edit, so
        // a re-booked addition isn't silently revalued at the current average
        // (e.g. a £0 sample, or +10 @ £2 → +12, must keep £2 not become average).
        // Only a removal→addition edit (no original addition layer to inherit a
        // cost from) falls back to the derived warehouse/historical average.
        const originalUnitCost = oldIsAddition ? Number(movement.adjustmentLayers[0]?.unitCostBase) : NaN
        let unitCostBase: number | Prisma.Decimal
        if (Number.isFinite(originalUnitCost) && originalUnitCost >= 0) {
          unitCostBase = originalUnitCost
        } else if (reasonCostRequired) {
          // o3d-0ypv9 (switch on): a removal edited into an addition is valued at the latest cost layer's unit cost, never an
          // average. With no costed layer to default to, the edit is refused: there is no unit cost box on an edit.
          const latest = await getLatestLayerUnitCost(tx, movement.productId, newWarehouseId)
          if (!latest) {
            throw new Error(
              'This edit would turn a removal into an addition, and the product has no cost layer with a cost to value it at. '
              + 'Create a new adjustment with a unit cost instead of editing this one.',
            )
          }
          unitCostBase = latest.unitCostBase
        } else {
          const warehouseAvgCost = await getAverageUnitCost(tx, movement.productId, newWarehouseId)
          unitCostBase = warehouseAvgCost > 0 ? warehouseAvgCost : await getHistoricalAverageUnitCost(tx, movement.productId)
        }
        nextMovementValueFields = buildStockMovementValueFields({ qty: Math.abs(newSignedQty), unitCostBase })
        await createCostLayer(tx, {
          productId: movement.productId,
          warehouseId: newWarehouseId,
          qty: Math.abs(newSignedQty),
          unitCostBase,
          receivedAt: movement.createdAt,
          isOpeningStock: false,
          adjustmentMovementId: id,
        })
      } else {
        // Feasibility was pre-checked above against an unlocked aggregate read. If a
        // concurrent movement consumed the pool in between, the strict consume (which
        // locks layers FOR UPDATE) is the source of truth — surface the same actionable
        // message rather than the low-level "insufficient layers" error.
        let consumed: Awaited<ReturnType<typeof consumeFifoLayersStrict>>['consumed']
        try {
          ({ consumed } = await consumeFifoLayersStrict(tx, movement.productId, newWarehouseId, Math.abs(newSignedQty)))
        } catch {
          throw new Error(
            `Cannot edit this adjustment to remove ${Math.abs(newSignedQty)} unit(s): the cost ` +
            `layers were consumed by another movement during the edit. Retry, reverse the later ` +
            `movements first, or create a compensating adjustment instead.`,
          )
        }
        nextMovementValueFields = buildStockMovementValueFieldsFromConsumed(consumed, newAbsQty)
        if (consumed.length > 0) {
          await tx.cogsEntry.createMany({
            data: consumed.map((entry) => cogsEntryDataFromConsumed(id, entry)),
          })
        }
      }

      // o3d-jwa8m MED-3 (switch on): an in-place edit cannot post, revise or re-queue a journal, and an adjustment that was written at 0 (or
      // as a removal of zero-cost layers) owes none, so an edit that moves its value to something the ledger should see would drift
      // silently (+5 at 0 edited to -5: a valued removal with no journal and no inbox row). While accounting posting applies, an edit
      // that changes the value (to the penny) is refused; the operator reverses it and enters the right adjustment. Rolls this transaction back.
      if (reasonCostRequired) {
        const oldValue = roundQuantity(toDecimal(movement.totalValueBase ?? 0), 2)
        const newValue = roundQuantity(toDecimal(nextMovementValueFields.totalValueBase), 2)
        if (!oldValue.eq(newValue) && await accountingPostingAppliesToAdjustments()) {
          throw new Error(editChangesValueRefusedMessage())
        }
      }

      // Update movement record
      await tx.stockMovement.update({
        where: { id },
        data: {
          fromWarehouseId: newIsAddition ? null : oldWarehouseId,
          toWarehouseId: newIsAddition ? oldWarehouseId : null,
          qty: newAbsQty,
          ...nextMovementValueFields,
          note: newNote || null,
        },
      })
    }, STOCK_TX_OPTIONS)

    revalidatePath('/stock-control')
    revalidatePath('/inventory')
    const movement = await db.stockMovement.findUnique({
      where: { id },
      select: { productId: true, fromWarehouseId: true, toWarehouseId: true },
    })
    if (movement?.productId) {
      const netDelta = newSignedQty - oldSignedQtyForLog
      const warehouseId = movement.toWarehouseId ?? movement.fromWarehouseId
      if (netDelta > 0) {
        try {
          await allocateBackordersForProducts([movement.productId], {
            source: 'stock_adjustment',
            referenceId: id,
            referenceLabel: `adjustment edit (net +${netDelta})`,
          })
        } catch (allocError) {
          await logStockSideEffectFailure('backorder_allocation', allocError)
        }
      } else if (netDelta < 0 && warehouseId) {
        try {
          await releaseOverallocations(
            [{ productId: movement.productId, warehouseId }],
            { source: 'stock_adjustment', referenceId: id, referenceLabel: `adjustment edit (net ${netDelta})` },
          )
        } catch (rebalanceError) {
          await logStockSideEffectFailure('overallocation_release', rebalanceError)
        }
      }
      try {
        await enqueueStockSync([movement.productId], 'IMS_CHANGE')
      } catch (syncError) {
        await logStockSideEffectFailure('stock_sync_enqueue', syncError)
      }
    }

    await logActivity({
      entityType: 'STOCK_ADJUSTMENT',
      entityId: id,
      action: 'adjustment_updated',
      tag: 'stock',
      description: `Updated stock adjustment: qty changed from ${oldSignedQtyForLog} to ${newSignedQty}`,
    })

    return { success: true }
  } catch (e) {
    const message = toInventoryConstraintMessage(e, 'Failed to update adjustment.')
    console.error(e)

    await logActivity({
      entityType: 'STOCK_ADJUSTMENT',
      entityId: id,
      action: 'adjustment_updated',
      tag: 'stock',
      level: 'ERROR',
      description: message,
    })

    return { message }
  }
}

// ---------------------------------------------------------------------------
// WooCommerce image import
// ---------------------------------------------------------------------------

export async function fetchWcImage(
  sku: string
): Promise<{ imageUrl: string | null; error?: string }> {
  try {
    await requirePermission('stock_control.adjust')
    const { data, error } = await wcFetch('/products', { sku, per_page: '1' })
    if (error) return { imageUrl: null, error }
    const product = Array.isArray(data) ? data[0] : data
    if (!product) return { imageUrl: null, error: `No WooCommerce product found for SKU "${sku}"` }
    const imageUrl = product.images?.[0]?.src ?? product.image?.src ?? null

    return { imageUrl }
  } catch {
    return { imageUrl: null, error: 'Failed to fetch from WooCommerce' }
  }
}

// WC product URL lookup: see lib/connectors/woocommerce/products.ts

// ---------------------------------------------------------------------------
// List warehouses (for forms)
// ---------------------------------------------------------------------------

export async function getWarehouses() {
  await requireInternalUser()
  return db.warehouse.findMany({
    where: { active: true },
    select: { id: true, code: true, name: true, type: true, country: true, contactName: true, email: true, phone: true, addressLine1: true, addressLine2: true, city: true, postcode: true, isDefault: true, availableForPurchaseOrders: true },
    orderBy: { code: 'asc' },
  })
}

// ---------------------------------------------------------------------------
// Stock level map (productId → warehouseId → quantity)
// ---------------------------------------------------------------------------

const readScopedStockLevelMap = cache(async (
  productIdsKey: string | null,
  warehouseIdsKey: string | null,
  updatedSinceIso: string | null,
  skip: number | null,
  take: number | null,
): Promise<StockLevelMap> => {
  const productIds = productIdsKey ? JSON.parse(productIdsKey) as string[] : undefined
  const warehouseIds = warehouseIdsKey ? JSON.parse(warehouseIdsKey) as string[] : undefined
  const where: Prisma.StockLevelWhereInput = {}
  if (productIds) where.productId = { in: productIds }
  if (warehouseIds) where.warehouseId = { in: warehouseIds }
  if (updatedSinceIso) where.updatedAt = { gte: new Date(updatedSinceIso) }

  const levels = await db.stockLevel.findMany({
    where,
    select: { productId: true, warehouseId: true, quantity: true, reservedQty: true },
    orderBy: [{ productId: 'asc' }, { warehouseId: 'asc' }],
    skip: skip ?? undefined,
    take: take ?? undefined,
  })
  const map = buildStockLevelMap(levels)
  // A bundle holds no stock rows: the order form and order page get its buildable figure, per warehouse, from its parts.
  if (productIds && !updatedSinceIso && skip == null && take == null) {
    const kits = await db.product.findMany({ where: { id: { in: productIds }, type: 'KIT' }, select: { id: true } })
    for (const [bundleId, bundle] of await loadBundleAvailability(db, kits.map((kit) => kit.id))) {
      map[bundleId] = Object.fromEntries(bundle.warehouses
        .filter((row) => !warehouseIds || warehouseIds.includes(row.warehouseId))
        .map((row) => [row.warehouseId, { total: 0, available: row.counted ? row.calculatedQty : 0 }]))
    }
  }
  return map
})

export async function getScopedStockLevelMap(scope: StockLevelMapScope = {}): Promise<StockLevelMap> {
  await requireInternalUser()
  if (isEmptyStockLevelMapScope(scope)) return {}

  const normalized = normalizeStockLevelMapScope(scope)
  return readScopedStockLevelMap(
    normalized.productIds ? JSON.stringify(normalized.productIds) : null,
    normalized.warehouseIds ? JSON.stringify(normalized.warehouseIds) : null,
    normalized.updatedSince?.toISOString() ?? null,
    normalized.skip ?? null,
    normalized.take ?? null,
  )
}

/** Avg COGS per product from FIFO cost layers (weighted avg of remaining stock) */
/**
 * Weighted-average remaining cost per product, for the sales-order form's
 * indicative COGS/margin estimate ONLY (the single caller renders it client-side;
 * it is never persisted, posted to a GL journal, or used to cost a movement). The
 * JS-float accumulation below is therefore acceptable — this is NOT a GL path, so
 * it is intentionally left as Number() math (4ve5: verified display-only, no drift
 * risk). Anything that posts to accounting must use the Decimal engine instead.
 */
export async function getAvgCogsMap(productIds?: string[]): Promise<Record<string, number> | null> {
  const session = await requireInternalUser()
  // Unit costs are the Gross Margin report's data: the sales-order form's COGS/margin estimate is for the roles
  // that may read that report. `null` tells the form to hide the estimate, not to show a zero cost.
  if (!canViewDashboardCostFigures(session.user.role)) return null
  // `productIds` scopes the read to the products on screen (the pickers); an empty list reads nothing, no list reads every product.
  if (productIds && productIds.length === 0) return {}
  const layers = await db.costLayer.findMany({
    where: { remainingQty: { gt: 0 }, ...(productIds ? { productId: { in: productIds } } : {}) },
    select: { productId: true, remainingQty: true, unitCostBase: true },
  })
  const totals: Record<string, { cost: number; qty: number }> = {}
  for (const l of layers) {
    const qty = Number(l.remainingQty)
    const cost = Number(l.unitCostBase)
    if (!totals[l.productId]) totals[l.productId] = { cost: 0, qty: 0 }
    totals[l.productId].cost += qty * cost
    totals[l.productId].qty += qty
  }
  const result: Record<string, number> = {}
  for (const [pid, t] of Object.entries(totals)) {
    result[pid] = t.qty > 0 ? t.cost / t.qty : 0
  }
  return result
}

// ---------------------------------------------------------------------------
// List active adjustment reasons (for forms)
// ---------------------------------------------------------------------------

export type AdjustmentReasonOption = {
  id: string
  name: string
  accountCode: string | null
}

export async function getActiveAdjustmentReasons(): Promise<AdjustmentReasonOption[]> {
  await requireInternalUser()
  return db.adjustmentReason.findMany({
    where: { active: true },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    select: { id: true, name: true, accountCode: true },
  })
}

// ---------------------------------------------------------------------------
// o3d-0ypv9: reason and unit cost required (switch `stock_adjustment_reason_cost_required`, off by default)
// ---------------------------------------------------------------------------

/** Whether the adjustment forms must offer no "No reason" choice and show the latest-layer cost default. */
export async function getStockAdjustmentReasonCostRequired(): Promise<boolean> {
  await requireInternalUser()
  return readStockAdjustmentReasonCostRequired(db)
}

export type AdjustmentDefaultUnitCost = {
  productId: string
  warehouseId: string
  /** The latest cost layer's unit cost (6dp, base currency), or null when there is none or the user may not see costs. */
  unitCostBase: string | null
  /** True when a default exists, even if its figure is withheld from this user. */
  hasDefault: boolean
  source: 'warehouse' | 'any_warehouse' | null
}

/**
 * The unit cost a blank addition would be booked at with the switch on: the latest cost layer's unit cost in that warehouse,
 * else in any warehouse. Read-only. The figure is withheld from roles that may not read cost figures; they still learn
 * whether a default exists, so the form can say a unit cost must be entered.
 */
export async function getAdjustmentDefaultUnitCosts(
  pairs: Array<{ productId: string; warehouseId: string }>,
): Promise<AdjustmentDefaultUnitCost[]> {
  const session = await requirePermission('stock_control.adjust')
  if (pairs.length > MAX_DEFAULT_COST_PAIRS) throw new Error(defaultCostCapMessage(MAX_DEFAULT_COST_PAIRS))
  const parsed = z.array(z.object({ productId: z.string().min(1), warehouseId: z.string().min(1) })).max(MAX_DEFAULT_COST_PAIRS).safeParse(pairs)
  if (!parsed.success) return []
  const showCost = canViewDashboardCostFigures(session.user.role)
  const out: AdjustmentDefaultUnitCost[] = []
  for (const pair of parsed.data) {
    const latest = await getLatestLayerUnitCost(db, pair.productId, pair.warehouseId)
    out.push({
      productId: pair.productId,
      warehouseId: pair.warehouseId,
      unitCostBase: latest && showCost ? latest.unitCostBase.toFixed(6) : null,
      hasDefault: latest != null,
      source: latest?.source ?? null,
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// Product stock flow (all movement types for a single product)
// ---------------------------------------------------------------------------

export type StockFlowRow = {
  id: string
  type: string
  fromWarehouse: string | null
  toWarehouse: string | null
  signedQty: number
  note: string | null
  referenceType: string | null
  referenceId: string | null
  createdAt: string
}

export type StockFlowFilters = {
  types?: string[]
  dateFrom?: string
  dateTo?: string
}

const INBOUND_TYPES = new Set([
  'PURCHASE_RECEIPT',
  'WMS_RECEIPT_RECONCILIATION',
  'RETURN_INBOUND',
  'TRANSFER_IN',
  'PRODUCTION_IN',
  'KIT_ASSEMBLY_IN',
  'OPENING_STOCK',
])

export async function getProductStockFlow(
  productId: string,
  filters?: StockFlowFilters,
  limit = 500
): Promise<StockFlowRow[]> {
  await requireInternalUser()

  const where: Prisma.StockMovementWhereInput = { productId, referenceType: { notIn: ['WcHistorical', 'WcInitialImport', 'CsvHistorical'] } }
  if (filters?.types?.length) {
    where.type = { in: filters.types as Prisma.StockMovementWhereInput['type'] extends { in?: infer U } ? U : never } as never
  }
  if (filters?.dateFrom || filters?.dateTo) {
    where.createdAt = {}
    if (filters.dateFrom) (where.createdAt as Record<string, unknown>).gte = new Date(filters.dateFrom)
    if (filters.dateTo) (where.createdAt as Record<string, unknown>).lte = new Date(filters.dateTo + 'T23:59:59.999Z')
  }

  const rows = await db.stockMovement.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: {
      id: true,
      type: true,
      fromWarehouseId: true,
      toWarehouseId: true,
      qty: true,
      note: true,
      referenceType: true,
      referenceId: true,
      createdAt: true,
      fromWarehouse: { select: { code: true } },
      toWarehouse: { select: { code: true } },
    },
  })

  return rows.map((r) => {
    let isInbound: boolean
    if (r.type === 'ADJUSTMENT') {
      isInbound = r.toWarehouseId !== null
    } else {
      isInbound = INBOUND_TYPES.has(r.type)
    }

    return {
      id: r.id,
      type: r.type,
      fromWarehouse: r.fromWarehouse?.code ?? null,
      toWarehouse: r.toWarehouse?.code ?? null,
      signedQty: isInbound ? Number(r.qty) : -Number(r.qty),
      note: r.note,
      referenceType: r.referenceType,
      referenceId: r.referenceId,
      createdAt: r.createdAt.toISOString(),
    }
  })
}
