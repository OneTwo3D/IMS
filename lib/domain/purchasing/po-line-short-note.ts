import type { Prisma } from '@/app/generated/prisma/client'

export const PO_SHORT_NOTE_MAX_LENGTH = 500

export type CurrentShortNote = { note: string | null; createdById: string; createdAt: Date }

/** The note shown for each line that has one: the newest. Whether anything is still outstanding is the caller's question. */
export async function loadCurrentShortNotes(
  client: Pick<Prisma.TransactionClient, 'purchaseOrderLineShortNote'>,
  poLineIds: string[],
): Promise<Map<string, CurrentShortNote>> {
  if (poLineIds.length === 0) return new Map()
  const rows = await client.purchaseOrderLineShortNote.findMany({
    where: { poLineId: { in: poLineIds } },
    select: { poLineId: true, note: true, createdById: true, createdAt: true },
    // Oldest first, so that the newest of a line is the one the map keeps.
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
  return new Map(rows.map(({ poLineId, ...row }) => [poLineId, row]))
}
