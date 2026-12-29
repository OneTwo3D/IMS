import { roundQuantity, toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'

/**
 * PURE checks of an IMS record found by its reference when the Qoblex delta sync resumes an interrupted run: it is carried on (sent, dispatched, received or
 * recorded as synced) only when it is what the sync would write from the Qoblex document as it reads NOW. Each returns the first difference, or null.
 */

/** A quantity at the scale of the IMS quantity columns, Decimal(12,4). */
const atScale = (value: DecimalInput) => roundQuantity(toDecimal(value), 4)

export interface TransferContent { fromWarehouseId: string; toWarehouseId: string; lines: Array<{ productId: string; qty: DecimalInput }> }

/** Warehouses, products and quantities. Lines are compared as quantities per product, so their order and a product split over two lines do not matter. */
export function transferMismatch(existing: TransferContent, wanted: TransferContent): string | null {
  if (existing.fromWarehouseId !== wanted.fromWarehouseId) return 'the source warehouse differs'
  if (existing.toWarehouseId !== wanted.toWarehouseId) return 'the destination warehouse differs'
  const totals = (lines: TransferContent['lines']) => {
    const byProduct = new Map<string, number>()
    // createTransfer drops a line with no quantity, so the sync never writes one.
    for (const l of lines) if (Number(l.qty) > 0) byProduct.set(l.productId, atScale(l.qty).plus(byProduct.get(l.productId) ?? 0).toNumber())
    return [...byProduct].sort(([a], [b]) => a.localeCompare(b)).map(([id, qty]) => `${id}=${qty}`).join(',')
  }
  return totals(existing.lines) === totals(wanted.lines) ? null : 'the products or quantities differ'
}

export interface ExistingGoodsOrder {
  type: string
  supplierName: string | null
  currency: string
  pricesIncludeVat: boolean
  /** The order-level discount, which the sync never sets. */
  discountAmount: DecimalInput
  destinationWarehouseId: string | null
  /** The order's additional costs (shipping, discount) as one figure. */
  directFreightForeign: DecimalInput
  lines: Array<{ productId: string; qty: DecimalInput; totalForeign: DecimalInput; taxForeign: DecimalInput; /** The pack the line was ordered in; null for pieces. */ purchaseUnitId: string | null; purchaseUnitQty: DecimalInput | null }>
}

export interface WantedGoodsOrder {
  supplierName: string
  currency: string
  pricesIncludeVat: boolean
  /** Null when the Qoblex order names no location: the sync writes none, so a destination set in IMS since is not a difference. */
  destinationWarehouseId: string | null
  /** The net of the Qoblex order's cost lines, which the sync writes as an additional cost; 0 without one. */
  additionalCostForeign: number
  /** The line inputs the sync hands to `createPurchaseOrder`: the price and discount are in the order's own tax convention. */
  lines: Array<{ productId: string; qty: number; unitCostForeign: number; discountAmount: number; purchaseUnitId?: string; purchaseUnitQty?: number }>
}

/**
 * Supplier, currency, lines, quantities, prices and purchase units. A price is compared as the line's amount after its discount, in the convention Qoblex gives it (with tax
 * when the order's prices include tax, so a tax rate changed in IMS since does not read as a difference), to the precision the line totals are stored at.
 */
export function goodsOrderMismatch(existing: ExistingGoodsOrder, wanted: WantedGoodsOrder): string | null {
  if (existing.type !== 'GOODS') return 'it is not a goods purchase order'
  if ((existing.supplierName ?? '').trim().toLowerCase() !== wanted.supplierName.trim().toLowerCase()) return 'the supplier differs'
  if (existing.currency.trim().toUpperCase() !== wanted.currency.trim().toUpperCase()) return 'the currency differs'
  if (existing.pricesIncludeVat !== wanted.pricesIncludeVat) return 'whether prices include tax differs'
  if (wanted.destinationWarehouseId && existing.destinationWarehouseId !== wanted.destinationWarehouseId) return 'the destination warehouse differs'
  if (!toDecimal(existing.discountAmount).isZero()) return 'it has an order discount'
  if (!(Math.abs(toDecimal(existing.directFreightForeign).toNumber() - wanted.additionalCostForeign) <= 0.0001)) return 'the shipping and discount costs differ'
  if (existing.lines.length !== wanted.lines.length) return `IMS has ${existing.lines.length} line(s), Qoblex has ${wanted.lines.length}`
  type Row = { productId: string; qty: number; amount: number; pack: string }
  const packOf = (id: string | null | undefined, packs: DecimalInput | null | undefined) => (id == null ? '' : `${id}=${packs == null ? '' : atScale(packs).toNumber()}`)
  const sorted = (rows: Row[]) => rows.sort((a, b) => a.productId.localeCompare(b.productId) || a.qty - b.qty || a.amount - b.amount || a.pack.localeCompare(b.pack))
  const have = sorted(existing.lines.map((l) => ({ productId: l.productId, qty: atScale(l.qty).toNumber(), amount: toDecimal(l.totalForeign).plus(existing.pricesIncludeVat ? toDecimal(l.taxForeign) : 0).toNumber(), pack: packOf(l.purchaseUnitId, l.purchaseUnitQty) })))
  const want = sorted(wanted.lines.map((l) => ({ productId: l.productId, qty: atScale(l.qty).toNumber(), amount: Math.max(0, l.qty * l.unitCostForeign - l.discountAmount), pack: packOf(l.purchaseUnitId, l.purchaseUnitQty) })))
  for (const [index, w] of want.entries()) {
    const h = have[index]
    if (h.productId !== w.productId || h.qty !== w.qty) return 'the products or quantities differ'
    if (!(Math.abs(h.amount - w.amount) <= 0.0001)) return 'the prices differ'
    if (h.pack !== w.pack) return 'the purchase units differ'
  }
  return null
}
