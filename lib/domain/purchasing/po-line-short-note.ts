import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'

export const PO_SHORT_NOTE_MAX_LENGTH = 500

export type CurrentShortNote = { note: string | null; qty: Prisma.Decimal; coversLandedQty: Prisma.Decimal | null; createdById: string; createdAt: Date }

/**
 * A note is about the units that were short when it was written. Once that many more have landed on the line it is over, also when
 * the line is raised afterwards. A later receipt of only some of them leaves it, with its own quantity beside it. Landed counts every
 * route (po-line-landed-quantity.ts), so units a warehouse connector brought in count too. Whether the line has anything outstanding
 * at all is the caller's question.
 */
export function isShortNoteOver(note: Pick<CurrentShortNote, 'coversLandedQty'>, landedNow: DecimalInput): boolean {
  return note.coversLandedQty !== null && toDecimal(landedNow).gte(toDecimal(note.coversLandedQty))
}

/** The note shown for each line that has one: the newest. Whether anything is still outstanding is the caller's question. */
export async function loadCurrentShortNotes(
  client: Pick<Prisma.TransactionClient, 'purchaseOrderLineShortNote'>,
  poLineIds: string[],
): Promise<Map<string, CurrentShortNote>> {
  if (poLineIds.length === 0) return new Map()
  const rows = await client.purchaseOrderLineShortNote.findMany({
    where: { poLineId: { in: poLineIds } },
    select: { poLineId: true, note: true, qty: true, coversLandedQty: true, createdById: true, createdAt: true },
    // Oldest first, so that the newest of a line is the one the map keeps.
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
  return new Map(rows.map(({ poLineId, ...row }) => [poLineId, row]))
}
