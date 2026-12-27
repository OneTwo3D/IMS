/**
 * WHAT A CASE'S OWN UNITS ARE PAID where money already given back stands in their way: their price after the order discount, or the
 * money left for the items if that is less (not the shipping's). Item rows are at the lines' prices before the discount and never above what is left of a
 * line, so the difference is made up in the discount reversed: less of it where goodwill has used up line money, more of it (all that
 * is left of it, then less on the rows) where the items have less money left than the rows come to. Sales and discount stay within the
 * order's own either way. Pure.
 */
import { currencyMinorUnits } from '@/lib/domain/math/decimal'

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

export type MoneyRow = { key: string; group: string; foreign: number; base: number }
export type MoneyPart = { group: string; foreign: number; base: number }

/**
 * `rows` are the own-price item rows as proposed, `parts` the discount they reverse, `price` what each group of them is priced at
 * after the discount, `headroom` the discount of each group not reversed by these rows yet. `delta` is how much more (or, negative,
 * less) the refund has to come to, and `baseDelta` the same in the base currency. Returns the rows' and parts' new figures.
 */
export function moveToTarget(input: {
  rows: readonly MoneyRow[]
  parts: readonly MoneyPart[]
  price: ReadonlyMap<string, number>
  headroom: ReadonlyMap<string, number>
  delta: number
  baseDelta: number
  currency: string
}): { rows: MoneyRow[]; parts: MoneyPart[] } {
  const minorUnits = currencyMinorUnits(input.currency)
  const rows = input.rows.map((row) => ({ ...row }))
  const parts = input.parts.map((part) => ({ ...part }))
  const perBase = input.delta !== 0 ? input.baseDelta / input.delta : 0
  const partOf = (group: string) => {
    let part = parts.find((entry) => entry.group === group)
    if (!part) parts.push((part = { group, foreign: 0, base: 0 }))
    return part
  }
  if (input.delta > 0) {
    // Less discount, first where the rows fall short of their price.
    const short = [...input.price].map(([group, price]) => {
      const now = rows.filter((row) => row.group === group).reduce((sum, row) => sum + row.foreign, 0) - partOf(group).foreign
      return { key: group, cap: Math.max(0, Math.min(round4(price - now), partOf(group).foreign)) }
    })
    let left = input.delta
    for (const caps of [short, parts.map((part) => ({ key: part.group, cap: part.foreign }))]) {
      for (const [group, share] of spreadWithin(left, caps, minorUnits)) {
        const part = partOf(group)
        const cut = Math.min(part.base, round4(share * perBase))
        part.foreign = round4(part.foreign - share)
        part.base = round4(part.base - cut)
        left = round4(left - share)
      }
      if (left <= 0) break
    }
  } else if (input.delta < 0) {
    let left = -input.delta
    for (const [group, share] of spreadWithin(left, [...input.headroom].map(([key, cap]) => ({ key, cap })), minorUnits)) {
      const part = partOf(group)
      part.foreign = round4(part.foreign + share)
      part.base = round4(part.base + share * perBase)
      left = round4(left - share)
    }
    if (left > 0) {
      for (const [key, share] of spreadWithin(left, rows.map((row) => ({ key: row.key, cap: row.foreign })), minorUnits)) {
        const row = rows.find((entry) => entry.key === key)!
        row.base = share >= row.foreign ? 0 : Math.max(0, round4(row.base - share * perBase))
        row.foreign = round4(row.foreign - share)
      }
    }
  }
  return { rows, parts: parts.filter((part) => part.foreign > 0 || part.base > 0) }
}
