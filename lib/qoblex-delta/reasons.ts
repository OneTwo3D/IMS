/**
 * The ONE table that maps a Qoblex adjustment reason to an IMS AdjustmentReason (owner ruling, 2026-12-21). Names are the exact IMS reason names on production;
 * matching is case- and space-insensitive on both sides. A reason that is not in the table is report-only and is never guessed at.
 */
export type ReasonRule = { kind: 'map'; imsReason: string } | { kind: 'never'; why: string }

const STOCK_COUNT = 'Stock count correction'
const DAMAGED = 'Damaged / written off'
const MARKETING = 'Marketing sample / giveaway'

/** Keys are written in normalised form (lower case, single spaces) by `reasonKey`. */
export const QOBLEX_REASON_TABLE: ReadonlyArray<readonly [qoblexReason: string, rule: ReasonRule]> = [
  ['Manual Update', { kind: 'map', imsReason: STOCK_COUNT }],
  ['Stocktake', { kind: 'map', imsReason: STOCK_COUNT }],
  ['Stock take', { kind: 'map', imsReason: STOCK_COUNT }],
  ['User error', { kind: 'map', imsReason: STOCK_COUNT }],
  ['Stock Correction', { kind: 'map', imsReason: STOCK_COUNT }],
  ['Damaged units', { kind: 'map', imsReason: DAMAGED }],
  ['Shrinkage Theft', { kind: 'map', imsReason: DAMAGED }],
  ['Promotional goods', { kind: 'map', imsReason: MARKETING }],
  ['Return of goods', { kind: 'never', why: 'return-of-goods adjustments are never copied (IMS books returns itself)' }],
  ['Stock Transfer', { kind: 'never', why: 'stock-transfer adjustments are never copied (transfers are copied as transfers)' }],
]

/** Case- and space-insensitive key: trimmed, lower case, runs of white space (including a non-breaking space) collapsed to one space. */
export function reasonKey(name: string | null | undefined): string {
  return (name ?? '').replace(/[\s ]+/g, ' ').trim().toLowerCase()
}

const RULES = new Map(QOBLEX_REASON_TABLE.map(([name, rule]) => [reasonKey(name), rule]))

/** The rule for a Qoblex reason name, or null when the table does not know it. */
export function reasonRule(name: string | null | undefined): ReasonRule | null {
  return RULES.get(reasonKey(name)) ?? null
}
