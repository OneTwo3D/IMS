import { isShadowedObligation, workSlotStanding, type LedgerStandingRow } from '@/lib/domain/accounting/ledger-standing'

/**
 * THE REFUND ALREADY HAS ITS CREDIT NOTE: the ledger's id is stored on it. The one rule that stops a second one, asked before a credit note is
 * built or queued. It outlives the sync row, which data retention deletes: with the row gone, no key or earlier attempt is left to refuse the
 * enqueue. Nothing clears the id while the refund is live, so a refund that still owes a credit note is never held back by it.
 */
export function refundCreditNoteExists(accountingCreditNoteId: string | null | undefined): boolean {
  return Boolean(accountingCreditNoteId)
}

/**
 * HAS THIS REFUND'S CREDIT NOTE BEEN HANDED TO THE ACCOUNTS? A refund that waits for a journal is left alone (no alarm, a
 * chargeback counts as raised) only with positive evidence: its warning text proves nothing, because a retry that waits
 * overwrites the warning of an earlier failed hand-off. Evidence is a stored credit note id, a CREDIT_NOTE sync row of this
 * refund that may still post or has posted (or is shadowed), the posting marked as handled in the exception inbox (an
 * operator's statement that Xero has it: the mark is refused while a row may still be sent, and IMS never queues it
 * afterwards), or credit note posting being off by setting.
 */
export function refundCreditNoteHandedOff(input: {
  accountingCreditNoteId: string | null | undefined
  /** The CREDIT_NOTE sync rows of this refund. */
  creditNoteRows: readonly LedgerStandingRow[]
  postingEnabled: boolean
  /** The credit note posting carries the handled mark (`suppressedAt` on its exception-inbox row). */
  markedHandled: boolean
}): boolean {
  return !input.postingEnabled
    || input.markedHandled
    || refundCreditNoteExists(input.accountingCreditNoteId)
    || input.creditNoteRows.some((row) => workSlotStanding(row).slot === 'OCCUPIED' || isShadowedObligation(row))
}

/** Whether a credit note posts at all on the active connector. */
export async function isCreditNotePostingEnabled(): Promise<boolean> {
  const { getActiveAccountingConnectorId, isAccountingSyncTypeEnabledFor } = await import('@/lib/accounting')
  const connector = await getActiveAccountingConnectorId()
  return connector ? isAccountingSyncTypeEnabledFor(connector, 'CREDIT_NOTE') : false
}
