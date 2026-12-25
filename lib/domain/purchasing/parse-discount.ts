// Dependency-free on purpose: the purchase-order form (a client component) imports this, so it must pull in no Prisma or server module.

/**
 * THE ONE ROUNDING RULE of a percentage line discount: the percentage of the line total, computed in floating point and rounded to 4 decimal places by
 * `Math.round(x * 10000) / 10000` (a half-tie on the float product rounds up, not by decimal half-up on the exact figure). `lineTotal` is the FLOAT product
 * `qty * unitCost`, exactly as the purchase-order form forms it. The first load and the reconciliation pack call this same function, so they cannot disagree with the form.
 */
export function percentDiscountOfTotal(lineTotal: number, percent: number): number {
  return Math.round((lineTotal * percent / 100) * 10000) / 10000
}

/**
 * The amount a discount input takes off a line (or order) total, in the entry convention of the unit costs: "10%" is that percentage of `lineTotal` (rounded to 4
 * decimal places by `percentDiscountOfTotal`), anything else is an absolute amount, blank or unreadable is 0. This is the purchase-order form's own rule, moved here UNCHANGED so the first-load
 * runner writes a discounted line's amount with the very function the form uses.
 */
export function parseDiscountInput(input: string, lineTotal: number): number {
  const s = input.trim()
  if (!s) return 0
  if (s.endsWith('%')) {
    const pct = parseFloat(s.slice(0, -1))
    return isNaN(pct) ? 0 : percentDiscountOfTotal(lineTotal, pct)
  }
  const abs = parseFloat(s)
  return isNaN(abs) ? 0 : abs
}
