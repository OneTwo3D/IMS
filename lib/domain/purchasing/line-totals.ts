import { multiplyMoney, roundQuantity, toDecimal } from '@/lib/domain/math/decimal'

/**
 * The per-line base-currency arithmetic of a purchase order, moved out of app/actions/purchase-orders.ts UNCHANGED so that the first-load runner can validate a stored order with the very
 * functions that wrote it (a 'use server' module cannot export a plain function).
 */

export function safeFxRate(rate: number): number {
  return rate > 0 ? rate : 1
}

export function calcLineTotals(unitCostForeign: number, qty: number, fxRate: number) {
  const rate = safeFxRate(fxRate)
  // Use the shared Decimal (HALF_UP) helpers rather than Math.round on floats.
  // unitCostBase here becomes the cost-layer unitCostBase at receipt — the seed
  // of all downstream COGS — so it must round on the same engine as receipts,
  // FIFO consumption and COGS (cogs-audit scjz.58). Math.round((x/rate)*1eN)/1eN
  // operated on a float-contaminated mantissa and rounds .5 of negatives
  // asymmetrically, so PO line base costs could disagree with the cost layer
  // derived from them at the 6th dp / the penny.
  const totalForeign = roundQuantity(multiplyMoney(unitCostForeign, qty), 4).toNumber()
  const unitCostBase = roundQuantity(toDecimal(unitCostForeign).div(rate), 6).toNumber()
  const totalBase = roundQuantity(toDecimal(totalForeign).div(rate), 4).toNumber()
  return { unitCostBase, totalForeign, totalBase }
}


/**
 * The amount a discount input takes off a line (or order) total, in the entry convention of the unit costs: "10%" is that percentage of `lineTotal` (rounded half-up to 4
 * decimal places), anything else is an absolute amount, blank or unreadable is 0. This is the purchase-order form's own rule, moved here UNCHANGED so the first-load
 * runner writes a discounted line's amount with the very function the form uses.
 */
export function parseDiscountInput(input: string, lineTotal: number): number {
  const s = input.trim()
  if (!s) return 0
  if (s.endsWith('%')) {
    const pct = parseFloat(s.slice(0, -1))
    return isNaN(pct) ? 0 : Math.round((lineTotal * pct / 100) * 10000) / 10000
  }
  const abs = parseFloat(s)
  return isNaN(abs) ? 0 : abs
}
