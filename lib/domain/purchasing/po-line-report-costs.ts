/**
 * WHAT A PURCHASE ORDER LINE'S UNITS COST, LANDED, FOR REPORTS. Read-only.
 *
 * Received units cost what their stock cost layers say. Units still to come cost what a receipt today would lay, from the same allocation a receipt
 * uses (`computeLandedCostForPendingLines`), at the order's exchange rate. `PurchaseOrderLine.landedUnitCostBase` is not read: only a landed-cost
 * recalculation writes it, so it is 0 on an order received with its own shipping.
 */
import { Prisma } from '@/app/generated/prisma/client'
import {
  loadPurchaseOrderLineLandedQty,
  purchaseOrderLineExpectedQty,
  requirePoLineLandedQty,
  type PurchaseOrderLandedQtyClient,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import { goodsUnitCostAfterHeaderDiscount, headerDiscountFactorForPo } from '@/lib/domain/purchasing/landed-cost-allocation'
import { computeLandedCostForPendingLines, CONTRIBUTING_LANDED_COST_LINK_WHERE } from '@/lib/domain/purchasing/landed-cost-service'

export type PoLineReportCost = {
  /** Ordered units now in stock or passed through it (supplier replacements left out). */
  receivedQty: Prisma.Decimal
  /** Of `receivedQty`, the units whose cost layers were found. 0: the "actual" figures below are the expected ones. */
  costedQty: Prisma.Decimal
  /** Ordered units still to come. */
  outstandingQty: Prisma.Decimal
  actualGoodsUnit: Prisma.Decimal
  actualLandedUnit: Prisma.Decimal
  expectedGoodsUnit: Prisma.Decimal
  expectedLandedUnit: Prisma.Decimal
}

type CostOrder = {
  id: string
  status: string
  subtotalBase: Prisma.Decimal
  lines: Array<{
    id: string
    qty: Prisma.Decimal
    qtyReceived: Prisma.Decimal
    qtyReopened: Prisma.Decimal
    qtyReplaced: Prisma.Decimal
    qtyClosedShort: Prisma.Decimal
    qtyClosedBilled: Prisma.Decimal
    unitCostBase: Prisma.Decimal
    totalBase: Prisma.Decimal
    product: { weight: Prisma.Decimal | null } | null
  }>
  freightCostLines?: Array<{ id: string; amountBase: Prisma.Decimal; distributionMethod: string }>
  landedCostLinks?: Array<{ freightPO: { freightCostLines: Array<{ id: string; amountBase: Prisma.Decimal; distributionMethod: string }> } }>
}

type CostLayerRow = { poLineId: string | null; receivedQty: Prisma.Decimal; unitCostBase: Prisma.Decimal; goodsUnitCostBase: Prisma.Decimal | null }

export type PoLineReportCostClient = PurchaseOrderLandedQtyClient & {
  purchaseOrder: { findMany(args?: unknown): Promise<unknown[]> }
  costLayer: { findMany(args?: unknown): Promise<unknown[]> }
}

const zero = () => new Prisma.Decimal(0)
const CHUNK = 1000

function chunks<T>(values: T[]): T[][] {
  return Array.from({ length: Math.ceil(values.length / CHUNK) }, (_, i) => values.slice(i * CHUNK, (i + 1) * CHUNK))
}

export async function loadPoLineReportCosts(client: unknown, poIds: string[]): Promise<Map<string, PoLineReportCost>> {
  const reader = client as PoLineReportCostClient
  const result = new Map<string, PoLineReportCost>()
  for (const ids of chunks([...new Set(poIds)])) {
    const orders = await reader.purchaseOrder.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        status: true,
        subtotalBase: true,
        lines: {
          select: {
            id: true, qty: true, qtyReceived: true, qtyReopened: true, qtyReplaced: true, qtyClosedShort: true, qtyClosedBilled: true,
            unitCostBase: true, totalBase: true, product: { select: { weight: true } },
          },
        },
        freightCostLines: { select: { id: true, amountBase: true, distributionMethod: true } },
        landedCostLinks: {
          where: { ...CONTRIBUTING_LANDED_COST_LINK_WHERE },
          select: { freightPO: { select: { freightCostLines: { select: { id: true, amountBase: true, distributionMethod: true } } } } },
        },
      },
    }) as CostOrder[]
    const lines = orders.flatMap((order) => order.lines)
    if (lines.length === 0) continue
    const [landed, layers] = await Promise.all([
      loadPurchaseOrderLineLandedQty(reader, lines),
      reader.costLayer.findMany({
        // Layers laid by a receipt of ordered units: not a supplier replacement's (the value that left), not a customer return's.
        where: { poLineId: { in: lines.map((line) => line.id) }, replacementValueId: null, returnMovementId: null },
        select: { poLineId: true, receivedQty: true, unitCostBase: true, goodsUnitCostBase: true },
      }) as Promise<CostLayerRow[]>,
    ])
    const layersByLine = new Map<string, CostLayerRow[]>()
    for (const layer of layers) {
      if (!layer.poLineId) continue
      const list = layersByLine.get(layer.poLineId) ?? []
      list.push(layer)
      layersByLine.set(layer.poLineId, list)
    }
    for (const order of orders) {
      const headerDiscountFactor = headerDiscountFactorForPo(order)
      const allocation = computeLandedCostForPendingLines({
        lines: order.lines.map((line) => ({
          id: line.id,
          qty: line.qty,
          qtyClosedShort: line.qtyClosedShort,
          unitCostBase: line.unitCostBase,
          totalBase: line.totalBase,
          landedUnitCostBase: 0,
          weight: line.product?.weight ?? null,
          headerDiscountFactor,
        })),
        directCostLines: order.freightCostLines ?? [],
        linkedCostLines: (order.landedCostLinks ?? []).flatMap((link) => link.freightPO.freightCostLines),
      })
      for (const line of order.lines) {
        const goods = goodsUnitCostAfterHeaderDiscount(line.unitCostBase, headerDiscountFactor).toDecimalPlaces(6, Prisma.Decimal.ROUND_HALF_UP)
        const expectedLanded = new Prisma.Decimal(allocation.grossUnitCostBaseByLine.get(line.id) ?? goods)
        const expectedQty = purchaseOrderLineExpectedQty(line)
        const received = Prisma.Decimal.max(new Prisma.Decimal(requirePoLineLandedQty(landed, line.id).qty).sub(line.qtyReplaced ?? 0), 0)
        // A cancelled or closed order brings nothing more.
        const outstanding = order.status === 'CANCELLED' || order.status === 'CLOSED' ? zero() : Prisma.Decimal.max(expectedQty.sub(received), 0)
        let layerQty = zero()
        let layerValue = zero()
        let layerGoods = zero()
        for (const layer of layersByLine.get(line.id) ?? []) {
          const qty = new Prisma.Decimal(layer.receivedQty)
          layerQty = layerQty.add(qty)
          layerValue = layerValue.add(qty.mul(layer.unitCostBase))
          layerGoods = layerGoods.add(qty.mul(layer.goodsUnitCostBase ?? goods))
        }
        const costed = layerQty.gt(0)
        result.set(line.id, {
          receivedQty: received,
          costedQty: costed ? received : zero(),
          outstandingQty: outstanding,
          actualGoodsUnit: costed ? layerGoods.div(layerQty) : goods,
          actualLandedUnit: costed ? layerValue.div(layerQty) : expectedLanded,
          expectedGoodsUnit: goods,
          expectedLandedUnit: expectedLanded,
        })
      }
    }
  }
  return result
}

/** Landed value of every unit of the line: the received ones at their stock cost, the rest at the expected cost. */
export function landedValue(cost: PoLineReportCost): Prisma.Decimal {
  return cost.actualLandedUnit.mul(cost.receivedQty).add(cost.expectedLandedUnit.mul(cost.outstandingQty))
}

/** The landed cost of one unit of the line, over received and outstanding units alike. */
export function landedUnit(cost: PoLineReportCost | undefined): Prisma.Decimal {
  if (!cost) return zero()
  const qty = cost.receivedQty.add(cost.outstandingQty)
  return qty.gt(0) ? landedValue(cost).div(qty) : cost.expectedLandedUnit
}

/** The landed cost of one received unit (expected, where nothing has been received). */
export function receivedLandedUnit(cost: PoLineReportCost | undefined): Prisma.Decimal {
  return cost?.actualLandedUnit ?? zero()
}
