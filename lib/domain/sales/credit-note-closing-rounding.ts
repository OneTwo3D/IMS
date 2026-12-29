/**
 * The printed credit note's Rounding line when its payload carries an `orderTotal`, planned as the writer plans it. Browser-safe, like
 * credit-note-document.ts which uses it: the only import is the writer's own planner.
 */
import { planXeroRoundingLine, predictXeroDocumentTotal, xeroUnitDpFields, type XeroRoundingPlanInput, type XeroTotalLine } from '@/lib/connectors/xero/write-path'

export type CreditNoteTarget = {
  /** The payload's `orderTotal`: the writer sizes its Rounding line to reach it. Anything but a finite number: none. */
  orderTotal?: unknown
  /** Present on a closing credit note: what `orderTotal` replaced, which the writer falls back to when it cannot plan the line. */
  closingTarget?: { previous?: number | null } | null
  /** False when no Rounding account is mapped: a closing target that needs a line was then not posted. */
  roundingAccountMapped?: boolean
}

const finite = (n: unknown): number | null => (typeof n === 'number' && Number.isFinite(n) ? n : null)

/** The Rounding line of the document as posted: to its own target, else to what that falls back to. Throws what the planner throws for the last. */
export function planCreditNoteRounding(plan: Omit<XeroRoundingPlanInput, 'account' | 'orderTotal'>, target: CreditNoteTarget): Record<string, unknown> | null {
  const orderTotal = finite(target.orderTotal)
  // The account is not printed; any non-blank value lets the planner size the line (the posting already had one, or it would have been refused).
  if (orderTotal === null) return planXeroRoundingLine({ ...plan, account: 'rounding' })
  try {
    return planXeroRoundingLine({ ...plan, orderTotal, account: target.closingTarget && target.roundingAccountMapped === false ? '' : 'rounding' })
  } catch {
    return planXeroRoundingLine({ ...plan, orderTotal: finite(target.closingTarget?.previous), account: 'rounding' })
  }
}

/** The total Xero holds for a document aimed at `orderTotal`: its 4-decimal lines and Rounding line. Null when the writer would not post it so. */
export function predictTargetedTotal(lines: readonly XeroTotalLine[], inclusive: boolean, rateOf: (taxType: string) => number | null, orderTotal: number): number | null {
  try {
    const adjustment = planXeroRoundingLine({ lines, lineAmountsIncludeTax: inclusive, rateOf, account: 'rounding', orderTotal, what: 'This credit note' })
    const sent = lines.map((l) => ({ ...l, unitAmount: xeroUnitDpFields(l.quantity, l.unitAmount).UnitAmount }))
    if (adjustment) sent.push({ quantity: 1, unitAmount: Number(adjustment.UnitAmount), taxType: 'NONE' })
    const total = predictXeroDocumentTotal(sent, inclusive, rateOf)
    return total.ok ? total.total.toNumber() : null
  } catch {
    return null
  }
}
