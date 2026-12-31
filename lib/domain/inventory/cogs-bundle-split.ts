/**
 * A BUNDLE IS SOLD AS ONE PRODUCT AND DISPATCHED AS ITS COMPONENTS. This splits a bundle line's net sales value, and the refunds against it, over
 * the components dispatched for it, by each one's share of their cost (by quantity where every cost is zero). A component with no cost gets nothing:
 * a zero cost is legitimate. Every share but one is cut to the currency's minor unit, and the unit with the largest cost takes what is left, so the
 * shares add up exactly to the amount split.
 */
import { ExactFigure } from '@/lib/domain/math/exact-figure'
import { toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'

/** One component of one bundle line, in one warehouse. */
export type BundleSplitUnit = { key: string; cost: DecimalInput; qty: DecimalInput }

export function splitByCost(units: BundleSplitUnit[], amount: ExactFigure, places: number): Map<string, ExactFigure> {
  const totalCost = units.reduce((sum, unit) => sum.add(toDecimal(unit.cost)), toDecimal(0))
  const weights = units.map((unit) => ({ key: unit.key, weight: toDecimal(totalCost.gt(0) ? unit.cost : unit.qty) }))
  const total = weights.reduce((sum, unit) => sum.add(unit.weight), toDecimal(0))
  const shares = new Map<string, ExactFigure>()
  if (weights.length === 0) return shares
  // The remainder goes to the largest weight; a tie to the first key.
  const remainderKey = [...weights].sort((a, b) => b.weight.cmp(a.weight) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))[0]!.key
  const others: ExactFigure[] = []
  for (const unit of weights) {
    if (unit.key === remainderKey) continue
    let share = ExactFigure.zero()
    if (total.gt(0) && unit.weight.gt(0)) {
      const exact = amount.mulDiv(ExactFigure.of(unit.weight), ExactFigure.of(total))
      // Toward zero, so the remainder never changes sign.
      share = ExactFigure.of(exact.roundTo(places, exact.sign() < 0 ? 'ceil' : 'floor'))
    }
    others.push(share)
    shares.set(unit.key, share)
  }
  shares.set(remainderKey, amount.sub(ExactFigure.sum(others)))
  return shares
}
