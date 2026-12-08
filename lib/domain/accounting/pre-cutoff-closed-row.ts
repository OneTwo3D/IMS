import type { Prisma } from '@/app/generated/prisma/client'
import { ledgerStanding, type LedgerStandingRow } from '@/lib/domain/accounting/ledger-standing'

/**
 * A row the operator exit for pre-cut-off rows closed (lib/domain/accounting/pre-cutoff-row-exit.ts): CANCELLED, the operator-assertion basis,
 * no document id, AND `abandonedBeforeRemoteCall` set. The exit sets that last flag only for a row it proved never left IMS, and the
 * settlement action's NOT_POSTED never sets it, so the pair tells "closed by an operator, never sent by IMS" from "an operator's claim about a
 * row that may have posted" (which stays ASSERTED_NOT_POSTED and unproven). The standing is read through ledgerStanding, not re-derived.
 */
export function isOperatorClosedPreCutoffRow(row: LedgerStandingRow): boolean {
  return ledgerStanding(row) === 'ASSERTED_NOT_POSTED' && row.abandonedBeforeRemoteCall === true
}

/** The same rows as a where-fragment, for a loader that must read them (the invariant loader only reads live, failed, synced and shadowed rows otherwise). */
export const OPERATOR_CLOSED_PRE_CUTOFF_WHERE: Prisma.AccountingSyncLogWhereInput = {
  AND: [
    { status: 'CANCELLED' },
    { settlementBasis: 'OPERATOR_ASSERTION' },
    { externalTransactionId: null },
    { abandonedBeforeRemoteCall: true },
  ],
}

/** The activity-log action the exit writes, in the same transaction as the close: the durable "closed, never sent" record a reader requires. */
export const PRE_CUTOFF_CLOSE_ACTIVITY_ACTION = 'accounting_sync_row_pre_cutoff_closed'
