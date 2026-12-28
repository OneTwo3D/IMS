import type { Prisma } from '@/app/generated/prisma/client'
import { isParallelDraftSyncRow } from '@/lib/domain/accounting/parallel-draft-invoice'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { ASSERTED_POSTED_WHERE, ledgerStanding, LEDGER_STANDING_SELECT, PROVEN_LEDGER_FACT_WHERE } from '@/lib/domain/accounting/ledger-standing'
import { VERIFIED_REVERSAL_SETTLEMENT_BASIS } from '@/lib/domain/accounting/sync-row-settlement'
import { heldClaimWhere, type HeldClaim } from '@/lib/domain/accounting/sync-claim-fence'
import { lockOrderFirst, recomputeSalesOrderInvoicingState, type InvoicingStateClient } from '@/lib/domain/sales/invoicing-state-sites'
import { voidMirroredAccountingEventsForOrder } from './accounting-event-mirror'
import { ATTEMPT_PROVEN_NEVER_MADE_WHERE, REVISION_BUMPING_CONNECTOR_WHERE } from './money-attempt-provenance'
import { UNCLAIMED_ATTEMPT_REVISION, nextAttemptRevision, type AttemptRef } from './sync-log-attempt'

/** SALES_INVOICE sync types that recognise revenue for a sales order. */
export const SALES_INVOICE_SYNC_TYPES = ['SALES_INVOICE', 'SALES_INVOICE_UPDATE'] as const

/**
 * A PROCESSING row younger than this is treated as actively in-flight and left alone (audit-H4): the
 * worker may be mid-post, and clobbering it would race the external call. It leaves the live set on its
 * own once it finishes. Matches ORPHAN_CANCEL_STALE_PROCESSING_MS in app/actions/accounting-sync.ts.
 */
export const STALE_PROCESSING_MS = 15 * 60 * 1000

/**
 * A cancellation arrived while an invoice post for this order is ON THE WIRE (o3d-7o0).
 *
 * TRANSIENT on purpose — it is NOT a PermanentStatusTransitionError. The claim it names clears within
 * {@link STALE_PROCESSING_MS} whatever the worker does, so the identical request succeeds moments
 * later; marking it permanent would drop a real cancellation. See status-transition-errors.ts for why
 * the bar for permanent is a conflict with an irreversible PHYSICAL fact, which this is not.
 */
export class SalesInvoicePostingInFlightError extends Error {
  readonly postingInFlight = true as const

  constructor(message: string) {
    super(message)
    this.name = 'SalesInvoicePostingInFlightError'
  }
}

/**
 * THE POSTING INTENT, and the half of the cancel/invoice protocol that used to be missing (o3d-7o0).
 *
 * o3d-5rs closed the enqueue-side race: a cancellation retires the order's PENDING/FAILED/stale
 * SALES_INVOICE rows in its own transaction, and {@link retireSalesInvoiceForCancelledOrder} is a
 * post-time backstop for rows enqueued after that sweep. What neither closed is the window BETWEEN a
 * worker deciding to post and the external call landing: `guardCancelledSalesOrderInvoice` reads the
 * order, the transaction commits, and only THEN does the ACCREC invoice go to Xero. A cancellation
 * committing in that gap produces a real receivable for a sale that never happened, and no local
 * write can take it back.
 *
 * The protocol that closes it is the one o3d-5r8 used for the hard DELETE, with the same two halves:
 *
 *   1. THE INTENT IS DURABLE AND EARLIER THAN THE DECISION. The processor's own PROCESSING claim is
 *      it — `{ status: 'PROCESSING', processingStartedAt: <claim instant> }`, committed by the runner
 *      BEFORE processEntry does anything. Nothing new is written; what changed is that it is now read.
 *   2. THE DECIDING READS SERIALISE ON THE ORDER ROW. `cancelSalesOrderFulfillmentState` opens with
 *      `lockSalesOrder`, and `guardCancelledSalesOrderInvoice` now takes the SAME lock around its
 *      status read. So for any pair: either the cancellation commits first and the guard reads
 *      CANCELLED and retires instead of posting, or the guard holds the lock and the cancellation
 *      waits — and then finds the live claim below and REFUSES.
 *
 * LOCK ORDERING. Both sides take `lockSalesOrder` FIRST and only then touch accounting_sync_logs; the
 * cancellation additionally takes `lockStockLevels` after the order lock, which is the ordering
 * allocation-service establishes. No new lock is introduced and no cycle is possible: the order row is
 * the only lock both paths hold, and both acquire it before anything else.
 *
 * THE BOUND. A claim older than {@link STALE_PROCESSING_MS} is NOT treated as live — the same cutoff
 * the retirement sweep below already uses. A request still on the wire after fifteen minutes can
 * therefore still slip through. That is a narrowing, not a hole in the protocol: it is the same
 * assumption the whole claim/reclaim scheme rests on, and making it stricter here without also
 * changing the reclaim cutoff would refuse cancellations forever on a row nothing will ever finish.
 */
export async function findLiveSalesInvoicePostingClaim(
  tx: Pick<Prisma.TransactionClient, 'accountingSyncLog'>,
  orderId: string,
  now: Date,
): Promise<{ id: string; connector: string; type: string; processingStartedAt: Date | null } | null> {
  const staleProcessingCutoff = new Date(now.getTime() - STALE_PROCESSING_MS)
  // An IMS parallel-phase DRAFT being posted is no receivable (it has no ledger effect): it must not block a cancellation with a credit-note message that does not apply.
  // Drafts are skipped one at a time (the order has at most a handful of invoice rows), so the read stays a findFirst.
  const skipped: string[] = []
  for (let guard = 0; guard < 20; guard += 1) {
    const claim = await tx.accountingSyncLog.findFirst({
      where: {
        referenceId: orderId,
        type: { in: [...SALES_INVOICE_SYNC_TYPES] },
        status: 'PROCESSING',
        processingStartedAt: { gte: staleProcessingCutoff },
        ...(skipped.length > 0 ? { id: { notIn: skipped } } : {}),
      },
      select: { id: true, connector: true, type: true, processingStartedAt: true, payload: true },
    })
    if (!claim) return null
    if (!isParallelDraftSyncRow(claim)) return { id: claim.id, connector: claim.connector, type: claim.type, processingStartedAt: claim.processingStartedAt }
    skipped.push(claim.id)
  }
  // More than twenty PROCESSING invoice rows is not a state this order can be in; fail closed rather than let a cancellation through.
  return { id: skipped[0] ?? 'unknown', connector: 'unknown', type: 'SALES_INVOICE', processingStartedAt: null }
}

/**
 * Refuse a cancellation while an invoice post for this order is in flight (o3d-7o0).
 *
 * MUST be called inside the transaction that holds the order's row lock — that is what makes the
 * answer binding rather than a snapshot. Throws {@link SalesInvoicePostingInFlightError}; the caller
 * should let it propagate so the whole cancellation rolls back.
 */
export async function assertNoSalesInvoicePostingInFlight(
  tx: Pick<Prisma.TransactionClient, 'accountingSyncLog'>,
  orderId: string,
  now: Date,
): Promise<void> {
  const claim = await findLiveSalesInvoicePostingClaim(tx, orderId, now)
  if (!claim) return
  throw new SalesInvoicePostingInFlightError(
    `Cannot cancel this order while its ${claim.connector} ${claim.type} is being posted `
    + `(sync log ${claim.id}, claimed ${claim.processingStartedAt?.toISOString() ?? 'unknown'}). The invoice request may `
    + 'already be on the wire, and cancelling now would leave a receivable in the ledger for a sale that never '
    + 'happened. Wait for the post to settle — at most 15 minutes — then cancel: if it posted, the cancellation '
    + 'will need an explicit credit note.',
  )
}

/** An invoice of an order that stands, or is recorded as standing, in the ledger. */
export type PostedSalesInvoice = {
  id: string
  connector: string
  type: string
  /** Set only where the sole evidence is an OPERATOR'S word: the document id they typed when settling the row as posted. IMS never read that document. */
  operatorDocumentId?: string
}

/**
 * The invoice for an order that stands in the ledger, if one exists. Cancelling an order never touches it, so a cancellation of such an
 * order leaves a receivable, its revenue deferral and its allocation journals standing in the ledger.
 *
 * AN EXISTENCE QUESTION ("is there a document this must not orphan?"), so an operator's typed document id counts (D2,
 * lib/domain/accounting/ledger-standing.ts). No caller may read an AMOUNT or a line off the answer.
 *
 * WHAT COUNTS: an IMS SALES_INVOICE row that is a PROVEN LEDGER FACT (`PROVEN_LEDGER_FACT_WHERE`: the connector's own writeback or an operator
 * release of a connector id, SYNCED or naming a document), or one an operator settled as POSTED with a document id (`ASSERTED_POSTED_WHERE`). A
 * proven row is named first. A Xeroom-era invoice counts only through such a row. A WooCommerce invoice number is never evidence: the importer
 * stores one on every numbered order, including ones IMS invoices itself and that never posted.
 *
 * WHAT DOES NOT: a FAILED row that merely carries an id, a row whose cancellation the connector VERIFIED, an operator-settled NOT-posted row,
 * and a HELD_SHADOW row.
 */
export async function findPostedSalesInvoiceSync(
  tx: Pick<Prisma.TransactionClient, 'accountingSyncLog'>,
  orderId: string,
): Promise<PostedSalesInvoice | null> {
  const rows = await tx.accountingSyncLog.findMany({
    where: {
      referenceId: orderId,
      type: { in: [...SALES_INVOICE_SYNC_TYPES] },
      AND: [
        { OR: [PROVEN_LEDGER_FACT_WHERE, ASSERTED_POSTED_WHERE] },
        { OR: [{ settlementBasis: null }, { settlementBasis: { not: VERIFIED_REVERSAL_SETTLEMENT_BASIS } }] },
      ],
    },
    select: { id: true, connector: true, type: true, payload: true, ...LEDGER_STANDING_SELECT },
  })
  // An IMS parallel-phase DRAFT (beside Xeroom) is not the order's invoice: it has no ledger effect and must neither block a cancellation nor raise a credit-note task.
  const real = rows.filter((row) => !isParallelDraftSyncRow(row))
  const proven = real.find((row) => ledgerStanding(row) !== 'ASSERTED_POSTED')
  if (proven) return { id: proven.id, connector: proven.connector, type: proven.type }
  const asserted = real[0]
  return asserted ? { id: asserted.id, connector: asserted.connector, type: asserted.type, operatorDocumentId: asserted.externalTransactionId!.trim() } : null
}

/** What a MANUAL cancellation of an order with a posted invoice is told. Every step named here is one the operator can take. */
export function cancelWithPostedInvoiceMessage(invoice: PostedSalesInvoice): string {
  const { connector, operatorDocumentId: document } = invoice
  if (document) {
    return `An operator recorded this order's invoice as posted to ${connector} (document ${document}), and cancelling the order neither voids it nor credits it. Check that document in ${connector} first. If it stands there, refund the order in full (the refund raises the credit note; IMS does not allocate it to that document, so allocate it to ${document} in ${connector}, or, if that invoice is already paid there, record the repayment against the credit note), then cancel the order. If the id is wrong, or the document was voided or deleted there, do not refund for that reason alone: the credit note would credit nothing. IMS cannot correct the recorded id yet.`
  }
  return `This order's invoice is already posted to ${connector} (${invoice.id}), and cancelling the order neither voids it nor credits it, so the receivable and its revenue deferral would stay in the ledger. Refund the order in full first (the refund raises the credit note), then cancel it.`
}

/** What the operator task for a STOREFRONT cancellation of an order with a posted invoice says. The one refund IMS records on a cancelled order is a parked WooCommerce one, by a person ("Record manually"). */
export function cancelledWithPostedInvoiceTaskText(invoice: PostedSalesInvoice, orderNumber: string): string {
  const { connector, operatorDocumentId: document } = invoice
  if (document) {
    return withLedgerCheck(`Order ${orderNumber} was cancelled by the storefront, and an operator recorded its invoice as posted to ${connector} (document ${document}). IMS never read that document, raised no void or credit note and cannot refund a cancelled order. Check ${document} in ${connector}. If it stands there, credit it: raise a credit note by hand and allocate it to ${document}. If WooCommerce has refunded the money and IMS holds that refund under Sync > Exceptions, use "Record manually" there instead: it raises the credit note, which IMS does not allocate to ${document}, so allocate it in ${connector}. Do one or the other, never both. If ${document} is already paid, record the repayment against the credit note instead of allocating it. If the id is wrong, or the document was voided or deleted there, raise no credit note, do not use "Record manually", and mark this task done: IMS cannot correct the recorded id yet. The order's revenue deferral and inventory allocation journals also stay in the ledger until they are reversed by hand.`)
  }
  return withLedgerCheck(`Order ${orderNumber} was cancelled by the storefront while its invoice is posted to ${connector} (${invoice.id}). IMS raised no void or credit note and cannot refund a cancelled order, so the invoice must be credited: raise a credit note against it in ${invoice.connector} by hand. If WooCommerce has refunded the money and IMS holds that refund under Sync > Exceptions, use "Record manually" there instead: it raises the credit note, so do one or the other, never both. The order's revenue deferral and inventory allocation journals also stay in the ledger until they are reversed by hand.`)
}

/**
 * When a sales order is cancelled, retire its still-pending SALES_INVOICE accounting work so the
 * real-time sync drain does not post an ACCREC invoice for a sale that never happened (o3d-5rs). A
 * cancel is only permitted pre-dispatch, so there is genuinely no revenue to recognise.
 *
 * Must run INSIDE the cancellation transaction, so the order reaching CANCELLED and its queued invoice
 * being retired commit atomically — a drain cannot slip between them. Uses the existing terminal states
 * the reconciliation/backfill sweeps already exclude: AccountingSyncStatus.CANCELLED for the sync log
 * (audit-46ry: distinct from FAILED so it is not re-queued or dashboarded as an error) and VOID for the
 * mirrored event.
 *
 * EVERY not-yet-posted row is retired, including a FRESHLY CLAIMED one — see the note on the `retirable`
 * predicate below for why the "leave an in-flight claim to finish" exemption was the last silent hole in
 * this fence.
 */
export async function cancelPendingSalesInvoiceSyncForOrder(
  tx: Prisma.TransactionClient,
  orderId: string,
  now: Date,
): Promise<number> {
  // o3d-7o0: refuse before retiring anything. A FRESH PROCESSING claim means a worker is (or is about
  // to be) mid-post; the sweep below deliberately leaves such a row alone, which used to mean the
  // cancellation simply proceeded and the invoice landed anyway. This is the invariant that stops it,
  // placed HERE so no caller of this module can skip it.
  await assertNoSalesInvoicePostingInFlight(tx, orderId, now)
  // The cancellation's own order lock (the caller took it) is the canonical first lock; this holds it for a caller that did not.
  await lockOrderFirst(tx, orderId)

  const staleProcessingCutoff = new Date(now.getTime() - STALE_PROCESSING_MS)
  const reason = 'Cancelled: sales order cancelled before the invoice posted (no revenue to recognise).'

  const retirable = {
    referenceId: orderId,
    type: { in: [...SALES_INVOICE_SYNC_TYPES] },
    // Only retire rows that never reached the ledger. A row that posted and then reverted to
    // PENDING/FAILED on a follow-up failure keeps its externalTransactionId; cancelling it would
    // falsely record that a real Xero receivable never posted and hide it from recovery.
    externalTransactionId: null,
    OR: [
      { status: 'PENDING' as const },
      // FAILED rows stay eligible for the "Retry All" actions, so a cancelled order's failed invoice
      // would otherwise still post on a retry — retire it too.
      { status: 'FAILED' as const },
      // o3d-e2mz r4 — AND EVERY PROCESSING ROW, however recently it was claimed.
      //
      // This clause used to be split on `processingStartedAt` against a 15-minute staleness cutoff, so
      // a FRESHLY claimed row was deliberately skipped on the grounds that its worker "may be mid-post
      // and clobbering it would race the external call". That exemption is what left CLAIM-FIRST
      // CANCELLATION undetectable, and it is the last shape in which a cancelled sale could still grow
      // an ACCREC invoice with nobody told:
      //
      //   1. the cancellation transaction writes the order to CANCELLED — uncommitted, so nothing
      //      outside it can see that yet;
      //   2. a worker claims this row, mints attempt N+1, and reads the order with an ordinary
      //      `findUnique` that still sees the LIVE, previously committed status. `guardCancelledSalesOrderInvoice`
      //      therefore passes it for posting — correctly, on the facts it can see;
      //   3. this sweep runs, finds a PROCESSING row claimed seconds ago, and skips it — leaving its
      //      attempt revision exactly where the worker left it;
      //   4. the cancellation commits. The worker posts, and its writeback compare-and-swap SUCCEEDS,
      //      because the fence it holds is still current.
      //
      // Every guard in the chain was satisfied and the invoice exists against a cancelled sale. The
      // post-time backstop cannot cover it (its read happened at step 2) and the fence cannot report
      // it (nothing moved the fence).
      //
      // Retiring the row is what breaks step 4: the retirement bumps the revision, so the worker's
      // writeback CAS finds nothing and takes `recordPostAfterFenceLoss` instead — which records the
      // external id on the row and raises an ERROR naming the document to reverse or credit-note. A
      // worker whose post FAILED loses the same CAS in `applyMainSyncFailureRetry`, which is already a
      // graceful no-op, so the row stays CANCELLED.
      //
      // The exemption's original worry survives, and is answered rather than dismissed: nothing here
      // races the external call, because nothing here can reach it. This statement cannot stop an HTTP
      // request that has already left; what it decides is only whether the RESULT of that request can
      // be written back in silence. Skipping the row bought the worker a clean writeback onto a sale
      // that no longer exists — the outcome, not the race, is what was wrong.
      //
      // Rows that already carry a document are still excluded by `externalTransactionId: null` above,
      // so a cancel-after-post is untouched and still needs its explicit reversal.
      { status: 'PROCESSING' as const },
    ],
  }
  // CANCELLED (not FAILED) so reconciliation/backfill sweeps and error dashboards ignore it. SYNCED rows
  // are already posted and out of scope for retirement (a cancel-after-post needs an explicit reversal,
  // tracked separately).
  const retirement = { status: 'CANCELLED' as const, errorMessage: reason, processingStartedAt: null }

  // o3d-e2mz: A WRITER THAT RETIRES A ROW MUST ADVANCE THE FENCE. This sweep retires stale-PROCESSING
  // rows, and "stale" is a guess about a worker that may still be alive holding that attempt. Leaving
  // the revision where it is means that worker's own writeback still CASes successfully and silently
  // reverses the cancellation — the collision the fence exists to make detectable, happening inside the
  // fence. Bumping it means the worker's writeback finds nothing and reports it, and a worker that had
  // already posted escalates with the external id instead of quietly re-opening a cancelled sale.
  //
  // Revision 0 must nevertheless STAY 0: zero means "nothing that stamps an attempt has ever claimed
  // this row", every decision naming a revision is refused on such a row, and bumping one to 1 would
  // forge an attempt that never existed and let a later decision believe it was fenced.
  //
  // r3 — WHICH ROWS ARE RETIRED IS DECIDED BY ONE STATEMENT, NOT TWO. Round 2 got the "0 stays 0" rule
  // by splitting this into two updateManys partitioned on `attemptRevision`: the fenced set (retire and
  // advance) and the unfenced set (retire, no bump). That partition is not stable under concurrency. A
  // sync log is created at revision 0 and only reaches 1 when a processor CLAIMS it — so the ORDINARY
  // case here, a PENDING invoice nobody has picked up, sits in the unfenced half until the moment a
  // worker takes it. A claim landing between the two statements carried the row across the boundary:
  // the fenced statement had already passed it by at revision 0, and the unfenced statement no longer
  // matched it at revision 1. The row escaped cancellation entirely, the sweep counted nothing, the
  // worker's fence was intact, and it posted an ACCREC invoice for a cancelled order — the silent
  // collision this branch exists to make detectable, back again inside the fence.
  //
  // Retiring in ONE statement puts the sweep and the claim in contention for the same row lock, so
  // exactly one of them wins: either this transaction retires the row and the claim's compare-and-swap
  // then matches nothing, or the claim gets there first — and r4 now retires THAT row too, advancing its
  // fence so the claim holder cannot write back in silence. `retireSalesInvoiceForCancelledOrder`
  // remains the post-time backstop for what this sweep genuinely cannot see: a row enqueued or
  // re-queued AFTER it ran.
  //
  // `updateManyAndReturn` is what lets the fence bump stay a separate statement without reopening the
  // race: it names the rows this statement actually retired, and this transaction now holds their locks,
  // so nothing can move them before the bump lands. The bump is scoped to those ids and to the ones
  // that carry a fence, which is read from the returned rows rather than from a prior read.
  // o3d-f709 / o3d-kj718 - THE PRE-CALL PROOF, WRITTEN BY THE WRITER THAT KNOWS IT. A PENDING row at
  // attemptRevision 0 with no document id, carrying the canonical never-attempted record
  // (ATTEMPT_PROVEN_NEVER_MADE_WHERE), has never been claimed (a claim mints revision >= 1), so
  // cancelling it IS the whole event: nothing was ever sent. It is stamped `abandonedBeforeRemoteCall`
  // in the same UPDATE, exactly as the orphan sweep and the BILL_PAYMENT supersession stamp theirs, so
  // `ledgerStanding` reads it PROVEN_NOT_POSTED and a same-key re-enqueue is free to proceed. It is a
  // SEPARATE statement from the general one below, and runs FIRST: the general statement still catches
  // everything else - a PENDING row already claimed once (revision > 0, revived from FAILED), FAILED,
  // PROCESSING - and leaves those UNSTAMPED, because a claimed attempt may have reached the ledger. A
  // claim landing between the two statements moves the row to PROCESSING at revision 1, where the
  // second statement retires it unstamped: the race resolves toward "unproven", never toward "proven".
  const neverClaimed = await tx.accountingSyncLog.updateMany({
    where: {
      referenceId: orderId,
      type: { in: [...SALES_INVOICE_SYNC_TYPES] },
      externalTransactionId: null,
      status: 'PENDING',
      attemptRevision: UNCLAIMED_ATTEMPT_REVISION,
      // Revision 0 alone is not proof (legacy rows, revivals): the canonical never-attempted record as well. A row without it
      // falls through to the general statement below and is retired unstamped, i.e. UNKNOWN to `ledgerStanding`.
      ...ATTEMPT_PROVEN_NEVER_MADE_WHERE,
      // Only a registered connector's processor is known to bump the revision on a claim (o3d-g5t0y); a
      // retired connector's revision-0 row falls through to the general statement, unstamped.
      ...REVISION_BUMPING_CONNECTOR_WHERE,
    },
    data: { ...retirement, abandonedBeforeRemoteCall: true },
  })
  const retired = await tx.accountingSyncLog.updateManyAndReturn({
    where: retirable,
    data: retirement,
    select: { id: true, attemptRevision: true },
  })
  const fencedIds = retired
    .filter((row) => row.attemptRevision !== UNCLAIMED_ATTEMPT_REVISION)
    .map((row) => row.id)
  if (fencedIds.length > 0) {
    await tx.accountingSyncLog.updateMany({
      where: { id: { in: fencedIds } },
      data: { attemptRevision: { increment: 1 } },
    })
  }

  // Terminalise the mirrored events too, or a dangling PENDING mirror reads as work still owed.
  await voidMirroredAccountingEventsForOrder(tx, {
    types: [...SALES_INVOICE_SYNC_TYPES],
    referenceType: 'SalesOrder',
    referenceId: orderId,
    reason,
  })

  // The retired rows may have been the order's only invoice (a queued invoice whose order was cancelled before it posted is no invoice):
  // the state is re-derived, and a row that DID post keeps it (the cancellation sweep never touches a row that names a document).
  if (neverClaimed.count + retired.length > 0) await recomputeSalesOrderInvoicingState(tx as unknown as InvoicingStateClient, orderId)

  return neverClaimed.count + retired.length
}

/**
 * Post-time backstop for the sweep above: retire ONE specific SALES_INVOICE sync log (already claimed by
 * the caller) when its order is found cancelled just before posting. Covers the races the cancel-time
 * sweep cannot — an invoice enqueued (Woo import) or a claimed attempt re-queued (rate-limit/defer/fail)
 * AFTER the order was cancelled and its then-pending rows swept. Sets this row to CANCELLED and voids the
 * order's not-yet-posted mirrored events (idempotent — a no-op if the sweep already ran).
 *
 * o3d-e2mz: fenced on the ATTEMPT the caller holds, and it ADVANCES that attempt as it lands.
 *
 * The claim timestamp this used to key on is gone. `processingStartedAt` says WHEN a claim was taken,
 * never WHICH — two claims landing in the same millisecond carry the same token — so the row had two
 * competing claim identities, and a retirement that moved neither of them left a hole inside the fence:
 * a worker still holding the attempt kept a writeback CAS that silently reversed the retirement.
 * `attemptRevision` is the identity, and bumping it is what makes that worker find out.
 *
 * What is left in the `where` besides the attempt are the facts the retirement protects, not fence
 * bookkeeping: still PROCESSING (this is a claimed row, not a queued one), and naming no document
 * (retiring a posted row would hide a real receivable). If the CAS matches nothing — the attempt moved,
 * the row already posted, or it is no longer claimed — leave the row and the mirror untouched.
 *
 * A caller at UNCLAIMED_ATTEMPT_REVISION is a connector whose processor stamps no attempt (none registered today).
 * It is retired on those remaining guards alone and STAYS at revision 0: no forged attempt, and no later
 * decision can believe such a row was ever fenced.
 */
export async function retireSalesInvoiceForCancelledOrder(
  client: Prisma.TransactionClient,
  attempt: AttemptRef,
  orderId: string,
  held: HeldClaim,
  /** The note the retired row carries. Defaults to the cancelled-order one; a caller retiring the row for another reason (the invoice moved back to a held invoice) says so. */
  reason: string = 'Cancelled: order cancelled before this invoice posted (no revenue to recognise).',
  /** The row is retired because THIS ATTEMPT is superseded, not because the sale is gone: its mirrored event is voided revivably, so the replacement attempt can take the document up. */
  attemptOnly = false,
): Promise<boolean> {
  // Canonical lock order: the order row before the sync row this retires (a no-op when the guard that called this already holds it).
  await lockOrderFirst(client, orderId)
  const fenced = attempt.attemptRevision !== UNCLAIMED_ATTEMPT_REVISION
  // BOTH claim identities in the predicate, and the retirement ADVANCES the one that is an identity.
  //
  // THE OWNERSHIP HALF IS COMPOSED FROM heldClaimWhere, NOT SPELT OUT AGAIN (o3d-550x, Codex r1
  // medium 1): a change to what "I still hold this claim" means must apply to this RETRACTION as
  // well as to the connector's releases. It is also the only fence a connector that stamps no
  // attempt revision has — such a caller retires at revision 0 — so removing it would weaken the very
  // caller this branch leaves unfenced.
  //
  // THE ATTEMPT HALF IS WHAT CLOSES THE HOLE o3d-e2mz FOUND (Codex r1). `processingStartedAt` says
  // WHEN a claim was taken, never WHICH — two claims landing in the same millisecond carry the same
  // token — and a retirement that advanced NEITHER identity left a worker still holding the attempt
  // with a writeback CAS that silently reversed the retirement. Bumping the revision is what makes
  // that worker find out. A caller at UNCLAIMED_ATTEMPT_REVISION is left AT 0 rather than bumped:
  // forging an attempt that never existed would let a later decision believe the row was fenced.
  //
  // The `externalTransactionId: null` arm stays this call site's own, because it guards a different
  // fact: retiring a posted row would hide a real receivable.
  const retired = await client.accountingSyncLog.updateMany({
    where: {
      ...heldClaimWhere(attempt.id, held),
      attemptRevision: attempt.attemptRevision,
      externalTransactionId: null,
    },
    data: {
      status: 'CANCELLED',
      errorMessage: reason,
      processingStartedAt: null,
      ...(fenced ? { attemptRevision: nextAttemptRevision(attempt.attemptRevision) } : {}),
    },
  })
  if (retired.count === 0) return false
  await voidMirroredAccountingEventsForOrder(client, {
    types: [...SALES_INVOICE_SYNC_TYPES],
    referenceType: 'SalesOrder',
    referenceId: orderId,
    reason,
    ...(attemptOnly ? { attemptOnly: true } : {}),
  })
  await recomputeSalesOrderInvoicingState(client as unknown as InvoicingStateClient, orderId)
  return true
}
