/**
 * THE ONE PLACE GOODS BOOKED IN ON A RETURN CASE ARE POSTED: DR Inventory / CR Cost of goods sold (a warranty
 * replacement's cost back to its own account), dated the booking day, one journal per booking, keyed on the booking.
 * Taking a booking back posts the same lines the other way round.
 *
 * A journal that cannot be queued never stops the stock: it is recorded as owed, in the same transaction.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { queueAccountingSyncTxWithOutcome, readCogsAccountTx, readStockReceiptAccountsTx, type AccountingSettings } from '@/lib/accounting'
import { businessDateYmd } from '@/lib/business-date'
import { withSavepoint } from '@/lib/db/savepoint'
import { updateMirroredAccountingEventStatus } from '@/lib/domain/accounting/accounting-event-mirror'
import { DOCUMENT_DELETED_VOID_BASIS } from '@/lib/domain/accounting/accounting-event-void-basis'
import { recordCogsSubledgerMovement } from '@/lib/domain/accounting/cogs-subledger-movement'
import { isShadowedOutcome, postingIsOwed, reportPostingNotQueued, type EnqueueOutcomeLike } from '@/lib/domain/accounting/enqueue-outcome'
import { isShadowedObligation } from '@/lib/domain/accounting/ledger-standing'
import { clearAccountingPostingRefusal, restateOutstandingRefusalRemedy, type PostingRefusalClient } from '@/lib/domain/accounting/posting-refusal-inbox'
import { CASE_TAKEN_BACK_REMEDY, caseCostSideName, caseUncostedRefusalKey, recordCaseCreditNotMirrored } from '@/lib/domain/accounting/unjournaled-return-cogs'
import { resolveWarrantyCostAccount } from '@/lib/domain/accounting/warranty-coupons'
import { ReturnCaseError } from '@/lib/domain/returns/errors'
import { classifyRefundSyncRow, retireNeverSentSyncRow } from '@/lib/domain/sales/refund-delete-service'
import { roundQuantity, toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { lockAccountingMappingSelection } from '@/lib/integration-plugin-selection-lock'

export const RETURN_CASE_GOODS_IN_REFERENCE = 'ReturnCaseReceipt'
export const RETURN_CASE_UNDO_REFERENCE = 'ReturnCaseReceiptReversal'
export const RETURN_CASE_COGS_SOURCE = 'RETURN_CASE' as const

export const goodsInPostingKey = (receiptId: string): string => `return-case-receipt:${receiptId}:cogs-reversal`
export const goodsInUndoPostingKey = (receiptId: string): string => `return-case-receipt:${receiptId}:undo`

type Line = { accountCode: string; description: string; debit?: number; credit?: number; _warranty?: true }

/** What a booking did about its journal; kept on the receipt so that taking it back answers it exactly. */
export type GoodsInPosting = {
  /** `not_costed`: no batch will ever put these units in COGS, so nothing is reversed. `none`: no value. */
  state: 'queued' | 'shadowed' | 'owed' | 'not_connected' | 'not_costed' | 'none'
  /** 2dp journal total, and the warranty part of it. */
  amount: string
  warrantyAmount: string
  connector: AccountingSettings['connector'] | null
  /** The cost value at 6dp that left COGS (without the warranty part): the sub-ledger figure. */
  cogsBase: string
  lines?: Line[]
}

const fail = (code: 'journal_uncertain', message: string): never => { throw new ReturnCaseError(code, message) }

/** The reminder to post by hand has its own key: the empty scope is the mirror journal's, and claiming it would cancel that journal. */
const byHandUndoRefusalKey = (receiptId: string) => ({ type: 'COGS_REVERSAL', referenceType: RETURN_CASE_UNDO_REFERENCE, referenceId: receiptId, scope: 'by-hand' })

type Booking = { receiptId: string; caseId: string; caseNumber: string; sku: string; now: Date }

const nothing = (state: GoodsInPosting['state']): GoodsInPosting => ({ state, amount: '0', warrantyAmount: '0', connector: null, cogsBase: '0' })

/** A refusal decided here, without an enqueue (an unmapped account, units no batch costs), under the key an enqueue would use. */
function heldRefusal(booking: Booking, undo: boolean, connector: AccountingSettings['connector'], scope = ''): EnqueueOutcomeLike {
  const referenceType = undo ? 'ReturnCaseReceiptReversal' : 'ReturnCaseReceipt'
  return { queued: false, reason: 'refused', connector, posting: { type: 'COGS_REVERSAL', referenceType, referenceId: booking.receiptId, scope } }
}

const inTransaction = (tx: Prisma.TransactionClient) => ({ client: tx as unknown as PostingRefusalClient, withSavepoint: <T,>(fn: () => Promise<T>) => withSavepoint(tx, fn) })
const named = (booking: Booking, amount: string, warranty: boolean) => `${warranty ? 'warranty cost' : 'COGS'} reversal of ${amount} for ${booking.sku} booked in on return case ${booking.caseNumber}`
const BOOKED = 'the returned stock and its cost layers are written in IMS'
const TAKEN_BACK = 'the booking has been taken back out of stock in IMS'

/**
 * Posts one booking. `cost` and `warrantyCost` are exact values (not rounded) of the units whose cost is, or will be,
 * in COGS; `notCostedValue` is the value of units no batch will ever cost, which is reported and never posted.
 */
export async function postGoodsInTx(
  tx: Prisma.TransactionClient,
  booking: Booking,
  params: { cost: Decimal; notCostedValue: Decimal; warranty: boolean; settings: AccountingSettings },
): Promise<GoodsInPosting> {
  const amount = roundQuantity(params.cost, 2)
  const connector = params.settings.connector
  if (params.notCostedValue.gt(0) && connector && params.settings.syncEnabled) {
    const notCosted = heldRefusal(booking, false, connector, caseUncostedRefusalKey(booking.receiptId).scope)
    const notCostedText = roundQuantity(params.notCostedValue, 2).toFixed(2)
    await reportPostingNotQueued({
      entityType: 'STOCK_ADJUSTMENT',
      entityId: booking.receiptId,
      action: 'return_case_goods_in_journal_not_queued',
      kind: 'return_case_goods_in_journal',
      posting: `the ${named(booking, notCostedText, params.warranty)}`,
      committed: BOOKED,
      remedy: `The order was neither invoiced nor had its revenue deferred, so no daily batch has put these units in ${caseCostSideName(params.warranty)} and IMS has posted nothing for them yet. Once the order is invoiced, the nightly batch credits this itself. Post DR Inventory / CR ${caseCostSideName(params.warranty)} by hand only after claiming this entry, which stops the batch from posting it too: if the batch journals the shipment while the entry is claimed, it stays yours to post.`,
      outcome: notCosted,
      metadata: { caseId: booking.caseId, receiptId: booking.receiptId, amount: notCostedText, chartConnector: connector },
      inTransaction: inTransaction(tx),
    })
  }
  if (!amount.gt(0)) return nothing(params.notCostedValue.gt(0) ? 'not_costed' : 'none')
  const warrantyAmount = params.warranty ? amount : toDecimal(0)
  const cogsBase = params.warranty ? toDecimal(0) : roundQuantity(params.cost, 6)
  const figures = { amount: amount.toFixed(2), warrantyAmount: warrantyAmount.toFixed(2), cogsBase: cogsBase.toFixed(6) }
  if (!connector) return { ...figures, state: 'not_connected', connector: null }

  await lockAccountingMappingSelection(tx, connector)
  const [{ inventoryAccount }, cogsAccount] = await Promise.all([readStockReceiptAccountsTx(tx, connector), readCogsAccountTx(tx, connector)])
  const creditAccount = params.warranty ? resolveWarrantyCostAccount(params.settings.warrantyCostAccount) : cogsAccount
  const reference = `Return ${booking.caseNumber}: ${booking.sku}`
  const lines: Line[] = [
    { accountCode: inventoryAccount, description: reference, debit: amount.toNumber() },
    { accountCode: creditAccount, description: reference, credit: amount.toNumber(), ...(params.warranty ? { _warranty: true as const } : {}) },
  ]
  if (!inventoryAccount || !creditAccount) {
    if (!params.settings.syncEnabled) return { ...figures, state: 'not_connected', connector }
    const unmapped = heldRefusal(booking, false, connector)
    await reportPostingNotQueued({
      entityType: 'STOCK_ADJUSTMENT',
      entityId: booking.receiptId,
      action: 'return_case_goods_in_journal_not_queued',
      kind: 'return_case_goods_in_journal',
      posting: `the ${named(booking, figures.amount, params.warranty)}`,
      committed: BOOKED,
      remedy: `The Inventory account or ${caseCostSideName(params.warranty)} is not mapped. Map it, then post DR Inventory / CR ${caseCostSideName(params.warranty)} by hand for this booking.`,
      outcome: unmapped,
      metadata: { caseId: booking.caseId, receiptId: booking.receiptId, amount: figures.amount, chartConnector: connector },
      inTransaction: inTransaction(tx),
    })
    return { ...figures, state: 'owed', connector, lines }
  }
  const date = businessDateYmd(booking.now)
  const key = goodsInPostingKey(booking.receiptId)
  const outcome = await queueAccountingSyncTxWithOutcome(tx, {
    type: 'COGS_REVERSAL',
    referenceType: 'ReturnCaseReceipt',
    referenceId: booking.receiptId,
    idempotencyKey: key,
    connector,
    chartConnector: connector,
    recordRefusalAsOutstanding: true,
    payload: {
      date,
      reference,
      narration: `Returned goods booked in on return case ${booking.caseNumber}`,
      _cogsReversalBase: roundQuantity(params.cost, 6).toNumber(),
      ...(params.warranty ? { _cogsReversalWarrantyBase: roundQuantity(params.cost, 6).toNumber() } : {}),
      lines,
    },
  })
  if (outcome.queued) {
    if (cogsBase.gt(0)) {
      await recordCogsSubledgerMovement(tx, { sourceType: RETURN_CASE_COGS_SOURCE, sourceRef: booking.receiptId, idempotencyKey: key, baseDelta: cogsBase.neg(), journalDate: date })
    }
    return { ...figures, state: 'queued', connector, lines }
  }
  if (isShadowedOutcome(outcome)) return { ...figures, state: 'shadowed', connector, lines }
  if (!postingIsOwed(outcome)) return { ...figures, state: 'not_connected', connector }
  await reportPostingNotQueued({
      entityType: 'STOCK_ADJUSTMENT',
      entityId: booking.receiptId,
      action: 'return_case_goods_in_journal_not_queued',
      kind: 'return_case_goods_in_journal',
      posting: `the ${named(booking, figures.amount, params.warranty)}`,
      committed: BOOKED,
      remedy: `Post DR Inventory / CR ${caseCostSideName(params.warranty)} by hand for this booking.`,
      outcome: outcome,
      metadata: { caseId: booking.caseId, receiptId: booking.receiptId, amount: figures.amount, chartConnector: connector },
      inTransaction: inTransaction(tx),
    })
  return { ...figures, state: 'owed', connector, lines }
}

const SYNC_STANDING = {
  id: true, type: true, status: true, connector: true, externalTransactionId: true, abandonedBeforeRemoteCall: true, settlementBasis: true,
  attemptRevision: true, remoteAttemptedAt: true, attemptStampingCustodyAt: true, payload: true,
} as const

const cannotTakeBack = (why: string) => fail('journal_uncertain', `This booking cannot be taken back: ${why} ${why.endsWith(' or') ? 'correct' : 'Correct'} the stock with a stock adjustment instead, and leave this booking as it is.`)

/**
 * What the daily batch credited for this booking, split by the fate of the batch journal that carries it. `inLedger`: the
 * journal was posted or is still to be sent, so the credit is mirrored. A journal that was only recorded as a shadow, or
 * proven never to have left, carried nothing to the accounts: nothing is mirrored and only the sub-ledger entry is offset.
 */
async function answerBatchCredit(
  tx: Prisma.TransactionClient,
  booking: Booking,
  credits: Record<string, string>,
  warranty: boolean,
): Promise<Decimal> {
  let inLedger = toDecimal(0)
  const notMirrored: string[] = []
  for (const [shipmentId, amount] of Object.entries(credits)) {
    const shipment = await tx.shipment.findUnique({ where: { id: shipmentId }, select: { shipmentJournalBatchRef: true } })
    const rows = shipment?.shipmentJournalBatchRef
      ? await tx.accountingSyncLog.findMany({ where: { type: 'DAILY_BATCH_GROUP_B', referenceType: 'DailyBatch', referenceId: shipment.shipmentJournalBatchRef }, select: SYNC_STANDING })
      : []
    if (rows.length === 0) cannotTakeBack('the nightly batch journal that credited it is no longer on record, so IMS cannot tell whether it reached the accounts.')
    const judged = rows.map((row) => ({ row, kind: classifyRefundSyncRow(row, 'journal').kind }))
    // A batch journal not sent yet is left to be sent: it is one journal for many shipments and cannot be withdrawn.
    if (judged.some(({ kind }) => kind === 'posted' || kind === 'retire')) {
      inLedger = inLedger.add(amount)
      continue
    }
    if (judged.some(({ row, kind }) => kind === 'refuse' && row.status === 'PROCESSING')) {
      cannotTakeBack('the nightly batch journal that credited it is being sent to the accounts now. Try again in a few minutes, or')
    }
    if (judged.some(({ row, kind }) => kind === 'refuse' && !isShadowedObligation(row))) {
      cannotTakeBack('IMS cannot tell whether the nightly batch journal that credited it reached the accounts. Check it there, settle the entry on the sync page, and try again, or')
    }
    notMirrored.push(shipmentId)
    // The sub-ledger recorded the credit with the batch; with no journal behind it, that entry is offset on the same day.
    if (!warranty) {
      await recordCogsSubledgerMovement(tx, {
        sourceType: RETURN_CASE_COGS_SOURCE, sourceRef: booking.receiptId, idempotencyKey: `${goodsInUndoPostingKey(booking.receiptId)}:unsent-batch:${shipmentId}`,
        baseDelta: toDecimal(amount), journalDate: (rows[0]!.payload as { date?: string } | null)?.date ?? businessDateYmd(booking.now),
      })
    }
  }
  await recordCaseCreditNotMirrored(tx, booking.receiptId, notMirrored)
  return inLedger
}

/** The rows the booking's journal was queued as: mirrored when posted, withdrawn when never sent, refused when nobody can tell. */
async function answerQueuedOriginal(tx: Prisma.TransactionClient, booking: Booking, original: GoodsInPosting): Promise<'mirror' | 'withdrawn'> {
  const unsure = cannotTakeBack
  const rows = await tx.accountingSyncLog.findMany({
    where: { type: 'COGS_REVERSAL', referenceType: RETURN_CASE_GOODS_IN_REFERENCE, referenceId: booking.receiptId },
    select: SYNC_STANDING,
  })
  if (rows.length === 0) unsure('its journal is no longer on record, so IMS cannot tell whether it reached the accounts.')
  const judged = rows.map((row) => ({ row, kind: classifyRefundSyncRow(row, 'journal').kind }))
  if (judged.some(({ kind }) => kind === 'posted')) return 'mirror'
  if (judged.some(({ row, kind }) => kind === 'refuse' && row.status === 'PROCESSING')) unsure('its journal is being sent to the accounts now. Try again in a few minutes, or')
  if (judged.some(({ kind }) => kind === 'refuse')) unsure('IMS cannot tell whether its journal reached the accounts. Check it there, settle the entry on the sync page, and try again, or')
  for (const { row, kind } of judged) {
    if (kind !== 'retire') continue
    const note = `Cancelled: the booking of returned goods on case ${booking.caseNumber} was taken back before this journal was sent.`
    // Lost to a worker that claimed it since the read: roll everything back.
    if (!await retireNeverSentSyncRow(tx, row, note)) unsure('its journal is being sent to the accounts now. Try again in a few minutes, or')
    await updateMirroredAccountingEventStatus(tx, {
      connector: row.connector, syncLogId: row.id, type: row.type, referenceType: RETURN_CASE_GOODS_IN_REFERENCE, referenceId: booking.receiptId,
      payload: row.payload, status: 'VOID', voidBasis: DOCUMENT_DELETED_VOID_BASIS, message: note,
    })
  }
  // The sub-ledger recorded the journal when it was queued; with no journal, that entry is offset on the same day.
  if (toDecimal(original.cogsBase).gt(0)) {
    const date = (rows[0]!.payload as { date?: string } | null)?.date ?? businessDateYmd(booking.now)
    await recordCogsSubledgerMovement(tx, {
      sourceType: RETURN_CASE_COGS_SOURCE, sourceRef: booking.receiptId, idempotencyKey: `${goodsInPostingKey(booking.receiptId)}:withdrawn`, baseDelta: toDecimal(original.cogsBase), journalDate: date,
    })
  }
  return 'withdrawn'
}

/**
 * Answers the journal of a booking that is being taken back. What reached (or will reach) the accounts is mirrored: the
 * booking's own journal and whatever the daily batch credited for units it had not costed at booking. What was never
 * sent is withdrawn, and what was still owed by hand stops being owed.
 */
export async function postGoodsInUndoTx(
  tx: Prisma.TransactionClient,
  booking: Booking,
  original: GoodsInPosting,
  after: { batchCredit: Record<string, string>; uncostedValue: Decimal; warranty: boolean; settings: AccountingSettings },
): Promise<GoodsInPosting> {
  let mine: Line[] = []
  let cogsBase = toDecimal(0)
  if (original.state === 'queued' && original.lines && await answerQueuedOriginal(tx, booking, original) === 'mirror') {
    mine = original.lines
    cogsBase = toDecimal(original.cogsBase)
  }
  const connector = original.connector ?? after.settings.connector

  // Anything of this booking a person was asked to post by hand: the journal itself, and the part no batch had costed.
  let byHandValue = toDecimal(0)
  let byHandAlready = false
  for (const [owedKey, value] of [
    [{ type: 'COGS_REVERSAL', referenceType: RETURN_CASE_GOODS_IN_REFERENCE, referenceId: booking.receiptId, scope: '' }, toDecimal(original.amount)],
    [caseUncostedRefusalKey(booking.receiptId), after.uncostedValue],
  ] as const) {
    const owed = await tx.accountingPostingRefusal.findUnique({
      where: { type_referenceType_referenceId_scope: owedKey },
      select: { resolvedAt: true, resolution: true },
    })
    if (!owed || (owed.resolvedAt && owed.resolution === 'queued')) continue
    // Unless a person has marked it done or has taken it to post by hand, the debt simply ends. One they hold stays
    // listed, and now says that nothing is owed for it.
    if (owed.resolvedAt || (await clearAccountingPostingRefusal(tx as unknown as PostingRefusalClient, owedKey)).outcome !== 'cleared') {
      if (!owed.resolvedAt) await restateOutstandingRefusalRemedy(tx as unknown as PostingRefusalClient, owedKey, CASE_TAKEN_BACK_REMEDY)
      byHandAlready = true
      byHandValue = byHandValue.add(value)
    }
  }
  if (byHandAlready && connector) {
    const byHand = heldRefusal(booking, true, connector, byHandUndoRefusalKey(booking.receiptId).scope)
    const amount = roundQuantity(byHandValue, 2).toFixed(2)
    await reportPostingNotQueued({
      entityType: 'STOCK_ADJUSTMENT',
      entityId: booking.receiptId,
      action: 'return_case_goods_in_undo_journal_not_queued',
      kind: 'return_case_goods_in_undo_journal',
      posting: `the journal taking back the ${named(booking, amount, after.warranty)}`,
      committed: TAKEN_BACK,
      remedy: `The journal of this booking was owed and a person has taken it to post by hand, or has marked it handled. If it was posted, post DR ${caseCostSideName(after.warranty)} / CR Inventory by hand.`,
      outcome: byHand,
      metadata: { caseId: booking.caseId, receiptId: booking.receiptId, amount, chartConnector: connector },
      inTransaction: inTransaction(tx),
    })
  }

  const batchValue = await answerBatchCredit(tx, booking, after.batchCredit, after.warranty)
  const credited = roundQuantity(batchValue, 2)
  if (credited.gt(0) && connector) {
    await lockAccountingMappingSelection(tx, connector)
    const [{ inventoryAccount }, cogsAccount] = await Promise.all([readStockReceiptAccountsTx(tx, connector), readCogsAccountTx(tx, connector)])
    const account = after.warranty ? resolveWarrantyCostAccount(after.settings.warrantyCostAccount) : cogsAccount
    const reference = `Return ${booking.caseNumber}: ${booking.sku}`
    mine = [
      ...mine,
      { accountCode: inventoryAccount, description: reference, debit: credited.toNumber() },
      { accountCode: account, description: reference, credit: credited.toNumber(), ...(after.warranty ? { _warranty: true as const } : {}) },
    ]
    // A warranty replacement's cost is in the warranty account, which the sub-ledger does not track.
    if (!after.warranty) cogsBase = cogsBase.add(batchValue)
  }
  if (mine.length === 0 || !connector) return byHandAlready ? { ...original, state: 'owed' } : nothing('none')
  const total = mine.reduce((sum, line) => sum.add(line.debit ?? 0), toDecimal(0))
  const figures = { amount: total.toFixed(2), warrantyAmount: after.warranty ? total.toFixed(2) : '0', cogsBase: cogsBase.toFixed(6), connector }

  const date = businessDateYmd(booking.now)
  const key = goodsInUndoPostingKey(booking.receiptId)
  const lines = mine.map(({ debit, credit, ...line }) => ({
    ...line,
    ...(debit === undefined ? {} : { credit: debit }),
    ...(credit === undefined ? {} : { debit: credit }),
  }))
  const outcome = await queueAccountingSyncTxWithOutcome(tx, {
    type: 'COGS_REVERSAL',
    referenceType: 'ReturnCaseReceiptReversal',
    referenceId: booking.receiptId,
    idempotencyKey: key,
    connector,
    chartConnector: connector,
    recordRefusalAsOutstanding: true,
    payload: {
      date,
      reference: `Return ${booking.caseNumber}: ${booking.sku} (booking taken back)`,
      narration: `A booking of returned goods on return case ${booking.caseNumber} was taken back`,
      lines,
    },
  })
  if (outcome.queued) {
    if (cogsBase.gt(0)) {
      await recordCogsSubledgerMovement(tx, { sourceType: RETURN_CASE_COGS_SOURCE, sourceRef: booking.receiptId, idempotencyKey: key, baseDelta: cogsBase, journalDate: date })
    }
    return { ...figures, state: 'queued', lines }
  }
  if (isShadowedOutcome(outcome)) return { ...figures, state: 'shadowed' }
  await reportPostingNotQueued({
      entityType: 'STOCK_ADJUSTMENT',
      entityId: booking.receiptId,
      action: 'return_case_goods_in_undo_journal_not_queued',
      kind: 'return_case_goods_in_undo_journal',
      posting: `the journal taking back the ${named(booking, figures.amount, after.warranty)}`,
      committed: TAKEN_BACK,
      remedy: `Post DR ${caseCostSideName(after.warranty)} / CR Inventory by hand for this booking that was taken back.`,
      outcome: outcome,
      metadata: { caseId: booking.caseId, receiptId: booking.receiptId, amount: figures.amount, chartConnector: connector },
      inTransaction: inTransaction(tx),
    })
  return { ...figures, state: 'owed' }
}
