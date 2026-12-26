/**
 * WHICH UNITS A SUPPLIER CREDIT NOTE COVERS. Only a credit drafted by a supplier return records units
 * (`SupplierCreditNote.returnedUnits`, order line id to quantity, written when the draft is worked out). Money is never turned into
 * units: a manual credit, and a return credit without the record, cover none.
 */

import { isShortClosingCredit } from '@/lib/domain/purchasing/short-closing-credit'

export type CreditNoteUnitsRow = {
  status: string
  isReturnGenerated: boolean
  returnedUnits: unknown
  /** Live closings of missing units this note was drafted for (`isShortClosingCredit`). */
  shortClosingBills: ReadonlyArray<unknown>
}

/** The recorded units of one credit note, or null when it records none. */
export function parseReturnedUnits(value: unknown): Map<string, number> | null {
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) return null
  const units = new Map<string, number>()
  for (const [poLineId, raw] of Object.entries(value as Record<string, unknown>)) {
    const qty = Number(raw)
    if (Number.isFinite(qty) && qty > 0) units.set(poLineId, qty)
  }
  return units
}

export type OrderCreditUnits = {
  /** Units covered by POSTED return credits: they no longer count as billed. */
  posted: Map<string, number>
  /** Units a DRAFT return credit covers: nothing yet, until it is posted. */
  draft: Map<string, number>
  /** A posted credit note on the order records no units, so what it covers cannot be told. */
  postedWithoutUnits: boolean
}

export function orderCreditUnits(notes: ReadonlyArray<CreditNoteUnitsRow>): OrderCreditUnits {
  const out: OrderCreditUnits = { posted: new Map(), draft: new Map(), postedWithoutUnits: false }
  for (const note of notes) {
    const units = note.isReturnGenerated ? parseReturnedUnits(note.returnedUnits) : null
    if (!units) {
      // A credit for units closed as missing frees no returned units, and it does say what it covers.
      if (isShortClosingCredit(note)) continue
      if (note.status === 'POSTED') out.postedWithoutUnits = true
      continue
    }
    const target = note.status === 'POSTED' ? out.posted : out.draft
    for (const [poLineId, qty] of units) target.set(poLineId, (target.get(poLineId) ?? 0) + qty)
  }
  return out
}

/** The credited units of one line, never more than the units returned for credit (a unit awaited again as a replacement is not credited). */
export function creditedUnitsOfLine(
  recorded: number | undefined,
  line: { qtyReturned?: unknown; qtyReopened: unknown },
): number {
  return Math.max(0, Math.min(recorded ?? 0, Math.round((Number(line.qtyReturned ?? 0) - Number(line.qtyReopened ?? 0)) * 10_000) / 10_000))
}
