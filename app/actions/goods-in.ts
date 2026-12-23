'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { requirePermission } from '@/lib/auth/server'
import { adjustStock } from '@/app/actions/stock'
import { ADDS_ONLY_SCRAP_REFUSAL, canAddStock, canReduceStock, INACTIVE_REASON_REFUSAL, REDUCES_ONLY_ADD_REFUSAL, SCRAP_REASON_WHERE } from '@/lib/domain/inventory/adjustment-reason-direction'
import { SCANNER_STOCK_WAREHOUSE_REFUSAL, SCRAP_WAREHOUSE_REFUSAL, stockLevelQtySchema } from '@/lib/domain/inventory/stock-level-change'
import { isStockCountableProductType } from '@/lib/domain/inventory/stock-count-plan'
import { toDecimal } from '@/lib/domain/math/decimal'
import { countWarehouses } from '@/lib/mobile/stock-counts'
import { requestOnceStockAdjustmentMovementKey, requestOnceStockChangeMovementKey } from '@/lib/domain/inventory/stock-movement-idempotency'
import { quickMove, type QuickMoveInput, type QuickMoveResult } from '@/lib/domain/inventory/quick-move'
import {
  GOODS_IN_WAREHOUSE_KEY,
  getGoodsInWarehouse,
  getGoodsInWarehouseStatus,
  validateGoodsInWarehouse,
} from '@/lib/domain/inventory/goods-in-warehouse'
import { SCANNED_RETURN_REASON_KEY, validateScannedReturnReason } from '@/lib/domain/inventory/scanned-return-setup'

export type GoodsInItem = {
  productId: string
  sku: string
  name: string
  barcode: string | null
  imageUrl: string | null
  qty: string
  available: string
}

/** What is waiting in the goods-in warehouse: positive stock only, by SKU. */
export async function getGoodsInContents(): Promise<{ warehouse: { id: string; code: string; name: string } | null; items: GoodsInItem[]; problem: string | null }> {
  await requirePermission('stock_control')
  const { warehouse, problem } = await getGoodsInWarehouseStatus()
  if (!warehouse) return { warehouse: null, items: [], problem }
  const levels = await db.stockLevel.findMany({
    where: { warehouseId: warehouse.id, quantity: { gt: 0 } },
    select: {
      quantity: true,
      reservedQty: true,
      product: { select: { id: true, sku: true, name: true, barcode: true, imageUrl: true } },
    },
  })
  const items = levels
    .map((level): GoodsInItem => ({
      productId: level.product.id,
      sku: level.product.sku,
      name: level.product.name,
      barcode: level.product.barcode,
      imageUrl: level.product.imageUrl,
      qty: level.quantity.toString(),
      available: level.quantity.minus(level.reservedQty).toString(),
    }))
    .sort((a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0))
  return { warehouse, items, problem: null }
}

const moveSchema = z.object({
  requestKey: z.string().min(1).max(100),
  fromWarehouseId: z.string().min(1),
  toWarehouseId: z.string().min(1),
  lines: z.array(z.object({ productId: z.string().min(1), qty: z.number().finite().positive() })).min(1).max(200),
  notes: z.string().max(500).optional(),
})

/** Move stock between two of our own warehouses in one step (see lib/domain/inventory/quick-move.ts). */
export async function moveStock(input: QuickMoveInput, options: { respectHolds?: boolean } = {}): Promise<QuickMoveResult> {
  const session = await requirePermission('stock_control.transfer')
  const parsed = moveSchema.safeParse(input)
  if (!parsed.success) return { ok: false, code: 'refused', message: parsed.error.issues[0]?.message ?? 'Invalid move.' }
  const result = await quickMove(parsed.data, { userId: session.user.id }, { respectHolds: options.respectHolds === true })
  if (result.ok) {
    revalidatePath('/stock-control/goods-in')
    revalidatePath('/stock-control/transfers')
    revalidatePath('/inventory')
  }
  return result
}

/** The reasons the Goods in page offers for a write-off: active ones that can reduce stock. */
export async function getScrapReasons(): Promise<{ id: string; name: string }[]> {
  await requirePermission('stock_control')
  return db.adjustmentReason.findMany({ where: SCRAP_REASON_WHERE, select: { id: true, name: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] })
}

const scrapSchema = z.object({
  requestKey: z.string().min(1).max(100),
  productId: z.string().min(1),
  warehouseId: z.string().min(1),
  qty: z.number().finite().positive('Enter a quantity above zero.'),
  reasonId: z.string(),
  note: z.string().max(500).optional(),
  /** The handheld scanner: units on quarantine hold are not written off. */
  respectHolds: z.boolean().optional(),
})

/** Write stock off with a reason. A requestKey removes stock at most once; reused with different content it is refused as a conflict. */
export async function scrapStock(input: {
  requestKey: string
  productId: string
  warehouseId: string
  qty: number
  reasonId: string
  note?: string
  respectHolds?: boolean
}): Promise<{ ok: true; replayed?: boolean } | { ok: false; code: 'refused'; message: string }> {
  await requirePermission('stock_control.adjust')
  const parsed = scrapSchema.safeParse(input)
  if (!parsed.success) return { ok: false, code: 'refused', message: parsed.error.issues[0]?.message ?? 'Invalid scrap request.' }
  const { requestKey, productId, warehouseId, qty, reasonId, note, respectHolds } = parsed.data
  if (!reasonId.trim()) return { ok: false, code: 'refused', message: 'Choose a reason.' }
  // A request already booked is answered by adjustStock as a replay (or a conflict), whatever has changed since.
  const booked = await db.stockMovement.findUnique({ where: { idempotencyKey: requestOnceStockAdjustmentMovementKey(requestKey) }, select: { id: true } })
  if (!booked) {
    if (!(await countWarehouses()).some((w) => w.id === warehouseId)) return { ok: false, code: 'refused', message: SCRAP_WAREHOUSE_REFUSAL }
    const reason = await db.adjustmentReason.findUnique({ where: { id: reasonId }, select: { direction: true } })
    if (reason && !canReduceStock(reason.direction)) return { ok: false, code: 'refused', message: ADDS_ONLY_SCRAP_REFUSAL }
  }

  const formData = new FormData()
  formData.set('productId', productId)
  formData.set('warehouseId', warehouseId)
  formData.set('qty', String(-qty))
  formData.set('reasonId', reasonId)
  if (note?.trim()) formData.set('note', note.trim())
  formData.set('idempotencyToken', requestKey)
  formData.set('idempotencyScope', 'request')
  if (respectHolds) formData.set('respectHolds', 'true')

  const result = await adjustStock({}, formData)
  if (result.success) {
    revalidatePath('/stock-control/goods-in')
    return { ok: true, ...(result.replayed ? { replayed: true } : {}) }
  }
  const fieldMessage = result.errors ? Object.values(result.errors).flat()[0] : undefined
  return { ok: false, code: 'refused', message: result.message ?? fieldMessage ?? 'Failed to scrap stock.' }
}

const changeSchema = z.object({
  requestKey: z.string().min(1).max(100),
  productId: z.string().min(1),
  warehouseId: z.string().min(1),
  fromQty: stockLevelQtySchema,
  toQty: stockLevelQtySchema,
  reasonId: z.string().min(1, 'Choose a reason.'),
})

/**
 * Change one product's stock in one warehouse to a new figure, booked as an ordinary adjustment of the difference. It books only
 * while on-hand is still `fromQty`. A requestKey books at most once; reused with different content it is refused as a conflict.
 */
export async function changeStockLevel(input: {
  requestKey: string
  productId: string
  warehouseId: string
  fromQty: number
  toQty: number
  reasonId: string
}): Promise<{ ok: true; replayed?: boolean } | { ok: false; code: 'refused' | 'not_found'; message: string }> {
  await requirePermission('stock_control.adjust')
  const refuse = (message: string) => ({ ok: false as const, code: 'refused' as const, message })
  const parsed = changeSchema.safeParse(input)
  if (!parsed.success) return refuse(parsed.error.issues[0]?.message ?? 'Invalid stock change.')
  const { requestKey, productId, warehouseId, fromQty, toQty, reasonId } = parsed.data

  // A request already booked is answered by adjustStock as a replay (or a conflict), whatever has changed since.
  const booked = await db.stockMovement.findUnique({ where: { idempotencyKey: requestOnceStockChangeMovementKey(requestKey) }, select: { id: true } })
  const difference = toDecimal(toQty).minus(toDecimal(fromQty))
  if (!booked) {
    if (difference.isZero()) return refuse('The new stock figure is the same as the old one, so there is nothing to change.')
    if (!(await countWarehouses()).some((w) => w.id === warehouseId)) {
      return refuse(SCANNER_STOCK_WAREHOUSE_REFUSAL)
    }
    const product = await db.product.findUnique({ where: { id: productId }, select: { sku: true, type: true } })
    if (!product) return { ok: false, code: 'not_found', message: 'This product does not exist.' }
    // As the IMS product page, which offers no adjustment for these.
    if (!isStockCountableProductType(product.type)) {
      return refuse(`${product.sku} holds no stock of its own (a kit, a parent of variants or a non-inventory item), so it cannot be changed.`)
    }
    const reason = await db.adjustmentReason.findUnique({ where: { id: reasonId }, select: { active: true, direction: true } })
    if (!reason?.active) return refuse(INACTIVE_REASON_REFUSAL)
    if (difference.isPositive() ? !canAddStock(reason.direction) : !canReduceStock(reason.direction)) {
      return refuse(difference.isPositive()
        ? REDUCES_ONLY_ADD_REFUSAL
        : ADDS_ONLY_SCRAP_REFUSAL)
    }
  }

  const formData = new FormData()
  formData.set('productId', productId)
  formData.set('warehouseId', warehouseId)
  formData.set('qty', difference.toString())
  formData.set('levelFrom', String(fromQty))
  formData.set('levelTo', String(toQty))
  formData.set('reasonId', reasonId)
  formData.set('idempotencyToken', requestKey)
  formData.set('idempotencyScope', 'request')

  const result = await adjustStock({}, formData)
  if (result.success) return { ok: true, ...(result.replayed ? { replayed: true } : {}) }
  const fieldMessage = result.errors ? Object.values(result.errors).flat()[0] : undefined
  return refuse(result.message ?? fieldMessage ?? 'Failed to change the stock.')
}

/** Choose (or clear, with null) the goods-in warehouse. Written directly: the key is not a generic writable setting. */
export async function saveGoodsInWarehouse(warehouseId: string | null): Promise<{ ok: boolean; message?: string }> {
  await requirePermission('settings.company')
  try {
    if (warehouseId === null || warehouseId === '') {
      await db.setting.deleteMany({ where: { key: GOODS_IN_WAREHOUSE_KEY } })
    } else {
      const refusal = await validateGoodsInWarehouse(db, warehouseId)
      if (refusal) return { ok: false, message: refusal }
      await db.setting.upsert({
        where: { key: GOODS_IN_WAREHOUSE_KEY },
        create: { key: GOODS_IN_WAREHOUSE_KEY, value: warehouseId },
        update: { value: warehouseId },
      })
    }
    revalidatePath('/settings/inventory')
    revalidatePath('/stock-control/goods-in')
    await logActivity({
      entityType: 'SETTING',
      entityId: GOODS_IN_WAREHOUSE_KEY,
      action: 'goods_in_warehouse_set',
      tag: 'settings',
      description: warehouseId ? 'Set the goods-in warehouse' : 'Cleared the goods-in warehouse',
      metadata: { warehouseId: warehouseId || null },
    })
    return { ok: true }
  } catch (e) {
    console.error(e)
    return { ok: false, message: e instanceof Error ? e.message : 'Failed to save the goods-in warehouse.' }
  }
}

/** Choose (or clear, with null) the adjustment reason that values scanned returns and booked arrivals. Admin only, like the goods-in warehouse. */
export async function saveScannedReturnReason(reasonId: string | null): Promise<{ ok: boolean; message?: string }> {
  await requirePermission('settings.company')
  try {
    if (reasonId === null || reasonId === '') {
      await db.setting.deleteMany({ where: { key: SCANNED_RETURN_REASON_KEY } })
    } else {
      const refusal = await validateScannedReturnReason(db, reasonId)
      if (refusal) return { ok: false, message: refusal }
      await db.setting.upsert({
        where: { key: SCANNED_RETURN_REASON_KEY },
        create: { key: SCANNED_RETURN_REASON_KEY, value: reasonId },
        update: { value: reasonId },
      })
    }
    revalidatePath('/settings/inventory')
    await logActivity({
      entityType: 'SETTING',
      entityId: SCANNED_RETURN_REASON_KEY,
      action: 'scanned_return_reason_set',
      tag: 'settings',
      description: reasonId ? 'Set the adjustment reason for scanned returns and booked arrivals' : 'Cleared the adjustment reason for scanned returns and booked arrivals',
      metadata: { reasonId: reasonId || null },
    })
    return { ok: true }
  } catch (e) {
    console.error(e)
    return { ok: false, message: e instanceof Error ? e.message : 'Failed to save the adjustment reason.' }
  }
}

export type GoodsInTarget = { id: string; code: string; name: string; type: 'STANDARD' | 'QUARANTINE' | 'RESTOCK' }

const TARGET_TYPE_ORDER = ['QUARANTINE', 'STANDARD', 'RESTOCK'] as const

/** Warehouses an item can be sorted into: active, not the goods-in warehouse, not run by a 3PL. Quarantine first, then standard, then restock. */
export async function getGoodsInTargets(): Promise<GoodsInTarget[]> {
  await requirePermission('stock_control')
  const goodsIn = await getGoodsInWarehouse()
  const [warehouses, bindings] = await Promise.all([
    db.warehouse.findMany({ where: { active: true }, select: { id: true, code: true, name: true, type: true } }),
    db.externalWmsBinding.findMany({ where: { active: true }, select: { warehouseId: true, returnsWarehouseId: true } }),
  ])
  const bound = new Set<string>()
  for (const binding of bindings) {
    bound.add(binding.warehouseId)
    if (binding.returnsWarehouseId) bound.add(binding.returnsWarehouseId)
  }
  return warehouses
    .filter((w) => w.id !== goodsIn?.id && !bound.has(w.id))
    .sort((a, b) => {
      const byType = TARGET_TYPE_ORDER.indexOf(a.type) - TARGET_TYPE_ORDER.indexOf(b.type)
      return byType !== 0 ? byType : a.code.localeCompare(b.code)
    })
}
