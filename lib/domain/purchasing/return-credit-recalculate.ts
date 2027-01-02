import { type Prisma } from '@/app/generated/prisma/client'
import { toDecimal } from '@/lib/domain/math/decimal'
import { parseReturnedUnits } from '@/lib/domain/purchasing/credited-units'
import { calculateReturnCredit, returnCreditColumns } from '@/lib/domain/purchasing/purchase-return'
import { roundingSlack } from '@/lib/domain/purchasing/return-credit-note'

// ---------------------------------------------------------------------------
// A supplier return's draft credit, worked out again.
//
// A draft is written when the return is booked. The bill can be corrected afterwards, and then the draft no longer says what the
// supplier owes. This asks the drafting calculation again with that one draft left out, for Recalculate on the draft and for the
// question asked before it is posted. Both read under the purchase order's row lock and neither writes here.
// ---------------------------------------------------------------------------

export type ReturnDraftToRework = {
  id: string
  poId: string
  reference: string | null
  returnedUnits: unknown
}

/**
 * The units a return draft is for: the ones it records, else the lines of the return whose reference it carries (of a return to be
 * replaced, only the units changed to a credit). Null when neither is known.
 */
async function unitsOfReturnDraft(tx: Prisma.TransactionClient, note: ReturnDraftToRework): Promise<Map<string, number> | null> {
  const recorded = parseReturnedUnits(note.returnedUnits)
  if (recorded) return recorded
  if (!note.reference) return null
  const purchaseReturn = await tx.purchaseReturn.findFirst({
    where: { poId: note.poId, reference: note.reference },
    select: { outcome: true, lines: { select: { poLineId: true, qtyReturned: true, replacementValues: { select: { qtyCancelled: true } } } } },
  })
  if (!purchaseReturn) return null
  const units = new Map<string, number>()
  for (const line of purchaseReturn.lines) {
    const qty = purchaseReturn.outcome === 'REPLACEMENT'
      ? line.replacementValues.reduce((sum, row) => sum.add(row.qtyCancelled), toDecimal(0))
      : toDecimal(line.qtyReturned)
    if (qty.gt(0)) units.set(line.poLineId, (units.get(line.poLineId) ?? 0) + qty.toNumber())
  }
  return units.size > 0 ? units : null
}

/** What the draft would be if it were drafted now, or null when the units it is for cannot be told. */
export async function reworkReturnDraft(tx: Prisma.TransactionClient, input: {
  po: { id: string; currency: string }
  note: ReturnDraftToRework
}) {
  const units = await unitsOfReturnDraft(tx, input.note)
  if (!units) return null
  const { computation, billingInvoices } = await calculateReturnCredit(tx, { po: input.po, returnUnits: units, excludeCreditNoteId: input.note.id })
  const draft = computation.draft
  return {
    computation,
    /** The columns the draft would carry; null when there would be no draft. */
    columns: draft ? returnCreditColumns(draft, billingInvoices) : null,
    lines: units.size,
  }
}

/**
 * What the order is still over-billed by for this return draft, when the draft credits more than that by more than rounding: else
 * null (also when nothing can be compared). What other credit notes leave no room for still counts as over-billed here: posting
 * has its own limit for that.
 */
export async function returnDraftOverCredit(tx: Prisma.TransactionClient, input: {
  po: { id: string; currency: string }
  note: ReturnDraftToRework
  amountForeign: Prisma.Decimal | number | string
}): Promise<number | null> {
  const rework = await reworkReturnDraft(tx, input)
  if (!rework || rework.computation.severalBills) return null
  const stillOverBilled = toDecimal(rework.computation.draft?.amountForeign ?? 0).add(rework.computation.suppressedForeign)
  const slack = roundingSlack(input.po.currency, rework.lines * 2)
  return toDecimal(input.amountForeign).sub(stillOverBilled).gt(slack) ? stillOverBilled.toNumber() : null
}
