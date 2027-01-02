/**
 * A CONFIRMED ORDER'S EDIT THAT DOES NOT TOUCH ITS MONEY OR ITS STOCK LEAVES THEM AS THEY ARE.
 *
 * The edit re-prices the order by the builder a new order uses. That does not reproduce every stored order: a shop order's VAT is the shop's own (rounded per line), a rate row can have changed since, and an
 * operator may have placed the reservations by hand. So an edit of the notes alone must neither re-price the order nor release and re-reserve its stock.
 */
import { orderFormShipping } from '@/lib/domain/sales/order-form-shipping'

type Figure = { toString(): string } | number | null

export type StoredLineMoney = {
  id: string
  productId: string | null
  qty: Figure
  unitPriceForeign: Figure
  unitPriceBase: Figure
  discountAmount: Figure
  taxRateId: string | null
  taxForeign: Figure
  taxBase: Figure
  totalForeign: Figure
  totalBase: Figure
}

export type StoredOrderMoney = {
  taxRateName: string | null
  taxRatePercent: Figure
  shippingForeign: Figure
  shippingBase: Figure
  discountAmount: Figure
  discountTaxSplit: unknown
  subtotalForeign: Figure
  subtotalBase: Figure
  taxForeign: Figure
  taxBase: Figure
  totalForeign: Figure
  totalBase: Figure
  shipFromWarehouseId: string | null
  lines: StoredLineMoney[]
}

type EditedInput = {
  shipFromWarehouseId?: string
  pricesIncludeVat?: boolean
  shippingForeign?: number
  fees?: ReadonlyArray<{ amount: number }>
  orderDiscountForeign?: number
  lines: ReadonlyArray<{ productId: string; qty: number; unitPriceForeign: number; discountAmount?: number }>
}

const near = (a: unknown, b: unknown, tolerance: number): boolean => Math.abs(Number(a ?? 0) - Number(b ?? 0)) <= tolerance + 1e-9

/**
 * `continued` says which stored line each edited line continues (matchContinuedOrderLines). `stockUnchanged`: the same lines, products, quantities and warehouse, so the reservations stand.
 * `moneyUnchanged`: every input that prices the order is what the order holds, so its stored figures stand.
 */
export function assessConfirmedEdit(args: {
  stored: StoredOrderMoney
  input: EditedInput
  continued: ReadonlyArray<string | null>
  /** The rate each edited line resolved to. */
  resolved: ReadonlyArray<{ taxRateId: string | null; taxRateValue: number }>
  /** The basis the stored amounts are in (storedAmountsIncludeVat). */
  storedAmountsIncludeVat: boolean
  /** Whether the order's VAT rate (shipping, fees and the order discount) is the one it holds. */
  headerRateUnchanged: boolean
  /** Whether the re-priced order would tax its order discount per line rate (the apportionment switch). */
  apportionsDiscount: boolean
}): { stockUnchanged: boolean; moneyUnchanged: boolean } {
  const { stored, input, continued, resolved } = args
  const byId = new Map(stored.lines.map((line) => [line.id, line]))
  const pairs = input.lines.map((line, index) => ({ line, index, was: byId.get(continued[index] ?? '') }))
  const sameLines = input.lines.length === stored.lines.length
    && pairs.every(({ line, was }) => was !== undefined && (was.productId ?? '') === line.productId && near(was.qty, line.qty, 0))
  const stockUnchanged = sameLines && (input.shipFromWarehouseId || null) === stored.shipFromWarehouseId
  const shipping = (input.fees ?? []).reduce((sum, fee) => sum + fee.amount, input.shippingForeign ?? 0)
  const shown = orderFormShipping({
    shippingForeign: Number(stored.shippingForeign ?? 0),
    taxRatePercent: stored.taxRatePercent == null ? null : Number(stored.taxRatePercent),
    amountsIncludeVat: args.storedAmountsIncludeVat,
  })
  const moneyUnchanged = sameLines
    && args.headerRateUnchanged
    // Switching the apportionment on or off re-prices the discount on the next save, as it always has.
    && args.apportionsDiscount === Boolean(stored.discountTaxSplit)
    && Boolean(input.pricesIncludeVat) === args.storedAmountsIncludeVat
    && near(shipping, shown, 0)
    && near(input.orderDiscountForeign, stored.discountAmount, 0.0001)
    && pairs.every(({ line, index, was }) => {
      const rate = resolved[index]!
      // A line that names no rate row and carries no VAT is unchanged by a rate of nothing.
      const sameRate = rate.taxRateId === was!.taxRateId || (was!.taxRateId === null && rate.taxRateValue === 0 && Number(was!.taxForeign ?? 0) === 0)
      return sameRate && near(line.unitPriceForeign, was!.unitPriceForeign, 0.000001) && near(line.discountAmount, was!.discountAmount, 0.0001)
    })
  return { stockUnchanged, moneyUnchanged }
}

/** Puts the stored figures back over the re-priced ones, in place, so everything after (the paid-total rule, the write, the audit entry) sees the order's own money. */
export function keepStoredMoney(
  model: { lines: object[]; totals: object; discountTaxSplit?: unknown },
  stored: StoredOrderMoney,
  continued: ReadonlyArray<string | null>,
): void {
  const byId = new Map(stored.lines.map((line) => [line.id, line]))
  model.lines.forEach((line, index) => {
    const was = byId.get(continued[index]!)!
    Object.assign(line, {
      unitPriceForeign: Number(was.unitPriceForeign),
      unitPriceBase: Number(was.unitPriceBase),
      discountAmount: Number(was.discountAmount ?? 0),
      taxRateId: was.taxRateId,
      taxForeign: Number(was.taxForeign),
      taxBase: Number(was.taxBase),
      totalForeign: Number(was.totalForeign),
      totalBase: Number(was.totalBase),
    })
  })
  Object.assign(model.totals, {
    subtotalForeign: Number(stored.subtotalForeign),
    subtotalBase: Number(stored.subtotalBase),
    shippingForeign: Number(stored.shippingForeign),
    shippingBase: stored.shippingBase == null ? null : Number(stored.shippingBase),
    taxForeign: Number(stored.taxForeign),
    taxBase: Number(stored.taxBase),
    totalForeign: Number(stored.totalForeign),
    totalBase: Number(stored.totalBase),
    discountAmount: Number(stored.discountAmount ?? 0),
  })
  model.discountTaxSplit = stored.discountTaxSplit ?? undefined
}
