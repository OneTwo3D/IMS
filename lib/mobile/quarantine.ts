/**
 * Quarantine on the handheld scanner (app/api/mobile/v1/quarantine): what is there, since when, and the holds on it.
 * The hold limit on moves and write-offs is lib/domain/inventory/quarantine-hold-guard.ts.
 */
import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { logActivityInTransaction } from '@/lib/activity-log'
import { lockStockLevelRow } from '@/lib/cost-layers'
import { openHeldQty, quantityNotOnHold } from '@/lib/domain/inventory/quarantine-hold-guard'
import { claimRequestId, RequestIdClaimedError } from '@/lib/domain/inventory/request-claim'
import { toDecimal } from '@/lib/domain/math/decimal'
import { requestIdConflict } from '@/lib/mobile/committed'
import { externalWmsWarehouseIds, type CountWarehouse, type QuarantineHoldDto, type QuarantineList } from '@/lib/mobile/dto'
import { MobileApiError } from '@/lib/mobile/route'

const TX_OPTIONS = { maxWait: 5000, timeout: 20000 }

/**
 * The quarantine warehouse the IMS runs itself: the single active QUARANTINE warehouse that no active WMS binding uses, as its
 * warehouse or as its returns warehouse. Null when there is none or more than one.
 */
export async function findQuarantineWarehouse(
  client: Pick<typeof db, 'warehouse' | 'externalWmsBinding'> = db,
): Promise<CountWarehouse | null> {
  const external = await externalWmsWarehouseIds(client)
  const found = await client.warehouse.findMany({
    where: { active: true, type: 'QUARANTINE', id: { notIn: external } },
    select: { id: true, code: true, name: true },
    take: 2,
  })
  return found.length === 1 ? found[0] : null
}

/**
 * When each product's stock here last rose from none to some, in one query over its movements: walking back from on-hand, the
 * newest instant before which nothing was left. A product whose movements do not reach such an instant (older ones purged, stock
 * written without a movement) is not in the map. Movements of one instant count together.
 */
async function loadStockedSince(warehouseId: string, productIds: string[]): Promise<Map<string, Date>> {
  if (productIds.length === 0) return new Map()
  const rows = await db.$queryRaw<Array<{ productId: string; since: Date }>>`
    WITH per_instant AS (
      SELECT m."productId" AS pid, m."createdAt" AS at,
        SUM(CASE WHEN m."toWarehouseId" = ${warehouseId} THEN m.qty ELSE 0 END)
          - SUM(CASE WHEN m."fromWarehouseId" = ${warehouseId} THEN m.qty ELSE 0 END) AS delta
      FROM stock_movements m
      WHERE m."productId" IN (${Prisma.join(productIds)})
        AND (m."toWarehouseId" = ${warehouseId} OR m."fromWarehouseId" = ${warehouseId})
      GROUP BY m."productId", m."createdAt"
    ), walked AS (
      SELECT pid, at, delta, SUM(delta) OVER (PARTITION BY pid ORDER BY at DESC) AS this_and_newer
      FROM per_instant
    )
    SELECT DISTINCT ON (w.pid) w.pid AS "productId", w.at AS since
    FROM walked w
    JOIN stock_levels s ON s."productId" = w.pid AND s."warehouseId" = ${warehouseId}
    WHERE s.quantity > 0 AND s.quantity - w.this_and_newer <= 0 AND s.quantity - w.this_and_newer + w.delta > 0
    ORDER BY w.pid, w.at DESC`
  return new Map(rows.map((row) => [row.productId, row.since]))
}

const HOLD_SELECT = { id: true, productId: true, qty: true, reason: true, createdById: true, createdAt: true } as const
type HoldRow = Prisma.QuarantineHoldGetPayload<{ select: typeof HOLD_SELECT }>

async function holderNames(holds: HoldRow[], client: Pick<typeof db, 'user'> = db): Promise<Map<string, string>> {
  const users = await client.user.findMany({ where: { id: { in: [...new Set(holds.map((h) => h.createdById))] } }, select: { id: true, name: true } })
  return new Map(users.map((u) => [u.id, u.name]))
}

const toHold = (hold: HoldRow, names: Map<string, string>): QuarantineHoldDto => ({
  id: hold.id,
  qty: hold.qty.toString(),
  reason: hold.reason,
  at: hold.createdAt.toISOString(),
  by: names.get(hold.createdById) ?? '',
})

/**
 * The products with stock on hand in the quarantine warehouse, and any that still has an open hold there (a web move or adjustment
 * may have taken the stock from under it; it must stay visible to be ended). Oldest `since` first, unknown last, then by SKU.
 */
export async function loadQuarantine(): Promise<QuarantineList> {
  const warehouse = await findQuarantineWarehouse()
  if (!warehouse) return { warehouse: null, items: [] }
  const holds = await db.quarantineHold.findMany({
    where: { warehouseId: warehouse.id, endedAt: null },
    select: HOLD_SELECT,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
  const products = await db.product.findMany({
    where: {
      OR: [
        { stockLevels: { some: { warehouseId: warehouse.id, quantity: { gt: 0 } } } },
        { id: { in: holds.map((h) => h.productId) } },
      ],
    },
    select: {
      id: true,
      sku: true,
      name: true,
      barcode: true,
      imageUrl: true,
      stockLevels: { where: { warehouseId: warehouse.id }, select: { quantity: true, reservedQty: true } },
    },
  })
  const [since, names] = await Promise.all([loadStockedSince(warehouse.id, products.map((p) => p.id)), holderNames(holds)])
  const time = (productId: string) => since.get(productId)?.getTime() ?? Number.POSITIVE_INFINITY
  products.sort((a, b) => (time(a.id) === time(b.id) ? (a.sku < b.sku ? -1 : 1) : time(a.id) - time(b.id)))
  return {
    warehouse,
    items: products.map((product) => {
      const own = holds.filter((h) => h.productId === product.id)
      const onHand = toDecimal(product.stockLevels[0]?.quantity ?? 0)
      const held = own.reduce((sum, h) => sum.plus(toDecimal(h.qty)), toDecimal(0))
      return {
        productId: product.id,
        sku: product.sku,
        name: product.name,
        barcode: product.barcode,
        imageUrl: product.imageUrl,
        qty: onHand.toString(),
        available: quantityNotOnHold(onHand, product.stockLevels[0]?.reservedQty ?? 0, held).toString(),
        since: since.get(product.id)?.toISOString() ?? null,
        holds: own.map((h) => toHold(h, names)),
      }
    }),
  }
}

export type PlaceHoldInput = { requestId: string; productId: string; qty: number; reason: string }

const holdQty = (qty: number) => new Prisma.Decimal(qty).toDecimalPlaces(4)

/** The answer to a hold already placed under this request id (also one since ended); 409 for other content; null when there is none. */
export async function findPlacedHold(
  input: PlaceHoldInput,
  client: Pick<typeof db, 'quarantineHold' | 'user'> = db,
): Promise<QuarantineHoldDto | null> {
  const hold = await client.quarantineHold.findUnique({ where: { requestId: input.requestId }, select: HOLD_SELECT })
  if (!hold) return null
  if (hold.productId !== input.productId || !hold.qty.equals(holdQty(input.qty)) || hold.reason !== input.reason) throw requestIdConflict()
  return toHold(hold, await holderNames([hold], client))
}

/** Puts `qty` of a product on hold in quarantine, at most what is neither reserved nor already on hold. Once per request id. */
export async function placeHold(input: PlaceHoldInput, userId: string): Promise<QuarantineHoldDto> {
  const qty = holdQty(input.qty)
  return db.$transaction(async (tx) => {
    try {
      await claimRequestId(tx, input.requestId, 'hold')
    } catch (error) {
      // Another kind of write took the id after the route had looked.
      throw error instanceof RequestIdClaimedError ? requestIdConflict() : error
    }
    const earlier = await findPlacedHold(input, tx)
    if (earlier) return earlier
    const warehouse = await findQuarantineWarehouse(tx)
    if (!warehouse) throw new MobileApiError(422, 'refused', 'There is no single quarantine warehouse that the IMS runs itself.')
    const product = await tx.product.findUnique({ where: { id: input.productId }, select: { sku: true } })
    if (!product) throw new MobileApiError(404, 'not_found', 'Product not found.')
    // The lock every scanner move and write-off reads the holds under, so the two cannot both pass.
    const level = await lockStockLevelRow(tx, input.productId, warehouse.id)
    const free = quantityNotOnHold(level.quantity, level.reservedQty, await openHeldQty(tx, input.productId, warehouse.id))
    if (qty.greaterThan(free)) {
      throw new MobileApiError(422, 'refused', `Only ${free.toString()} × ${product.sku} in ${warehouse.code} can be put on hold. Look again.`)
    }
    const hold = await tx.quarantineHold.create({
      data: { productId: input.productId, warehouseId: warehouse.id, qty, reason: input.reason, requestId: input.requestId, createdById: userId },
      select: HOLD_SELECT,
    })
    // The reason is free text and stays on the hold only.
    await logActivityInTransaction(tx, {
      userId,
      entityType: 'PRODUCT',
      entityId: input.productId,
      action: 'quarantine_hold_placed',
      tag: 'stock',
      description: `Put ${qty.toString()} × ${product.sku} on hold in ${warehouse.code}`,
      metadata: { holdId: hold.id, warehouseId: warehouse.id, qty: qty.toString() },
    })
    return toHold(hold, await holderNames([hold], tx))
  }, TX_OPTIONS)
}

/** Ends a hold; it stays as history. Unknown or already ended: nothing happens. */
export async function endHold(holdId: string, userId: string): Promise<void> {
  await db.$transaction(async (tx) => {
    const ended = await tx.quarantineHold.updateMany({ where: { id: holdId, endedAt: null }, data: { endedAt: new Date(), endedById: userId } })
    if (ended.count === 0) return
    const hold = await tx.quarantineHold.findUniqueOrThrow({
      where: { id: holdId },
      select: { productId: true, warehouseId: true, qty: true, product: { select: { sku: true } }, warehouse: { select: { code: true } } },
    })
    await logActivityInTransaction(tx, {
      userId,
      entityType: 'PRODUCT',
      entityId: hold.productId,
      action: 'quarantine_hold_ended',
      tag: 'stock',
      description: `Ended the hold on ${hold.qty.toString()} × ${hold.product.sku} in ${hold.warehouse.code}`,
      metadata: { holdId, warehouseId: hold.warehouseId, qty: hold.qty.toString() },
    })
  }, TX_OPTIONS)
}
