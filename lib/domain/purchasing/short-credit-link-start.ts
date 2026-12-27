// Its own file, without imports: the order page runs it in the browser.

/**
 * Where "Link or draft credit note" starts for one closing: the bill, the pieces on it that can be ticked and those ticked already. Units
 * with no note come first. Otherwise units that have the draft IMS made, when there is a note on that bill to use instead of it.
 */
export function shortCreditLinkStart<P extends { id: string; closingId: string; billId: string; hasDraft: boolean }>(
  closingId: string,
  waiting: ReadonlyArray<P>,
  notes: ReadonlyArray<{ billId: string }>,
): { billId: string; pieces: P[]; ticked: string[]; draftsOnly: boolean } | null {
  const own = waiting.filter((piece) => piece.closingId === closingId)
  const first = own.find((piece) => !piece.hasDraft) ?? own.find((piece) => notes.some((note) => note.billId === piece.billId))
  if (!first) return null
  const pieces = waiting.filter((piece) => piece.billId === first.billId)
  const ticked = pieces.filter((piece) => piece.closingId === closingId && piece.hasDraft === first.hasDraft).map((piece) => piece.id)
  return { billId: first.billId, pieces, ticked, draftsOnly: first.hasDraft }
}
