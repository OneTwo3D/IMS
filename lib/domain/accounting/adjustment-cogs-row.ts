import type { Prisma } from '@/app/generated/prisma/client'
import { recordCogsSubledgerMovement } from '@/lib/domain/accounting/cogs-subledger-movement'
import { toDecimal } from '@/lib/domain/math/decimal'

/**
 * A stock adjustment's reason can name ANY account, the COGS account included. When its journal moves COGS, the COGS sub-ledger
 * must record the same movement, or the nightly GL reconciliation reports the difference.
 *
 * The journal is marked so the queued-journal cross-check reads it beside the row. Journals queued before rows were written carry
 * no mark, so they are not read and cannot be reported as missing a row.
 */
export const ADJUSTMENT_COGS_MARK = '_cogsSubledger'

export const ADJUSTMENT_COGS_SOURCE = 'STOCK_ADJUSTMENT'

type AdjustmentJournal = {
  date: string
  lines: ReadonlyArray<{ accountCode: string; debit?: number; credit?: number }>
}

/** The journal's own net movement of the COGS account (+ = debit), or null when it moves nothing there. */
function cogsNet(journal: AdjustmentJournal, cogsAccount: string | null | undefined) {
  const account = cogsAccount?.trim()
  if (!account) return null
  const net = journal.lines
    .filter((line) => line.accountCode.trim() === account)
    .reduce((sum, line) => sum.plus(toDecimal(line.debit ?? 0)).minus(toDecimal(line.credit ?? 0)), toDecimal(0))
  return net.isZero() ? null : net
}

/** The payload to queue: marked when this journal moves the COGS account. */
export function markAdjustmentCogsPayload(journal: AdjustmentJournal, cogsAccount: string | null | undefined): Record<string, unknown> {
  return cogsNet(journal, cogsAccount) ? { ...journal, [ADJUSTMENT_COGS_MARK]: true } : { ...journal }
}

/** Call only when the journal was actually queued, in the same transaction. Writes nothing when the journal does not move COGS. */
export async function recordAdjustmentCogsRow(
  tx: Prisma.TransactionClient,
  input: { journal: AdjustmentJournal; cogsAccount: string | null | undefined; sourceRef: string; idempotencyKey: string },
): Promise<void> {
  const net = cogsNet(input.journal, input.cogsAccount)
  if (!net) return
  await recordCogsSubledgerMovement(tx, {
    sourceType: ADJUSTMENT_COGS_SOURCE,
    sourceRef: input.sourceRef,
    idempotencyKey: input.idempotencyKey,
    baseDelta: net,
    journalDate: input.journal.date,
  })
}
