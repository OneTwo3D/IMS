// Dependency-free on purpose: the purchase-order form (a client component) imports this, so it must pull in no Prisma or server module.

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
