import type { Prisma } from '@/app/generated/prisma/client'
import { accountingPayloadKey } from '@/lib/accounting/payload-key'
import { lockAccountingMappingSelection } from '@/lib/integration-plugin-selection-lock'
import { queueAccountingSyncTxWithOutcome, readCogsAccountTx, readStockReceiptAccountsTx } from '@/lib/accounting'
import { postingIsOwed, isShadowedOutcome, type EnqueueOutcomeLike } from '@/lib/domain/accounting/enqueue-outcome'
import { recordCogsSubledgerMovement } from '@/lib/domain/accounting/cogs-subledger-movement'
import { recordTransitSubledgerMovement } from '@/lib/domain/accounting/transit-subledger-movement'
import type { Decimal } from '@/lib/domain/math/decimal'
import { ReturnExpectationError } from '@/lib/domain/sales/return-expectation'
import type { ReceiptAccounting } from '@/lib/domain/sales/return-expectation-receipt'

/**
 * THE ONE PLACE A RETURN WRITE-OFF JOURNAL IS POSTED: DR Cost of goods sold / CR Stock in Transit.
 *
 * Used by the operator's write-off and by the closing catch-up of an arrival (an arrival that closes the document also owes the COGS
 * leg of any written-off units whose own journal was held back), so both post identically.
 *
 * EVERY COGS-account posting needs its COGS sub-ledger row (lib/domain/accounting/cogs-gl-reconciliation.ts): without it the GL COGS
 * movement is unexplained, the nightly cogs_gl_subledger_mismatch check goes critical, and a sub-penny difference is swept back out of
 * COGS by the daily batch. So the row is written here, in the same transaction as the journal and under the journal's own idempotency
 * key and date, exactly when the transit row is (a queued, not shadowed, journal).
 */
export const RETURN_WRITE_OFF_COGS_SOURCE = 'RETURN_WRITE_OFF' as const

export type WriteOffJournalResult =
  | { kind: 'journalled'; idempotencyKey: string }
  /** Nothing was queued and nothing is owed: the producer hold took it as a shadow. */
  | { kind: 'shadowed'; outcome: EnqueueOutcomeLike }
  /** Nothing was queued because the journal type is not switched on (xero_sync_inventory_adjustment). */
  | { kind: 'not_configured'; outcome: EnqueueOutcomeLike }

export async function postReturnWriteOffJournalTx(
  tx: Prisma.TransactionClient,
  params: {
    expectation: { id: string; reference: string; refundId: string }
    /** Names this posting (the write-off's id, or a catch-up token); part of the idempotency key. */
    keyId: string
    /** The journal amount, 2dp, positive. */
    cents: Decimal
    /** The transit sub-ledger magnitude (6dp): the cents, or more for the document's closing residue. */
    subledgerBase: Decimal
    /** The journal's business date, YYYY-MM-DD. */
    journalDate: string
    connector: NonNullable<ReceiptAccounting['connector']>
    /** The reference the operator sees on the journal when the posting belongs to an arrival's catch-up. */
    catchUp?: boolean
  },
): Promise<WriteOffJournalResult> {
  const connector = params.connector
  await lockAccountingMappingSelection(tx, connector)
  const [{ transitAccount }, cogsAccount] = await Promise.all([readStockReceiptAccountsTx(tx, connector), readCogsAccountTx(tx, connector)])
  // Fail closed: the throw rolls the write-off back. Posting to a guessed account would put value in the wrong place.
  if (!transitAccount || !cogsAccount) throw new ReturnExpectationError('writeoff_accounts_not_configured')
  const amount = params.cents.toNumber()
  const payload = {
    date: params.journalDate,
    reference: `Return written off: ${params.expectation.reference}`,
    narration: `Returned goods never received, written off to cost of sales (${params.expectation.reference})`,
    lines: [
      { accountCode: cogsAccount, description: `Return written off: ${params.expectation.reference}`, debit: amount },
      { accountCode: transitAccount, description: `Return written off: ${params.expectation.reference}`, credit: amount },
    ],
  }
  const idempotencyKey = accountingPayloadKey(`return-expectation-writeoff:${params.expectation.id}:${params.keyId}`, payload)
  const outcome = await queueAccountingSyncTxWithOutcome(tx, {
    type: 'INVENTORY_ADJUSTMENT',
    referenceType: 'ReturnExpectationWriteOff',
    referenceId: params.keyId,
    payload,
    idempotencyKey,
    connector,
    chartConnector: connector,
  })
  if (outcome.queued && !isShadowedOutcome(outcome)) {
    await tx.returnExpectation.update({ where: { id: params.expectation.id }, data: { transitWrittenOffAmount: { increment: params.cents.toFixed(2) } } })
    await recordTransitSubledgerMovement(tx, {
      sourceType: 'CUSTOMER_RETURN_IN_TRANSIT',
      sourceRef: params.expectation.refundId,
      idempotencyKey,
      baseDelta: params.subledgerBase.neg(),
      journalDate: params.journalDate,
    })
    // The COGS account moved by exactly the journal's amount: the sub-ledger records it (positive: COGS debited).
    await recordCogsSubledgerMovement(tx, {
      sourceType: RETURN_WRITE_OFF_COGS_SOURCE,
      sourceRef: params.expectation.refundId,
      idempotencyKey,
      baseDelta: params.cents,
      journalDate: params.journalDate,
    })
    return { kind: 'journalled', idempotencyKey }
  }
  // A refusal is a debt: the units must not be written off without their journal, so the whole transaction rolls back.
  if (postingIsOwed(outcome)) throw new ReturnExpectationError('writeoff_journal_refused')
  // The posting key the refusal record is filed under (INVENTORY_ADJUSTMENT is keyed per document, scope ''): the outcome may carry none.
  const withKey: EnqueueOutcomeLike = { ...outcome, posting: outcome.posting ?? { type: 'INVENTORY_ADJUSTMENT', referenceType: 'ReturnExpectationWriteOff', referenceId: params.keyId, scope: '' } }
  return outcome.reason === 'not-configured' ? { kind: 'not_configured', outcome: withKey } : { kind: 'shadowed', outcome: withKey }
}
