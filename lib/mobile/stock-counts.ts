/**
 * Stock counts from the handheld scanner (app/api/mobile/v1/counts). The counts are the IMS's own: the same rows the Stock
 * Counts page shows, stamped by the same reconcile, checked and posted there.
 *
 * BLIND: nothing here returns an expected quantity, a variance, a cost or a value, in a response or in a refusal. The one
 * thing said about the book figure is `matches`, after a save.
 */
import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { STOCK_COUNT_START_LOCK_NAMESPACE } from '@/lib/db/advisory-locks'
import { claimRequestId, RequestIdClaimedError } from '@/lib/domain/inventory/request-claim'
import { isMatchedStockCountLine, makeStockCountReference } from '@/lib/domain/inventory/stock-count'
import { STOCK_COUNTABLE_PRODUCT_TYPES, describeNotCountable, isStockCountableProductType, stockCountKind, type StockCountKindValue } from '@/lib/domain/inventory/stock-count-plan'
import { reconcileCountTx } from '@/lib/domain/inventory/stock-count-reconcile'
import { ROLLING_SIZE_KEY, readRollingSizeValue } from '@/lib/domain/inventory/stock-count-rolling-size'
import { isOperationalProductStatus } from '@/lib/products/lifecycle'
import { getSettingValue } from '@/lib/settings-store'
import { requestIdConflict } from '@/lib/mobile/committed'
import { externalWmsWarehouseIds, type CountDetail, type CountSummary, type CountWarehouse } from '@/lib/mobile/dto'
import { MobileApiError } from '@/lib/mobile/route'

const TX_OPTIONS = { maxWait: 5000, timeout: 30000 }

const NOT_COUNTABLE_WAREHOUSE = 'This warehouse cannot be counted with a scanner: it is not active, or an external warehouse system runs it.'

/**
 * Active warehouses the IMS runs itself: the ones a scanner may count, and change the stock of. A caller inside a transaction
 * passes it, so no second connection is taken.
 */
export async function countWarehouses(client: Pick<typeof db, 'warehouse' | 'externalWmsBinding'> = db): Promise<CountWarehouse[]> {
  const external = await externalWmsWarehouseIds(client)
  return client.warehouse.findMany({ where: { active: true, id: { notIn: external } }, select: { id: true, code: true, name: true }, orderBy: { code: 'asc' } })
}

async function assertCountWarehouse(warehouseId: string, client?: Parameters<typeof countWarehouses>[0]): Promise<void> {
  if (!(await countWarehouses(client)).some((w) => w.id === warehouseId)) throw new MobileApiError(422, 'refused', NOT_COUNTABLE_WAREHOUSE)
}

const SUMMARY_SELECT = {
  id: true,
  reference: true,
  warehouseId: true,
  status: true,
  kind: true,
  prepared: true,
  createdAt: true,
  warehouse: { select: { id: true, code: true, name: true } },
  lines: { select: { countedQty: true } },
} as const

type SummaryRow = Prisma.StockCountGetPayload<{ select: typeof SUMMARY_SELECT }>

function toSummary(row: SummaryRow): CountSummary {
  return {
    id: row.id,
    reference: row.reference,
    warehouse: row.warehouse,
    kind: stockCountKind(row),
    createdAt: row.createdAt.toISOString(),
    lines: row.lines.length,
    counted: row.lines.filter((l) => l.countedQty != null).length,
  }
}

export async function loadCountOverview(): Promise<{ rollingSize: number; warehouses: CountWarehouse[]; open: CountSummary[] }> {
  const [size, warehouses] = await Promise.all([getSettingValue(ROLLING_SIZE_KEY), countWarehouses()])
  const open = await db.stockCount.findMany({
    where: { status: { in: ['DRAFT', 'IN_PROGRESS'] }, warehouseId: { in: warehouses.map((w) => w.id) } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: SUMMARY_SELECT,
  })
  return { rollingSize: readRollingSizeValue(size), warehouses, open: open.map(toSummary) }
}

export async function loadCountDetail(countId: string): Promise<CountDetail> {
  const row = await db.stockCount.findUnique({
    where: { id: countId },
    select: { ...SUMMARY_SELECT, lines: { select: { productId: true, sku: true, countedQty: true }, orderBy: { sku: 'asc' } } },
  })
  if (!row) throw new MobileApiError(404, 'not_found', 'This stock count does not exist.')
  await assertCountWarehouse(row.warehouseId)
  const products = await db.product.findMany({
    where: { id: { in: row.lines.map((l) => l.productId) } },
    select: { id: true, name: true, barcode: true, imageUrl: true },
  })
  const byId = new Map(products.map((p) => [p.id, p]))
  return {
    ...toSummary(row),
    open: row.status === 'DRAFT' || row.status === 'IN_PROGRESS',
    items: row.lines.map((l) => ({
      productId: l.productId,
      sku: l.sku,
      name: byId.get(l.productId)?.name ?? l.sku,
      barcode: byId.get(l.productId)?.barcode ?? null,
      imageUrl: byId.get(l.productId)?.imageUrl ?? null,
      countedQty: l.countedQty == null ? null : l.countedQty.toString(),
    })),
  }
}

export type StartCountInput = { requestId: string; warehouseId: string; kind: StockCountKindValue }

/** The count this request id started, or null. The same id for another warehouse or kind is a conflict. */
export async function findStartedCount(input: StartCountInput): Promise<CountSummary | null> {
  const row = await db.stockCount.findUnique({ where: { requestId: input.requestId }, select: SUMMARY_SELECT })
  if (!row) return null
  if (row.warehouseId !== input.warehouseId || stockCountKind(row) !== input.kind) throw requestIdConflict()
  return toSummary(row)
}

/**
 * The products a ROLLING count asks for: in stock in the warehouse, never counted there first, then counted longest ago, then by
 * SKU. "Counted there" means a counted line of a POSTED count of that warehouse, dated when it was posted: a cancelled count's
 * figures were thrown away. Products on another open count of the warehouse are left out.
 */
async function pickRollingProductsTx(tx: Prisma.TransactionClient, warehouseId: string, size: number): Promise<string[]> {
  const rows = await tx.$queryRaw<Array<{ productId: string }>>`
    SELECT sl."productId"
    FROM stock_levels sl
    JOIN products p ON p.id = sl."productId"
    LEFT JOIN (
      SELECT l."productId", MAX(c."completedAt") AS "countedAt"
      FROM stock_count_lines l JOIN stock_counts c ON c.id = l."countId"
      WHERE c."warehouseId" = ${warehouseId} AND c.status = 'COMPLETED' AND l."countedQty" IS NOT NULL
      GROUP BY l."productId"
    ) last ON last."productId" = sl."productId"
    WHERE sl."warehouseId" = ${warehouseId}
      AND sl.quantity > 0
      AND p."lifecycleStatus"::text <> 'ARCHIVED'
      AND p.type::text = ANY(${[...STOCK_COUNTABLE_PRODUCT_TYPES]}::text[])
      AND NOT EXISTS (
        SELECT 1 FROM stock_count_lines l JOIN stock_counts c ON c.id = l."countId"
        WHERE l."productId" = sl."productId" AND c."warehouseId" = ${warehouseId} AND c.status IN ('DRAFT', 'IN_PROGRESS')
      )
    ORDER BY last."countedAt" ASC NULLS FIRST, p.sku ASC
    LIMIT ${size}`
  return rows.map((r) => r.productId)
}

/** The lines a new count of this kind starts with, at their current book quantity (never sent to the scanner). */
async function startingLinesTx(tx: Prisma.TransactionClient, warehouseId: string, kind: StockCountKindValue) {
  if (kind === 'CHOSEN') return []
  let productIds: string[] | undefined
  if (kind === 'ROLLING') {
    const size = await tx.setting.findUnique({ where: { key: ROLLING_SIZE_KEY }, select: { value: true } })
    productIds = await pickRollingProductsTx(tx, warehouseId, readRollingSizeValue(size?.value))
    await tx.$queryRaw`SELECT id FROM stock_levels WHERE "warehouseId" = ${warehouseId} AND "productId" = ANY(${productIds}::text[]) ORDER BY "productId", "warehouseId" FOR UPDATE`
  } else {
    await tx.$queryRaw`SELECT id FROM stock_levels WHERE "warehouseId" = ${warehouseId} ORDER BY "productId", "warehouseId" FOR UPDATE`
  }
  const levels = await tx.stockLevel.findMany({
    // Again under the lock: a picked product that sold out in between is not asked for.
    where: { warehouseId, ...(productIds ? { productId: { in: productIds }, quantity: { gt: 0 } } : {}) },
    select: { productId: true, quantity: true, product: { select: { sku: true, lifecycleStatus: true } } },
    orderBy: { product: { sku: 'asc' } },
  })
  const lines = levels
    .filter((l) => isOperationalProductStatus(l.product.lifecycleStatus))
    .map((l) => ({ productId: l.productId, sku: l.product.sku, expectedQty: l.quantity }))
  if (lines.length === 0) {
    throw new MobileApiError(422, 'refused', kind === 'ROLLING'
      ? 'There is nothing to count: every product with stock in this warehouse is already on an open count, or none has stock.'
      : 'There is nothing to count: no product is stocked in this warehouse.')
  }
  return lines
}

export async function startCount(input: StartCountInput): Promise<CountSummary> {
  const { requestId, warehouseId, kind } = input
  await assertCountWarehouse(warehouseId)
  for (let attempt = 1; ; attempt++) {
    try {
      const outcome = await db.$transaction(async (tx) => {
        await claimRequestId(tx, requestId, 'count')
        const earlier = await tx.stockCount.findUnique({ where: { requestId }, select: { id: true } })
        if (earlier) return null
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${STOCK_COUNT_START_LOCK_NAMESPACE}::int4, hashtext(${warehouseId})::int4)`
        const lines = await startingLinesTx(tx, warehouseId, kind)
        return tx.stockCount.create({
          data: {
            reference: makeStockCountReference(new Date(), Math.random().toString(36).slice(2)),
            warehouseId,
            status: 'DRAFT',
            kind,
            prepared: kind !== 'WHOLE',
            requestId,
            lines: { create: lines },
          },
          select: SUMMARY_SELECT,
        })
      }, TX_OPTIONS)
      // Started by a copy of this request that got there first: its count is the answer.
      if (!outcome) return (await findStartedCount(input))!
      const summary = toSummary(outcome)
      await logActivity({
        entityType: 'STOCK_COUNT', entityId: summary.id, action: 'created', tag: 'stock',
        description: `Started ${kind.toLowerCase()} stock count ${summary.reference} for ${summary.warehouse.name} on a scanner (${summary.lines} lines)`,
      })
      return summary
    } catch (error) {
      if (error instanceof RequestIdClaimedError) throw requestIdConflict()
      // A reference collision: draw another.
      if (attempt < 5 && (error as { code?: string } | null)?.code === 'P2002') continue
      throw error
    }
  }
}

export type SaveLineInput = { requestId: string; countId: string; productId: string; qty: number }
export type SavedLine = { requestId: string; qty: string; matches: boolean }

/** A count figure as it is stored: 4 decimals. */
export function countQty(qty: number): Prisma.Decimal {
  return new Prisma.Decimal(qty).toDecimalPlaces(4)
}

type SaveRow = { requestId: string; countId: string; productId: string; qty: Prisma.Decimal; matches: boolean }

function toSavedLine(row: SaveRow, input: SaveLineInput): SavedLine {
  if (row.countId !== input.countId || row.productId !== input.productId || !row.qty.equals(countQty(input.qty))) throw requestIdConflict()
  return { requestId: row.requestId, qty: row.qty.toString(), matches: row.matches }
}

/** What an earlier save under this request id answered, or null. */
export async function findSavedLine(input: SaveLineInput): Promise<SavedLine | null> {
  const row = await db.stockCountLineSave.findUnique({ where: { requestId: input.requestId } })
  return row ? toSavedLine(row, input) : null
}

/**
 * Save one line's figure and compare it with on-hand under the stock lock, in one transaction: the existing reconcile for that
 * one line. A new request id always compares and stamps again, also when the figure is unchanged: it is a new count.
 */
export async function saveCountLine(input: SaveLineInput, userId: string): Promise<SavedLine> {
  const { requestId, countId, productId } = input
  const qty = countQty(input.qty)
  try {
    const outcome = await db.$transaction(async (tx) => {
      await claimRequestId(tx, requestId, 'count_line')
      const earlier = await tx.stockCountLineSave.findUnique({ where: { requestId } })
      if (earlier) return { saved: toSavedLine(earlier, input), reference: null }

      // Lock order as in reconcileCountTx: the count row, then the stock level.
      await tx.$queryRaw`SELECT id FROM stock_counts WHERE id = ${countId} FOR UPDATE`
      const count = await tx.stockCount.findUnique({ where: { id: countId }, select: { reference: true, status: true, warehouseId: true } })
      if (!count) throw new MobileApiError(404, 'not_found', 'This stock count does not exist.')
      if (count.status === 'COMPLETED') throw new MobileApiError(422, 'refused', 'This stock count has already been checked and booked, so it cannot be changed.')
      if (count.status === 'CANCELLED') throw new MobileApiError(422, 'refused', 'This stock count was cancelled, so it cannot be changed.')
      await assertCountWarehouse(count.warehouseId, tx)

      let line = await tx.stockCountLine.findUnique({ where: { countId_productId: { countId, productId } }, select: { id: true } })
      if (!line) {
        const product = await tx.product.findUnique({ where: { id: productId }, select: { sku: true, type: true, lifecycleStatus: true } })
        if (!product) throw new MobileApiError(404, 'not_found', 'This product does not exist.')
        if (!isOperationalProductStatus(product.lifecycleStatus)) throw new MobileApiError(422, 'refused', describeNotCountable([{ sku: product.sku, why: 'ARCHIVED' }]))
        if (!isStockCountableProductType(product.type)) throw new MobileApiError(422, 'refused', describeNotCountable([{ sku: product.sku, why: 'TYPE' }]))
        // The book figure is stamped by the reconcile just below.
        line = await tx.stockCountLine.create({ data: { countId, productId, sku: product.sku, expectedQty: 0 }, select: { id: true } })
      }
      await reconcileCountTx(tx, { countId, counts: [{ lineId: line.id, countedQty: qty.toNumber() }], lineIds: [line.id], restampMatched: true })
      const stamped = await tx.stockCountLine.findUniqueOrThrow({ where: { id: line.id }, select: { countedQty: true, reconciledQty: true } })
      const row = await tx.stockCountLineSave.create({ data: { requestId, countId, productId, qty, matches: isMatchedStockCountLine(stamped), userId } })
      return { saved: toSavedLine(row, input), reference: count.reference }
    }, TX_OPTIONS)
    if (outcome.reference) {
      await logActivity({
        entityType: 'STOCK_COUNT', entityId: countId, action: 'line_counted', tag: 'stock',
        description: `Counted a line of stock count ${outcome.reference} on a scanner: ${outcome.saved.qty}, ${outcome.saved.matches ? 'matches' : 'does not match'}`,
        metadata: { productId, qty: outcome.saved.qty, matches: outcome.saved.matches },
      })
    }
    return outcome.saved
  } catch (error) {
    if (error instanceof RequestIdClaimedError) throw requestIdConflict()
    throw error
  }
}
