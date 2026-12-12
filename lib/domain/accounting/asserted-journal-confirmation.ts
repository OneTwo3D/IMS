import type { Prisma } from '@/app/generated/prisma/client'

/**
 * OPERATOR CONFIRMATION OF AN OPERATOR-ASSERTED JOURNAL.
 *
 * An UNEARNED_REV_REVERSAL row an operator settled as posted (ledgerStanding ASSERTED_POSTED) carries a document id somebody typed in
 * and the QUEUED payload's figure; IMS never saw the journal. Two readers reckon with that figure as "unearned revenue already
 * reversed": a refund sizing its own reversal, and the daily batch sizing the deferred-revenue true-up. Both HOLD OUT until an
 * operator confirms the journal in the ledger for the amount queued (`confirmAssertedUnearnedReversal`), which writes ONE row here.
 *
 * A confirmation is still a person's word: it never changes the sync row's ledger standing. What it does is stop the hold.
 */
export type JournalConfirmationReader = Pick<Prisma.TransactionClient, 'accountingJournalConfirmation'>

/** The ids, of those asked about, that an operator has confirmed. Empty input reads nothing. */
export async function loadConfirmedJournalIds(
  client: JournalConfirmationReader,
  syncLogIds: readonly string[],
): Promise<Set<string>> {
  const ids = [...new Set(syncLogIds.filter((id) => typeof id === 'string' && id !== ''))]
  if (ids.length === 0) return new Set()
  const rows = await client.accountingJournalConfirmation.findMany({
    where: { syncLogId: { in: ids } },
    select: { syncLogId: true },
  })
  return new Set(rows.map((row) => row.syncLogId))
}
