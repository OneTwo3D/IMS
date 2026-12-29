/**
 * What the COGS report needs to know about the bundle lines behind its component dispatches: what each line is worth in the period, and every
 * component dispatched for it in the period (whatever the report is filtered to, so a filtered view shows the same shares as the whole report).
 */
import { StockMovementType } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { UNCOMMITTED_SHIPMENT_STATUS } from '@/lib/domain/inventory/reservation-residual'
import { ExactFigure } from '@/lib/domain/math/exact-figure'
import { toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { calculateDecimalCoverageByLine } from '@/lib/products/fulfillment-coverage'
import { lineFulfillmentRequirements } from '@/lib/products/fulfillment-requirement-snapshot'
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'
import type { BundleSplitUnit } from '@/lib/domain/inventory/cogs-bundle-split'

export type BundleLine = {
  lineId: string
  orderId: string
  productId: string
  sku: string
  name: string
  totalBase: DecimalInput
  orderedQty: DecimalInput
  /** Whole bundles dispatched in the period, and on committed shipments at any time (the coverage Gross Margin uses). */
  dispatchedQty: DecimalInput
  shippedQty: DecimalInput
  units: BundleSplitUnit[]
}

export function bundleUnitKey(productId: string, warehouseId: string | null): string {
  return `${productId}|${warehouseId ?? ''}`
}

export async function loadBundleLines(lineIds: string[], from: Date, toExclusive: Date): Promise<BundleLine[]> {
  if (lineIds.length === 0) return []
  const [lines, movements, committed, entries] = await Promise.all([
    db.salesOrderLine.findMany({
      where: { id: { in: lineIds } },
      select: { id: true, orderId: true, productId: true, qty: true, totalBase: true, fulfillmentRequirements: true, product: { select: { sku: true, name: true } } },
    }),
    db.stockMovement.findMany({
      where: { type: StockMovementType.SALE_DISPATCH, referenceType: 'SalesOrder', createdAt: { gte: from, lt: toExclusive }, shipmentLine: { lineId: { in: lineIds } } },
      select: { productId: true, qty: true, shipmentLine: { select: { lineId: true } } },
    }),
    db.shipmentLine.findMany({
      where: { lineId: { in: lineIds }, shipment: { status: { not: UNCOMMITTED_SHIPMENT_STATUS } } },
      select: { lineId: true, productId: true, qty: true },
    }),
    db.cogsEntry.findMany({
      where: { createdAt: { gte: from, lt: toExclusive }, movement: { type: StockMovementType.SALE_DISPATCH, shipmentLine: { lineId: { in: lineIds } } } },
      select: { qty: true, totalCostBase: true, movement: { select: { productId: true, fromWarehouseId: true, toWarehouseId: true, shipmentLine: { select: { lineId: true } } } } },
    }),
  ])
  const graph = await loadFulfillmentProductGraph(db, [...new Set(lines.map((line) => line.productId).filter((id): id is string => id != null))])
  const requirements = new Map(lines.map((line) => [line.id, lineFulfillmentRequirements(line, graph)]))
  const dispatched = calculateDecimalCoverageByLine(requirements, movements.flatMap((m) => m.shipmentLine ? [{ lineId: m.shipmentLine.lineId, productId: m.productId, qty: m.qty }] : []))
  const shipped = calculateDecimalCoverageByLine(requirements, committed)
  const units = new Map<string, Map<string, { cost: ReturnType<typeof toDecimal>; qty: ReturnType<typeof toDecimal> }>>()
  for (const entry of entries) {
    const lineId = entry.movement.shipmentLine?.lineId
    if (!lineId) continue
    const byUnit = units.get(lineId) ?? new Map()
    const key = bundleUnitKey(entry.movement.productId, entry.movement.fromWarehouseId ?? entry.movement.toWarehouseId)
    const unit = byUnit.get(key) ?? { cost: toDecimal(0), qty: toDecimal(0) }
    byUnit.set(key, { cost: unit.cost.add(toDecimal(entry.totalCostBase)), qty: unit.qty.add(toDecimal(entry.qty)) })
    units.set(lineId, byUnit)
  }
  return lines.flatMap((line) => line.productId
    ? [{
        lineId: line.id,
        orderId: line.orderId,
        productId: line.productId,
        sku: line.product?.sku ?? '',
        name: line.product?.name ?? '',
        totalBase: line.totalBase,
        orderedQty: line.qty,
        dispatchedQty: dispatched.get(line.id) ?? toDecimal(0),
        shippedQty: shipped.get(line.id) ?? toDecimal(0),
        units: [...(units.get(line.id) ?? [])].map(([key, unit]) => ({ key, cost: unit.cost, qty: unit.qty })),
      }]
    : [])
}

/** The part of the line's net value the period's dispatches earn: whole bundles dispatched over the bundles the value is spread on. */
export function bundleLineRevenue(line: BundleLine, denominatorQty: ExactFigure): ExactFigure {
  const dispatched = ExactFigure.of(line.dispatchedQty)
  if (dispatched.sign() <= 0 || denominatorQty.sign() <= 0) return ExactFigure.zero()
  if (denominatorQty.sub(dispatched).sign() <= 0) return ExactFigure.of(line.totalBase)
  return ExactFigure.of(line.totalBase).mulDiv(dispatched, denominatorQty)
}
