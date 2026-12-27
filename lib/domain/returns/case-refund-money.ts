/**
 * WHAT A CASE'S OWN UNITS ARE PAID where money already given back stands in their way: the least of their price after the order
 * discount, the money left for the items, and what was paid for their line after its share of the discount less what has gone back on
 * that line. Item rows stay at the lines' prices before the discount, so a row is that money plus the discount it reverses: the share of
 * its units, or all that is left of the line's share where the row takes the rest of the line. Pure.
 */
import { currencyMinorUnits, toDecimal } from '@/lib/domain/math/decimal'
import { parseDiscountTaxSplit } from '@/lib/domain/sales/discount-tax-split'
import { orderDiscountReversal } from '@/lib/domain/sales/refund-line-net'
import { storedAmountsIncludeVat } from '@/lib/domain/sales/sales-order-vat-basis'

const round4 = (value: number) => Math.round((value + Number.EPSILON * Math.sign(value)) * 1e4) / 1e4

/** `want` divided over the keys in proportion to their caps, in whole minor units by largest remainder, none above its cap. */
export function spreadWithin(want: number, caps: ReadonlyArray<{ key: string; cap: number }>, minorUnits: number): Map<string, number> {
  const open = caps.filter((entry) => entry.cap > 0).sort((a, b) => a.key.localeCompare(b.key))
  const total = round4(open.reduce((sum, entry) => sum + entry.cap, 0))
  const give = Math.min(want, total)
  const unit = 1 / 10 ** minorUnits
  const shares = open.map((entry) => {
    const exact = total > 0 ? (give * entry.cap) / total : 0
    const share = Math.floor(exact / unit + 1e-9) / 10 ** minorUnits
    return { ...entry, share, remainder: exact - share }
  })
  let rest = round4(give - shares.reduce((sum, entry) => sum + entry.share, 0))
  for (const entry of [...shares].sort((a, b) => b.remainder - a.remainder || a.key.localeCompare(b.key))) {
    const more = round4(Math.min(unit, rest, entry.cap - entry.share))
    if (more <= 0) continue
    entry.share = round4(entry.share + more)
    rest = round4(rest - more)
  }
  return new Map(shares.map((entry) => [entry.key, entry.share]))
}

const EPS = 0.005

/**
 * Each line's share of the order discount: of its tax group's share where the discount is split per rate. Used for what a case refund
 * pays (case-refund.ts) and for what the screens show before it is requested (amounts.ts).
 */
export function lineDiscountShares(
  order: {
    discountAmount: unknown; discountTaxSplit: unknown; taxRatePercent: unknown; pricesIncludeVat: boolean | null
    lines: ReadonlyArray<{ id: string; totalForeign: unknown; taxRateId: string | null }>
  },
  minorUnits: number,
  fxRateToBase = 1,
) {
  const number = (value: unknown) => toDecimal((value ?? 0) as never).toNumber()
  const split = parseDiscountTaxSplit(order.discountTaxSplit)
  const byId = new Map(order.lines.map((line) => [line.id, line]))
  const groupOfLine = (lineId: string | null) => (split ? byId.get(lineId ?? '')?.taxRateId ?? '' : '')
  const listTotal = round4(order.lines.reduce((total, line) => total + number(line.totalForeign), 0))
  const groups = split
    ? split.map((entry) => ({ key: entry.taxRateId ?? '', net: entry.netForeign }))
    : [{ key: '', net: orderDiscountReversal({
        discountAmount: number(order.discountAmount), amountsIncludeVat: storedAmountsIncludeVat({ pricesIncludeVat: order.pricesIncludeVat }), vatRate: number(order.taxRatePercent),
        orderSaleNet: listTotal, priorSaleNet: 0, priorDiscountForeign: 0, priorDiscountBase: 0, refundedSaleNet: listTotal, fxRateToBase, minorUnits,
      }).foreign }]
  const shares = new Map(groups.flatMap((group) => [...spreadWithin(group.net,
    order.lines.filter((line) => groupOfLine(line.id) === group.key).map((line) => ({ key: line.id, cap: number(line.totalForeign) })), minorUnits)]))
  return { split, groupOfLine, shares }
}

export type RefundedRow = {
  lineId: string | null
  kind: string | null
  /** Units of the line the row takes or pays for. */
  units: number
  foreign: number
  /** The tax group of a discount row (where the discount is split per rate). */
  discountGroup: string | null
  /** Whether the order discount's share was reversed with this row: not on goodwill or an agreed amount of a case. */
  discountable: boolean
}
export type LineTaken = { list: number; discount: number }

/**
 * What the refunds so far, oldest first, have taken of each line: at the line's prices (`list`) and of its share of the order discount
 * (`discount`). A refund names the discount only per tax group, so it is given to its rows as case refunds write it: all that is left of
 * the line's share to a row that takes the rest of the line, the units' share to another, and any difference in proportion.
 */
export function takenOfLines(input: {
  lines: ReadonlyMap<string, { total: number; qty: number; share: number; group: string }>
  refunds: ReadonlyArray<ReadonlyArray<RefundedRow>>
}): Map<string, LineTaken> {
  const taken = new Map<string, LineTaken>([...input.lines.keys()].map((id) => [id, { list: 0, discount: 0 }]))
  for (const rows of input.refunds) {
    const reversed = new Map<string, number>()
    for (const row of rows) if (row.kind === 'discount') reversed.set(row.discountGroup ?? '', (reversed.get(row.discountGroup ?? '') ?? 0) - row.foreign)
    const due = new Map<string, Array<{ lineId: string; discount: number }>>()
    const sold = rows.filter((row) => row.lineId && input.lines.has(row.lineId) && row.kind !== 'shipping' && row.kind !== 'discount')
    // All of this refund's rows first: whether one takes the rest of its line also depends on what stands beside it.
    for (const row of sold) taken.get(row.lineId!)!.list = round4(taken.get(row.lineId!)!.list + row.foreign)
    for (const row of sold) {
      const line = input.lines.get(row.lineId!)!
      const entry = taken.get(row.lineId!)!
      if (!row.discountable) continue
      const left = Math.max(0, line.share - entry.discount)
      const own = row.units > 0 ? (line.share * row.units) / line.qty : line.total > 0 ? (line.share * row.foreign) / line.total : 0
      const group = due.get(line.group) ?? []
      group.push({ lineId: row.lineId!, discount: entry.list >= line.total - EPS ? left : Math.min(left, own) })
      due.set(line.group, group)
    }
    for (const [group, entries] of due) {
      const sum = entries.reduce((total, entry) => total + entry.discount, 0)
      const given = reversed.get(group) ?? 0
      for (const entry of entries) {
        const of = taken.get(entry.lineId)!
        of.discount = round4(of.discount + (sum > 0 ? (entry.discount * given) / sum : given / entries.length))
      }
    }
  }
  return taken
}
