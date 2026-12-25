import { refundPaymentHold } from '@/lib/domain/sales/refund-payment-hold'
import { Prisma } from '@/app/generated/prisma/client'
import type { StillParkedKind, StillParkedEntry } from '@/lib/domain/sales/refund-unearned-notice'
import { businessDateYmd } from '@/lib/business-date'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import { LEDGER_STANDING_SELECT, ledgerStanding, workSlotStanding } from '@/lib/domain/accounting/ledger-standing'
import { unearnedReversalDebit } from '@/lib/domain/accounting/journal-account-nets'
import { priorAttemptsWhere } from '@/lib/domain/accounting/prior-posting-evidence'
import { loadConfirmedJournalIds } from '@/lib/domain/accounting/asserted-journal-confirmation'
import { REVERSAL_STAGING_NOT_STAGED } from '@/lib/domain/sales/refund-reversal-record'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import type { db } from '@/lib/db'
import type { AccountingSettings } from '@/lib/accounting'

/**
 * OWNER DECISION C - CONFIRMING AN OPERATOR-ASSERTED UNEARNED_REV_REVERSAL, AND RELEASING WHAT WAS HELD ON IT.
 *
 * `stageRefundAccountingReversals` PARKS a refund's unearned-revenue reversal (`unearnedReversalParkedAmount`) while the figure rests on an
 * UNEARNED_REV_REVERSAL an operator only typed a document id for; the daily-batch true-up holds the order out for the same reason.
 * This is the way out: the operator opens the journal in the ledger and states the unearned-revenue amount it carries.
 *
 *   1. The sync row must be an operator-asserted UNEARNED_REV_REVERSAL whose queued unearned debit equals the amount stated (to the
 *      penny). A different figure is refused WITHOUT saying what IMS holds (echoing it would let an operator who never opened the
 *      ledger read it back and type it): the journal in the ledger and the one IMS holds disagree, which is the very thing the hold
 *      exists to catch, and it is reconciled in the ledger first, not typed over here. The caller logs every refused attempt.
 *   2. One AccountingJournalConfirmation row per sync row (unique): confirming twice is a no-op.
 *   3. Every refund of that order still parked is released, oldest first, unless ANOTHER asserted journal on the order is still
 *      unconfirmed. The released amount is re-derived NOW (the open unearned balance, with this refund's own rows left out) and capped
 *      at what the refund parked, so an earlier refund or the daily batch that took the balance meanwhile cannot be reversed twice.
 *   4. The release sizes the figure, queues ONE journal under a key of its own (`...:unearned-reversal-released`) and clears the park
 *      in ONE transaction that holds the order lock, so no staging or daily batch can see the journal as confirmed while the park is
 *      still set (or the reverse). A row already queued under that key is reused, never re-sized.
 *
 * Restaging is deliberately NOT how a refund is released: a FULL refund's staging un-stages the order's deferral stamps, so it cannot
 * be re-run (retrySalesOrderRefundAccounting refuses it), and the figure it would derive is the one parked.
 */

export const RELEASED_UNEARNED_REVERSAL_KEY_SUFFIX = 'unearned-reversal-released'

export function releasedUnearnedReversalKey(refundId: string): string {
  return `sales-order-refund:${refundId}:${RELEASED_UNEARNED_REVERSAL_KEY_SUFFIX}`
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

export type ReleaseQueueRequest = {
  type: 'UNEARNED_REV_REVERSAL'
  referenceType: 'SalesOrderRefund'
  referenceId: string
  idempotencyKey: string
  chartConnector: AccountingSettings['connector']
  payload: Record<string, unknown>
}

export type ConfirmDeps = {
  client: typeof db
  settings: { connector: AccountingSettings['connector']; unearnedRevenueAccount: string; salesAccount: string }
  /**
   * Queue a journal INSIDE the caller's transaction (which already holds the order lock); resolves what the enqueue answered. The action
   * wires `queueAccountingSyncTxWithOutcome`, pinned to the connector the account codes came from.
   */
  queueJournal: (tx: Prisma.TransactionClient, request: ReleaseQueueRequest) => Promise<{ queued: boolean; reason?: string }>
  now?: () => Date
}

export type ReleaseFailure = { refundId: string; orderId: string; error: string; retryable: boolean }

export type { StillParkedKind, StillParkedEntry }

// SQLSTATE and Prisma codes that mean "a load blip, try again".
const TRANSIENT_ERROR_CODES = new Set([
  'P2028', 'P2034', 'P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2037',
  '40001', '40P01', '55P03', '57014', '53300', '57P01', '08000', '08001', '08006',
])
// `kind` values of the driver-adapter error (@prisma/adapter-pg) that are transient.
const TRANSIENT_ADAPTER_KINDS = new Set(['TransactionWriteConflict', 'TooManyConnections', 'SocketTimeout', 'ConnectionClosed', 'DatabaseNotReachable'])
// A pg-pool acquisition timeout (lib/db dbPoolConfig connectionTimeoutMillis) is a plain Error with no code.
const TRANSIENT_MESSAGE = /timeout exceeded when trying to connect|connection terminated|connection timeout|lock timeout|could not obtain lock/i

/**
 * Prisma 7 + @prisma/adapter-pg report a Postgres or socket failure under several shapes: the Prisma `code` (P2034 for 40001/40P01, P1001/P1017 for a dropped
 * connection, P1008, P2037), or P2010 / P2039 with the SQLSTATE ONLY in `meta.driverAdapterError.cause.originalCode` (55P03 lock_not_available arrives like this),
 * the adapter `kind`, or a bare Error from the pool. Every node of the `cause` chain is read for all of them.
 */
export function isTransientReleaseError(error: unknown): boolean {
  const seen = new Set<unknown>()
  for (let current: unknown = error; current && typeof current === 'object' && !seen.has(current); current = (current as { cause?: unknown }).cause) {
    seen.add(current)
    const record = current as {
      code?: unknown; kind?: unknown; originalCode?: unknown; message?: unknown
      meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown; code?: unknown; kind?: unknown } } }
    }
    const adapterCause = record.meta?.driverAdapterError?.cause
    const codes = [record.code, record.originalCode, record.meta?.code, adapterCause?.originalCode, adapterCause?.code]
    if (codes.some((code) => typeof code === 'string' && TRANSIENT_ERROR_CODES.has(code))) return true
    const kinds = [record.kind, adapterCause?.kind]
    if (kinds.some((kind) => typeof kind === 'string' && TRANSIENT_ADAPTER_KINDS.has(kind))) return true
    if (typeof record.message === 'string' && TRANSIENT_MESSAGE.test(record.message)) return true
  }
  return false
}

export type ConfirmResult =
  | {
      ok: true
      /** The confirmation row already existed (the call changed nothing about it). */
      alreadyConfirmed: boolean
      released: Array<{ refundId: string; amount: number }>
      stillParked: StillParkedEntry[]
      /** Releases that threw (also listed in stillParked). The caller logs each; `retryable` is false for anything but a transient lock/connection error. */
      failed: ReleaseFailure[]
    }
  | { ok: false; code: 'ROW_MISSING' | 'NOT_ASSERTED_UNEARNED_REVERSAL' | 'AMOUNT_INVALID' | 'AMOUNT_MISMATCH' | 'UNREADABLE'; error: string }

// Only outcomes where a journal really stands (queued now, already queued under the release key, or recorded as posted by hand) let
// the release clear the park. 'not-configured' (sync or the journal type switched off, no connector) and 'shadowed' (producer hold)
// queue nothing: clearing the park then would record the reversal as taken while no journal debits unearned revenue, so the refund
// stays parked (loud on the standing invariant) and confirming again once posting is possible releases it.
const SHOWN_SUCCESS_REASONS = new Set(['handled-by-hand', 'already-queued'])

export async function confirmAssertedUnearnedReversal(
  input: { syncLogId: string; amount: number | string; note?: string | null; userId: string },
  deps: ConfirmDeps,
): Promise<ConfirmResult> {
  const { client, settings } = deps
  const stated = typeof input.amount === 'number' ? input.amount : Number(String(input.amount).trim())
  if (!Number.isFinite(stated) || stated < 0) {
    return { ok: false, code: 'AMOUNT_INVALID', error: 'The amount must be a number: the unearned revenue the journal carries in Xero.' }
  }
  const row = await client.accountingSyncLog.findUnique({
    where: { id: input.syncLogId },
    select: { id: true, type: true, referenceType: true, referenceId: true, payload: true, payloadAccountNets: true, ...LEDGER_STANDING_SELECT },
  })
  if (!row) return { ok: false, code: 'ROW_MISSING', error: 'That sync entry no longer exists. Reload the sync page.' }
  if (row.type !== 'UNEARNED_REV_REVERSAL' || ledgerStanding(row) !== 'ASSERTED_POSTED') {
    return { ok: false, code: 'NOT_ASSERTED_UNEARNED_REVERSAL', error: 'Only an UNEARNED_REV_REVERSAL that an operator settled as posted can be confirmed here.' }
  }
  const queued = unearnedReversalDebit(row, settings.unearnedRevenueAccount)
  if (queued == null) {
    return { ok: false, code: 'UNREADABLE', error: 'This journal has no readable lines and no preserved account summary, so there is no figure to confirm against and it cannot be confirmed from here.' }
  }
  if (Math.abs(round2(queued) - round2(stated)) > 0.005) {
    return {
      ok: false,
      code: 'AMOUNT_MISMATCH',
      // Deliberately silent about IMS's figure: stating it would let an operator who never opened the ledger read it and type it back.
      error: 'The amount does not match the unearned revenue figure IMS queued for this journal. Nothing was confirmed. Open the journal in the ledger, read its unearned revenue debit and enter exactly that; if the ledger and IMS genuinely disagree, reconcile them in the ledger first.',
    }
  }

  const existing = await client.accountingJournalConfirmation.findUnique({ where: { syncLogId: row.id }, select: { id: true } })
  let alreadyConfirmed = existing != null
  if (!existing) {
    try {
      await client.accountingJournalConfirmation.create({
        data: { syncLogId: row.id, confirmedAmount: round2(stated), confirmedByUserId: input.userId, note: input.note?.trim() || null },
      })
    } catch (error) {
      // A concurrent confirmation of the same row: unique(sync_log_id) made it a no-op.
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error
      alreadyConfirmed = true
    }
  }

  const orderId = await orderIdOfSyncRow(client, row)
  const { released, stillParked, failed } = orderId ? await releaseParkedRefundsForOrder(orderId, deps) : { released: [], stillParked: [], failed: [] }
  return { ok: true, alreadyConfirmed, released, stillParked, failed }
}

/** The order a journal row belongs to (its own reference, or its refund's order), or null. */
export async function orderIdOfSyncRow(
  client: ConfirmDeps['client'],
  row: { referenceType: string; referenceId: string },
): Promise<string | null> {
  return row.referenceType === 'SalesOrder'
    ? row.referenceId
    : row.referenceType === 'SalesOrderRefund'
      ? (await client.salesOrderRefund.findUnique({ where: { id: row.referenceId }, select: { orderId: true } }))?.orderId ?? null
      : null
}

/**
 * Releases every refund of the order still parked on its unearned revenue reversal, oldest first (each under its own order-locked transaction;
 * a refund another asserted journal on the order still holds stays parked). Idempotent: nothing parked, nothing done.
 */
export async function releaseParkedRefundsForOrder(
  orderId: string,
  deps: ConfirmDeps,
): Promise<{ released: Array<{ refundId: string; amount: number }>; stillParked: StillParkedEntry[]; failed: ReleaseFailure[] }> {
  const failed: ReleaseFailure[] = []
  const released: Array<{ refundId: string; amount: number }> = []
  const stillParked: StillParkedEntry[] = []
  const parked = await deps.client.salesOrderRefund.findMany({
    where: { orderId, deletedAt: null, unearnedReversalParkedAmount: { not: null } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, unearnedReversalParkedAmount: true },
  })
  for (const refund of parked) {
    // One refund's failure must not stop the others, nor hide that the confirmation itself committed; the refund stays parked.
    const outcome = await releaseParkedRefund(refund.id, orderId, deps).catch((error: unknown): { released: false; reason: string; kind: StillParkedKind } => {
      const retryable = isTransientReleaseError(error)
      failed.push({ refundId: refund.id, orderId, error: error instanceof Error ? error.message : String(error), retryable })
      return {
        released: false,
        kind: retryable ? 'retry' : 'support',
        reason: retryable
          ? 'could not take the order lock or finish the release in time; it stays parked, confirm again to retry'
          : 'the release failed with an unexpected error (written to the activity log); it stays parked and confirming again will not fix it, ask support',
      }
    })
    if (outcome.released) released.push({ refundId: refund.id, amount: outcome.amount })
    else stillParked.push({ refundId: refund.id, reason: outcome.reason, kind: outcome.kind })
  }
  return { released, stillParked, failed }
}

async function releaseParkedRefund(
  refundId: string,
  orderId: string,
  deps: ConfirmDeps,
): Promise<{ released: true; amount: number } | { released: false; reason: string; kind: StillParkedKind }> {
  const { client, settings } = deps
  // ONE transaction under the order lock: size the figure, queue the journal, clear the park. A staging or the daily batch takes the same
  // lock, so it sees either "journal not queued, refund parked" or "journal queued, refund cleared", never the journal confirmed while
  // the park is still set. The enqueue asserts the lock is held. Any throw rolls the whole release back (the refund stays parked).
  return client.$transaction(async (tx) => {
    await lockSalesOrder(tx, orderId)
    const refund = await tx.salesOrderRefund.findUnique({
      where: { id: refundId },
      select: { id: true, unearnedReversalParkedAmount: true, deletedAt: true },
    })
    // A refund that waits for its payment posts no revenue entry: its parked reversal stays parked until the money has been paid back.
    const hold = await refundPaymentHold(tx, refundId)
    if (hold) return { released: false as const, reason: `${hold.message} It stays parked; confirm again after the payment.`, kind: 'held' as const }
    // Another confirmation released it first (or it was deleted): nothing to do, and nothing queued twice.
    if (!refund || refund.deletedAt || refund.unearnedReversalParkedAmount == null) return { released: false as const, reason: 'already released', kind: 'released' as const }
    const parkedAmount = round2(Number(refund.unearnedReversalParkedAmount))

    // A release already queued under the refund's own key is the figure that was reversed: finish the clear from it, never re-size
    // (the balance re-derived now may have moved, and the journal in the queue is what counts).
    const existing = (await tx.accountingSyncLog.findMany({
      where: priorAttemptsWhere({
        connector: settings.connector ?? 'xero',
        type: 'UNEARNED_REV_REVERSAL',
        referenceType: 'SalesOrderRefund',
        referenceId: refundId,
        idempotencyKey: releasedUnearnedReversalKey(refundId),
      }),
      orderBy: { createdAt: 'asc' },
      select: { id: true, payload: true, payloadAccountNets: true, ...LEDGER_STANDING_SELECT },
    })).find((row) => workSlotStanding(row).slot === 'OCCUPIED')
    if (existing) {
      const queuedDebit = unearnedReversalDebit(existing, settings.unearnedRevenueAccount)
      if (queuedDebit == null) return { released: false as const, reason: 'the release journal already queued for this refund has no readable lines, so its figure cannot be established', kind: 'held' as const }
      const amount = round2(queuedDebit)
      await tx.salesOrderRefund.updateMany({
        where: { id: refundId, unearnedReversalParkedAmount: { not: null } },
        data: { unearnedReversalParkedAmount: null, unearnedReversedAmount: amount },
      })
      return { released: true as const, amount }
    }

    const balance = await openUnearnedBalance(tx, orderId, refundId, settings)
    if (balance.kind !== 'ok') return { released: false as const, reason: balance.reason, kind: 'held' as const }
    const amount = round2(Math.max(0, Math.min(parkedAmount, balance.open)))

    if (amount > 0.005) {
      const orderRef = getSalesOrderReference(balance.order)
      const lines = [
        { accountCode: settings.unearnedRevenueAccount, description: `Unearned revenue reversal: ${orderRef}`, debit: amount },
        { accountCode: settings.salesAccount, description: `Unearned revenue reversal: ${orderRef}`, credit: amount },
      ]
      const outcome = await deps.queueJournal(tx, {
        type: 'UNEARNED_REV_REVERSAL',
        referenceType: 'SalesOrderRefund',
        referenceId: refundId,
        idempotencyKey: releasedUnearnedReversalKey(refundId),
        chartConnector: settings.connector,
        payload: {
          date: businessDateYmd((deps.now ?? (() => new Date()))()),
          reference: `Unearned reversal: ${orderRef}`,
          narration: `Unearned revenue reversal released after journal confirmation - refund on order ${orderRef}`,
          lines,
        },
      })
      if (!(outcome.queued || (outcome.reason != null && SHOWN_SUCCESS_REASONS.has(outcome.reason)))) {
        return { released: false as const, reason: `the reversal could not be queued (${outcome.reason ?? 'refused'}); it stays parked and confirming again retries it`, kind: 'retry' as const }
      }
    }
    await tx.salesOrderRefund.updateMany({
      where: { id: refundId, unearnedReversalParkedAmount: { not: null } },
      data: { unearnedReversalParkedAmount: null, unearnedReversedAmount: amount },
    })
    return { released: true as const, amount }
  }, RELEASE_TX_OPTIONS)
}

// A staging holds the order lock for up to ~20 s; Prisma's defaults (2 s wait, 5 s run) would abort the release mid-loop.
const RELEASE_TX_OPTIONS = { maxWait: 30_000, timeout: 60_000 } as const

/**
 * The unearned revenue still open on the order NOW, by the formula `stageRefundAccountingReversals` caps its reversal at
 * (deferral - recognised - every reversal known to have been taken - unwound), with the parked refund's OWN rows left out. It
 * is `held` (no figure) while another asserted journal on the order is unconfirmed, while a counted row is unreadable, or while an
 * earlier refund's reversal cannot be established: the same cases that stop the staging sweep.
 */
export async function openUnearnedBalance(
  tx: Prisma.TransactionClient,
  orderId: string,
  refundId: string,
  settings: ConfirmDeps['settings'],
): Promise<
  | { kind: 'ok'; open: number; order: { id: string; orderNumber: string | null; externalOrderNumber: string | null } }
  | { kind: 'held'; reason: string }
> {
  const order = await tx.salesOrder.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      orderNumber: true,
      externalOrderNumber: true,
      unearnedRevenueAmount: true,
      revenueDeferralUnwoundAmount: true,
      shipments: { select: { revenueRecognizedAmount: true } },
      // Ledger cascade: soft-deleted refunds stay in the ledger and stay in this sum; the parked refund itself is left out below.
      refunds: { where: { id: { not: refundId } }, select: { id: true, unearnedReversedAmount: true, reversalStagingState: true } },
    },
  })
  if (!order) return { kind: 'held', reason: 'the order no longer exists' }
  const refundIds = [refundId, ...order.refunds.map((refund) => refund.id)]
  const rows = (await tx.accountingSyncLog.findMany({
    where: {
      type: 'UNEARNED_REV_REVERSAL',
      ...(settings.connector ? { connector: settings.connector } : {}),
      OR: [
        { referenceType: 'SalesOrder', referenceId: orderId },
        { referenceType: 'SalesOrderRefund', referenceId: { in: refundIds } },
      ],
    },
    select: { id: true, referenceType: true, referenceId: true, payload: true, payloadAccountNets: true, ...LEDGER_STANDING_SELECT },
  })).filter((row) => workSlotStanding(row).slot === 'OCCUPIED' && !(row.referenceType === 'SalesOrderRefund' && row.referenceId === refundId))

  const confirmed = await loadConfirmedJournalIds(tx, rows.filter((row) => ledgerStanding(row) === 'ASSERTED_POSTED').map((row) => row.id))
  const unconfirmed = rows.filter((row) => {
    if (ledgerStanding(row) !== 'ASSERTED_POSTED' || confirmed.has(row.id)) return false
    const debit = unearnedReversalDebit(row, settings.unearnedRevenueAccount)
    return debit != null && debit > 0.005
  })
  if (unconfirmed.length > 0) {
    return { kind: 'held', reason: `another operator-asserted journal on this order is still unconfirmed (sync log ${unconfirmed.map((row) => row.id).join(', ')})` }
  }
  if (rows.some((row) => unearnedReversalDebit(row, settings.unearnedRevenueAccount) == null)) {
    return { kind: 'held', reason: 'an earlier reversal journal has no readable lines, so the open balance cannot be established' }
  }
  const debitOf = (row: (typeof rows)[number]) => unearnedReversalDebit(row, settings.unearnedRevenueAccount) ?? 0

  let sweepPriorReversed = 0
  for (const row of rows) if (row.referenceType !== 'SalesOrderRefund') sweepPriorReversed += debitOf(row)
  for (const prior of order.refunds) {
    const own = rows.filter((row) => row.referenceType === 'SalesOrderRefund' && row.referenceId === prior.id)
    const rowsTotal = own.reduce((sum, row) => sum + debitOf(row), 0)
    if (prior.unearnedReversedAmount != null) sweepPriorReversed += Math.max(Number(prior.unearnedReversedAmount), rowsTotal)
    else if (own.length > 0) sweepPriorReversed += rowsTotal
    else if (prior.reversalStagingState === REVERSAL_STAGING_NOT_STAGED) continue
    else return { kind: 'held', reason: 'an earlier refund\'s unearned reversal cannot be established, so the open balance is unknown' }
  }
  const priorUnearnedReversed = rows.reduce((sum, row) => sum + debitOf(row), 0)
  const recognised = order.shipments.reduce((sum, shipment) => sum + Number(shipment.revenueRecognizedAmount ?? 0), 0)
  const open = round2(Math.max(
    0,
    Number(order.unearnedRevenueAmount ?? 0) - recognised - Math.max(sweepPriorReversed, priorUnearnedReversed) - Number(order.revenueDeferralUnwoundAmount ?? 0),
  ))
  return { kind: 'ok', open, order: { id: order.id, orderNumber: order.orderNumber, externalOrderNumber: order.externalOrderNumber } }
}
