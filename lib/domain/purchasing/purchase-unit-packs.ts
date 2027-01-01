import { toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'

/**
 * The pack count of a stock quantity, as the order form keeps the two (`qty = packs x conversionFactor`, packs may be a
 * fraction). Null where no count of four decimals gives the quantity back exactly: a line then holds no pack conversion
 * rather than a wrong one.
 */
export function packsForStockQty(qty: DecimalInput, conversionFactor: DecimalInput): number | null {
  const factor = toDecimal(conversionFactor)
  if (!factor.gt(0)) return null
  const stock = toDecimal(qty)
  const packs = stock.div(factor).toDecimalPlaces(4)
  return packs.gt(0) && packs.lt(100_000_000) && packs.mul(factor).eq(stock) ? packs.toNumber() : null
}
