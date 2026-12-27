import type { Prisma } from '@/app/generated/prisma/client'
import { queueAccountingSyncTxWithOutcome, readCogsAccountTx, readStockReceiptAccountsTx } from '@/lib/accounting'
import { accountingPayloadKey } from '@/lib/accounting/payload-key'
import { businessDateYmd } from '@/lib/business-date'
import { recordCogsSubledgerMovement } from '@/lib/domain/accounting/cogs-subledger-movement'
import { isShadowedOutcome, postingIsOwed } from '@/lib/domain/accounting/enqueue-outcome'
import { recordTransitSubledgerMovement } from '@/lib/domain/accounting/transit-subledger-movement'
import { roundQuantity, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { PO_SHORT_WRITE_OFF_IS_TRANSIT } from '@/lib/domain/purchasing/po-short-write-off-setup'
import { lockAccountingMappingSelection } from '@/lib/integration-plugin-selection-lock'

/**
 * THE ONE PLACE A MISSING-UNITS WRITE-OFF JOURNAL IS POSTED: DR the write-off reason's account / CR Stock in Transit, and its mirror
 * image when the closing is undone. Both write the transit sub-ledger row, and a COGS sub-ledger row when the account is the Cost of
 * goods sold account, under the journal's own key, only when the journal was queued. The sub-ledger rows carry the 2 dp amount the
 * journal posts, not the 6 dp value of the pieces.
 */

type Connector = NonNullable<Parameters<typeof queueAccountingSyncTxWithOutcome>[1]['chartConnector']>

export class PoShortJournalRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PoShortJournalRefused'
  }
}

export const PO_SHORT_TRANSIT_NOT_MAPPED = 'The Stock in Transit account is not mapped, so nothing was saved. Map it under Sync, Accounting settings.'

export type PostedWriteOffJournal = { key: string; connector: string; transitAccount: string; amount: Decimal }

function journalPayload(params: { date: string; reference: string; narration: string; debit: string; credit: string; amount: number }) {
  return {
    date: params.date,
    reference: params.reference,
    narration: params.narration,
    lines: [
      { accountCode: params.debit, description: params.narration, debit: params.amount },
      { accountCode: params.credit, description: params.narration, credit: params.amount },
    ],
  }
}

/**
 * Null when nothing was queued and nothing is owed (no connector, the journal type off), 'held' when a producer hold shadowed it. Throws when
 * the posting is owed: the closing must then not be saved.
 */
export async function postPoShortWriteOffJournalTx(
  tx: Prisma.TransactionClient,
  input: {
    closingId: string
    poId: string
    connector: Connector | null
    accountCode: string
    /** The transit value of the pieces IMS posted, 6dp. */
    transitBase: Decimal
    reference: string
    narration: string
  },
): Promise<PostedWriteOffJournal | 'held' | null> {
  const amount = roundQuantity(input.transitBase, 2)
  if (!amount.gt(0) || !input.connector) return null
  await lockAccountingMappingSelection(tx, input.connector)
  const [{ transitAccount }, cogsAccount] = await Promise.all([readStockReceiptAccountsTx(tx, input.connector), readCogsAccountTx(tx, input.connector)])
  // A journal from the account to itself moves nothing, while the sub-ledger would say the value left Stock in Transit.
  if (transitAccount && input.accountCode === transitAccount.trim()) throw new PoShortJournalRefused(PO_SHORT_WRITE_OFF_IS_TRANSIT)
  const payload = journalPayload({
    date: businessDateYmd(new Date()), reference: input.reference, narration: input.narration,
    debit: input.accountCode, credit: transitAccount, amount: amount.toNumber(),
  })
  const idempotencyKey = accountingPayloadKey(`po-short-write-off:${input.closingId}`, payload)
  const outcome = await queueAccountingSyncTxWithOutcome(tx, {
    type: 'INVENTORY_ADJUSTMENT',
    referenceType: 'PurchaseOrderShortWriteOff',
    referenceId: input.closingId,
    payload,
    idempotencyKey,
    connector: input.connector,
    chartConnector: input.connector,
  })
  if (!outcome.queued || isShadowedOutcome(outcome)) {
    if (postingIsOwed(outcome)) throw new PoShortJournalRefused('The write-off journal could not be queued, so nothing was saved.')
    return isShadowedOutcome(outcome) ? 'held' : null
  }
  // Checked after the queue's own answer, so a ledger that takes no journal never needs the mapping. The throw rolls the row back.
  if (!transitAccount) throw new PoShortJournalRefused(PO_SHORT_TRANSIT_NOT_MAPPED)
  await recordTransitSubledgerMovement(tx, {
    sourceType: 'PURCHASE_SHORT_WRITE_OFF', sourceRef: input.poId, idempotencyKey, baseDelta: amount.neg(), journalDate: payload.date,
  })
  if (cogsAccount && input.accountCode === cogsAccount) {
    await recordCogsSubledgerMovement(tx, {
      sourceType: 'PURCHASE_SHORT_WRITE_OFF', sourceRef: input.poId, idempotencyKey, baseDelta: amount, journalDate: payload.date,
    })
  }
  return { key: idempotencyKey, connector: input.connector, transitAccount, amount }
}

/**
 * The mirror image of a queued write-off, whatever state that one is in, built only from what the closing stored. Anything but a queued
 * answer throws: the original is (or may be) in the ledger, so the closing must not be undone without it.
 */
export async function postPoShortWriteOffUndoJournalTx(
  tx: Prisma.TransactionClient,
  input: {
    closingId: string
    poId: string
    journalKey: string
    connector: string
    transitAccount: string
    accountCode: string
    transitBase: DecimalInput
    reference: string
    narration: string
  },
): Promise<void> {
  const amount = roundQuantity(toDecimal(input.transitBase), 2)
  const connector = input.connector as Connector
  await lockAccountingMappingSelection(tx, connector)
  const payload = journalPayload({
    date: businessDateYmd(new Date()), reference: input.reference, narration: input.narration,
    debit: input.transitAccount, credit: input.accountCode, amount: amount.toNumber(),
  })
  const idempotencyKey = accountingPayloadKey(`po-short-write-off-undo:${input.closingId}`, payload)
  const outcome = await queueAccountingSyncTxWithOutcome(tx, {
    type: 'INVENTORY_ADJUSTMENT',
    referenceType: 'PurchaseOrderShortWriteOffUndo',
    referenceId: input.closingId,
    payload,
    idempotencyKey,
    connector,
    chartConnector: connector,
  })
  if (!outcome.queued || isShadowedOutcome(outcome)) {
    throw new PoShortJournalRefused('The journal reversing the write-off could not be queued, so nothing was changed. Check the accounting settings, then try again.')
  }
  await recordTransitSubledgerMovement(tx, {
    sourceType: 'PURCHASE_SHORT_WRITE_OFF', sourceRef: input.poId, idempotencyKey, baseDelta: amount, journalDate: payload.date,
  })
  // Reverses exactly the COGS row the write-off wrote, if it wrote one: the account mapping may have changed since.
  const original = await tx.cogsSubledgerMovement.findUnique({ where: { idempotencyKey: input.journalKey }, select: { baseDelta: true } })
  if (original) {
    await recordCogsSubledgerMovement(tx, {
      sourceType: 'PURCHASE_SHORT_WRITE_OFF', sourceRef: input.poId, idempotencyKey, baseDelta: toDecimal(original.baseDelta).neg(), journalDate: payload.date,
    })
  }
}
