/**
 * Xero sync queue — creates AccountingSyncLog entries for pending Xero sync.
 * Moved from app/actions/xero-sync.ts — this is an internal utility, not a server action.
 */

import type { AccountingConnectorId } from '@/lib/connectors/accounting-registry'
import { recordHeldShadowRefusal } from '@/lib/domain/accounting/held-shadow-refusal'
import { recordRefundCreditNoteRefusal, refundCreditNoteBlocker, type RefundCreditNoteBlocker } from '@/lib/domain/accounting/refund-credit-note-refusal'
import type { PostingRefusalClient } from '@/lib/domain/accounting/posting-refusal-inbox'
import { accountingPostingKey } from '@/lib/accounting/posting-key'
import { createAccountingSyncLogRow, HeldShadowOccupiedError } from '@/lib/domain/accounting/sync-log-row'
import { db } from '@/lib/db'
import { activeAccountingIdProvenance } from '@/lib/connectors/accounting-id-provenance'
import {
  mintAccountingConnectionProvenanceColumn,
  stampAccountingPayloadConnection,
} from '@/lib/connectors/accounting-connection-provenance'
import { logActivity } from '@/lib/activity-log'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { mirrorAccountingSyncLogToEvent } from '@/lib/domain/accounting/accounting-event-mirror'
import { getXeroSettings } from './settings'
import { scheduleXeroAccountingOutbox } from './outbox'
import {
  findStaleOrderLevelDiscount,
  lockOrderForAccountingEnqueue,
  logStaleOrderDiscountEnqueue,
} from '@/lib/domain/accounting/enqueue-order-guard'
import { lockFollowUpScope } from '@/lib/domain/accounting/followup-scope-lock'
import { pinnedLedgerIsServicedUnderLock } from '@/lib/integration-plugin-selection-lock'
import {
  connectorSyncGate,
  notConfiguredUnderPinnedLedgerFence,
} from '@/lib/domain/accounting/pinned-enqueue-fence'
import { stampingCustodyOnCreate } from '@/lib/domain/accounting/money-attempt-provenance'
import {
  classifyPriorAttempts,
  describeAssertedPriorAttempt,
  describeBlockedPriorAttempt,
  describeHeldShadowOccupied,
  describeUnresolvedPriorAttempt,
  isIdempotencyKeyIndexCollision,
  PRIOR_ATTEMPT_SELECT,
  priorAttemptsWhere,
} from '@/lib/domain/accounting/prior-posting-evidence'
// Type-only, so the facade's dynamic import of this module stays the only runtime edge between them.
import type { ConnectorEnqueueOutcome } from '@/lib/accounting'
import { XERO_SYNC_TYPE_SETTING } from './sync-type-setting'

const SYNC_TYPE_SETTING = XERO_SYNC_TYPE_SETTING

export async function queueXeroSync(params: {
  type: 'SALES_INVOICE' | 'SALES_INVOICE_UPDATE' | 'SALES_INVOICE_DELETE' | 'PURCHASE_INVOICE_DELETE' | 'CREDIT_NOTE' | 'CREDIT_NOTE_VOID' | 'PURCHASE_CREDIT_NOTE' | 'PURCHASE_CREDIT_NOTE_ALLOCATION' | 'CREDIT_NOTE_ALLOCATION' | 'COGS_REVERSAL' | 'STOCK_IN_TRANSIT' | 'STOCK_RECEIPT' | 'PURCHASE_INVOICE' | 'PURCHASE_INVOICE_UPDATE' | 'COGS_JOURNAL' | 'INVENTORY_ADJUSTMENT' | 'STOCK_ALLOCATION' | 'DAILY_BATCH_REVENUE_DEFERRAL' | 'DAILY_BATCH_INVENTORY_ALLOC' | 'DAILY_BATCH_GROUP_B' | 'DAILY_BATCH_INVENTORY_RECONCILIATION' | 'DAILY_BATCH_COGS_RECONCILIATION' | 'DAILY_BATCH_TRANSIT_RECONCILIATION' | 'DAILY_BATCH_GRIR_RECLASS' | 'UNEARNED_REV_REVERSAL' | 'ALLOCATION_REVERSAL' | 'BILL_PAYMENT' | 'INVOICE_PAYMENT' | 'BILL_ATTACHMENT' | 'INVOICE_PDF' | 'INVOICE_EMAIL' | 'WC_INVOICE_NOTE' | 'REALISED_FX_JOURNAL' | 'UNREALISED_FX_JOURNAL' | 'MANUFACTURING_JOURNAL' | 'MANUFACTURING_RECLASS' | 'PURCHASE_FX_VARIANCE' | 'TAX_RATE_SYNC'
  referenceType: string
  referenceId: string
  payload: Record<string, unknown>
  idempotencyKey?: string
  /**
   * o3d-i0o6 r8 (Codex round 7, HIGH) — THE PIN, SO THE ACTIVE-LEDGER CHECK CAN BE HELD THROUGH THIS
   * QUEUE'S INSERT.
   *
   * Set by the facade to the connector a CALLER pinned — the ledger a proof was established in. The
   * facade already refuses an unpinned-from-active mismatch before it gets here, but it refuses on a
   * POOLED read, and this queue then opens its own transaction and awaits an order lock, a scope lock
   * and a stale-discount check before inserting. A connector switch committing in that window left a
   * PENDING row on a queue no scheduled drain reads, and `assertAllocationReversalQueued` counted its
   * amount as posted relief — so every later refund under-credited Allocated Inventory by it.
   *
   * Passed, this queue re-asks the question INSIDE the inserting transaction and under the
   * plugin-selection lock, which is held to that transaction's COMMIT. The check and the write become
   * one step to every other writer.
   *
   * Absent, nothing changes for any of the unpinned callers: no lock is taken and no verdict is added.
   *
   * o3d-i0o6 r9 (Codex round 8, HIGH) — AND IT IS CONSULTED BEFORE ANY OTHER `not-configured` THIS
   * QUEUE COULD GIVE. r8 put the verdict under the lock on the inserting transaction and left the
   * settings gate above that transaction, so a pinned enqueue whose ledger had just been switched away
   * answered `not-configured` from the toggle read and never reached the fence — and `not-configured`
   * is the one no-op the refund obligation ledger may settle an obligation with. The gate now returns
   * a value that cannot be an outcome, and the conversion asks the fence. See
   * lib/domain/accounting/pinned-enqueue-fence.ts.
   */
  pinnedLedger?: AccountingConnectorId
  // o3d-2sm1 r7: and it SAYS what it did — see ConnectorEnqueueOutcome. Every early return below
  // wrote nothing, and a caller discharging an obligation has to be able to tell which of them was a
  // decision that nothing will ever post and which left the posting owed.
}): Promise<ConnectorEnqueueOutcome> {
  // o3d-i0o6 r8: a pin naming a DIFFERENT ledger cannot be satisfied by this queue at all — every row
  // it writes is a Xero row. Refused rather than ignored, and refused rather than thrown: the posting
  // is owed somewhere this queue is not. Unreachable through the facade, which routes by the pin; it
  // exists so that a future caller reaching this queue directly cannot get a Xero row out of a
  // pin naming another ledger.
  if (params.pinnedLedger && params.pinnedLedger !== 'xero') return { queued: false, reason: 'refused' }
  const settings = await getXeroSettings()
  const settingKey = SYNC_TYPE_SETTING[params.type]
  // o3d-i0o6 r9 (Codex round 8, HIGH) — THE SYNC VERDICT IS COMPUTED HERE AND ANSWERED UNDER THE
  // FENCE. It used to be two early returns at this point, and each of them was a `not-configured`
  // given BEFORE the transaction below ever opened — so on a pinned enqueue whose ledger had just
  // been switched away, `pinnedLedgerIsServicedUnderLock` never ran at all and the refund obligation
  // ledger settled an obligation with no reversal row anywhere. `connectorSyncGate` returns a type
  // that is NOT a ConnectorEnqueueOutcome, so this gate cannot answer for a pinned enqueue however
  // this call site is written; `notConfiguredUnderPinnedLedgerFence` is the one conversion, and it
  // asks the fence first. An unpinned enqueue is answered immediately, with no lock and no
  // transaction — see that module for the whole argument.
  // o3d-j625 r13 — AND THIS ASYMMETRY WAS RE-EXAMINED TOO, and kept. `notConfiguredUnderPinnedLedgerFence`
  // asks the fence only for a PINNED call, and an unpinned one is answered `not-configured` immediately.
  // That is not the r13 defect: `not-configured` here is a statement about the connector whose toggle was
  // just read, and for an unpinned call that connector IS the one the row would be written under (the
  // chart's — the facade routes by it). A pinned call is the case where the two can differ, which is why
  // it alone needs the fence before a no-op may settle its obligation. Nothing posts under a connector
  // whose toggle is off, whoever is asking, so there is no row for a switch to strand.
  const gate = connectorSyncGate(settings.xero_sync_enabled, settingKey ? settings[settingKey] : 'submitted')
  if (!gate.posts) return await notConfiguredUnderPinnedLedgerFence(params.pinnedLedger)
  let postingMode = gate.postingMode
  // PARALLEL PHASE (see lib/domain/accounting/parallel-draft-invoice.ts): while Xeroom owns the sales invoice, IMS may queue it only as an IMS-prefixed DRAFT, behind an
  // admin switch that is OFF by default. After the gate above, so a switched-off type or sync queues nothing; null (and so no change at all) in every other case.
  let parallelDraft = false
  // What the REAL invoice would have carried (the draft's shadow evidence is written from it, see createAccountingSyncLogRow).
  let realInvoiceInputs: { payload: Record<string, unknown>; idempotencyKey: string | undefined; postingMode: typeof postingMode } | null = null
  if (params.type === 'SALES_INVOICE' && params.referenceType === 'SalesOrder') {
    const { buildParallelDraftEnqueue } = await import('@/lib/domain/accounting/parallel-draft-enqueue')
    const draft = await buildParallelDraftEnqueue(params)
    if (draft) {
      realInvoiceInputs = { payload: params.payload, idempotencyKey: params.idempotencyKey, postingMode }
      params = { ...params, payload: draft.payload, ...(draft.idempotencyKey !== undefined ? { idempotencyKey: draft.idempotencyKey } : {}) }
      postingMode = 'draft'
      parallelDraft = true
    }
  }

  // o3d-19gy: which CONNECTION this payload was composed for, recorded beside the posting mode because
  // it is the same kind of fact — something about the queueing, not about the document. Read here, at
  // enqueue, from the connection that resolved every id in the payload; the processor compares it
  // against the connection it is about to post to and refuses a mismatch before anything is sent.
  const idProvenance = await activeAccountingIdProvenance('xero')
  const payload = stampAccountingPayloadConnection({
    ...params.payload,
    _postingMode: postingMode,
    ...(params.idempotencyKey ? { _idempotencyKey: params.idempotencyKey } : {}),
  }, idProvenance)
  const draftShadowPayload = realInvoiceInputs
    ? stampAccountingPayloadConnection({
        ...realInvoiceInputs.payload,
        _postingMode: realInvoiceInputs.postingMode,
        ...(realInvoiceInputs.idempotencyKey ? { _idempotencyKey: realInvoiceInputs.idempotencyKey } : {}),
      }, idProvenance)
    : null

  try {
    let mirrorErrorMessage: string | null = null
    let deletedOrder = false
    // o3d-i0o6 r8: the pinned ledger stopped being the active one while this enqueue was in flight.
    // Reported after the transaction, like the other two refusals, because the decision is taken
    // inside it and nothing may be written for it.
    let pinnedLedgerRetired = false
    // o3d-j625 r7: the posting was marked handled — posted by hand — so nothing is written for it.
    let handledByHand = false
    // o3d-j625 r18: an operator holds the hand-posting CLAIM — declined, and still OWED. See the note at the
    // primitive's answer below for why this cannot share `handledByHand`.
    let handPostDeferred = false
    // The producer-side hold said SHADOW: a shadow was recorded and no posting was queued.
    let shadowed = false
    let staleDiscount: { payloadDiscount: number; liveDiscount: number } | null = null
    let priorVerdict: ReturnType<typeof classifyPriorAttempts> | null = null
    let creditNoteBlocker: RefundCreditNoteBlocker | null = null
    // A prior HELD_SHADOW row: the repeat may still be recorded as a shadow; a verdict that would send refuses.
    let priorShadowSyncLogId: string | undefined
    await db.$transaction(async (tx) => {
      // o3d-hrak: join the sales-order delete protocol. The hard delete locks the order and
      // checks for live accounting work; without taking the SAME lock here, a poster holding a
      // pre-delete snapshot can insert its PENDING row after that check and commit after the
      // order is gone — and the worker then posts a real document for an order that no longer
      // exists. AccountingSyncLog has no FK to SalesOrder, so nothing else objects.
      const lockedOrderId = await lockOrderForAccountingEnqueue(tx, {
        referenceType: params.referenceType,
        referenceId: params.referenceId,
      })
      // o3d-i0o6 r8 (Codex round 7, HIGH) — AND THE PINNED LEDGER IS STILL THE ACTIVE ONE, VERIFIED
      // UNDER THE LOCK THAT KEEPS IT SO.
      //
      // The facade asked this already, unlocked, several awaits ago; that answer could not survive to
      // here. This one takes the plugin-selection lock through `tx`, so it is held to the COMMIT that
      // makes the row below durable — there is no instant at which the selection can move between
      // the verdict and the insert. Nothing is written on a refusal: the transaction returns early
      // before the create, and the lock is released by the rollback.
      //
      // ORDER: sales-order row lock (just above) -> plugin selection -> follow-up scope. The same
      // three, in the same order, as the in-transaction enqueue in lib/accounting.ts; and no
      // plugin-selection writer holds a sales-order row, so neither pair can cycle.
      //
      // o3d-j625 r13 (Codex on the merged head, HIGH) — AND IT IS NO LONGER CONDITIONAL ON A PIN.
      //
      // This read used to be `if (params.pinnedLedger && !await …)`, so an UNPINNED call skipped the
      // fence entirely — the case with the LEAST evidence got the LEAST checking. The facade reads the
      // active connector before it routes here, and that read cannot survive to this insert: with Xero
      // deactivated in between, an unpinned call still wrote a Xero row and answered `queued: true`.
      // That answer CLEARS the outstanding refusal (r4), and the r12 identity rule then reads the row
      // as proof a posting was queued — while `/api/cron/accounting-sync` skips Xero before it looks at
      // any row, so the posting never happens. A debt discharged by a row nothing will process.
      //
      // EVERY row this queue writes is a Xero row, whoever asked for it, so Xero being the serviced
      // ledger at COMMIT is a precondition of the write and not a favour to a pinned caller. The pin
      // still decides what the refusal is CALLED (`pinnedLedgerRetired` reports the same refusal for
      // both, and the facade's own report names the chart where there is no pin); it no longer decides
      // whether the question is asked.
      if (!await pinnedLedgerIsServicedUnderLock(tx, 'xero')) {
        pinnedLedgerRetired = true
        return
      }
      // o3d-0m56: and the accounting scope lock, so this enqueue cannot land between the manual
      // retry's sibling snapshot and its reset. Taken AFTER the order lock, the same order every
      // other enqueue writer takes them in, so the pair cannot deadlock.
      await lockFollowUpScope(tx, {
        connector: 'xero',
        type: params.type,
        referenceType: params.referenceType,
        referenceId: params.referenceId,
      })
      if (lockedOrderId === null) {
        console.warn(
          `[accounting-queue] skipping ${params.type} for deleted ${params.referenceType} ${params.referenceId}`,
        )
        deletedOrder = true
        return
      }

      // o3d-y14: the lock above serialises the INSERT, not the CONSTRUCTION of `payload`. A
      // producer can read the order's discount, be overtaken here by the coupon backfill (which
      // corrects the column under this same lock, having correctly counted zero queue rows), and
      // then insert a payload built from the superseded amount. Refusing a stale snapshot is what
      // makes the backfill's locked count mean what it claims. A missing invoice is recoverable by
      // re-queueing; a posted one that disagrees with the order is not.
      if (typeof lockedOrderId === 'string') {
        staleDiscount = await findStaleOrderLevelDiscount(tx, {
          type: params.type,
          referenceType: params.referenceType,
          orderId: lockedOrderId,
          payload,
        })
        if (staleDiscount) return
      }

      // o3d-f709 (Codex round 2 HIGH 2) - THE PRIOR-ATTEMPT READ AND ITS CLASSIFICATION LIVE HERE, UNDER
      // THE SCOPE LOCK, IMMEDIATELY BEFORE THE INSERT. They used to run on the pooled client BEFORE this
      // transaction opened, so under contention one enqueue could read "no prior attempt" while another
      // created one that then became FAILED or settled NOT_POSTED - leaving the partial unique index - and
      // the first would insert beside it without ever re-classifying. Taken after `lockFollowUpScope`,
      // no competing enqueue for this scope can be between its own read and insert, and any transition
      // another committed first is visible. (Same ordering as `queueAccountingSyncTx` in lib/accounting.ts.)
      if (params.idempotencyKey) {
        // o3d-d0pd: EVERY prior attempt for this key, in ANY status - not just the live ones. See
        // prior-posting-evidence.ts.
        const priorAttempts = await tx.accountingSyncLog.findMany({
          where: priorAttemptsWhere({ ...params, connector: 'xero', idempotencyKey: params.idempotencyKey }),
          select: PRIOR_ATTEMPT_SELECT,
        })
        const verdict = classifyPriorAttempts(priorAttempts)
        if (verdict.kind === 'held_shadow') priorShadowSyncLogId = verdict.syncLogId
        else if (verdict.kind !== 'none') {
          // Nothing is written: the answer is given after the transaction, where the logging is
          // best-effort exactly as it was.
          priorVerdict = verdict
          // A refund's credit note refused over a dead attempt gets an inbox row (below, outside this transaction).
          creditNoteBlocker = refundCreditNoteBlocker(priorAttempts)
          return
        }
      }

      let created: Awaited<ReturnType<typeof createAccountingSyncLogRow>>
      try {
      created = await createAccountingSyncLogRow(tx, {
          connector: 'xero',
          type: params.type,
          status: 'PENDING',
          referenceType: params.referenceType,
          referenceId: params.referenceId,
          payload: payload as never,
          // o3d-dzip: the DURABLE half of the same origin record, minted from the stamp in the
          // payload this statement is writing. Retention compacts the payload to `{}` and keeps the
          // external id, so a stamp that lives only in the payload is missing from exactly the rows
          // whose tenant is least knowable. Minted here and nowhere else — see
          // mintAccountingConnectionProvenanceColumn for why this is not a back-fill.
          connectionProvenance: mintAccountingConnectionProvenanceColumn(payload),
          // o3d-0m56 r10: created INSIDE attempt-stamping custody. That is what later lets a revival
          // read this row's unset `remoteAttemptedAt` as proof no remote call ever left it — see
          // money-attempt-provenance.ts. A row created without it is never recycled again.
          ...stampingCustodyOnCreate(),
        }, priorShadowSyncLogId || parallelDraft ? { ...(priorShadowSyncLogId ? { priorShadowSyncLogId } : {}), ...(parallelDraft ? { parallelDraftSwitchOn: true, ...(draftShadowPayload ? { draftShadowPayload } : {}) } : {}) } : undefined)
      } catch (error) {
        // Thrown before anything is written: the transaction is intact and commits as a no-op.
        if (!(error instanceof HeldShadowOccupiedError)) throw error
        priorVerdict = { kind: 'held_shadow', syncLogId: error.priorShadowSyncLogId }
        return
      }
      // o3d-j625 r18 (Codex round 17, HIGH 1): the two suppressions are no longer one answer. A completed
      // hand posting is a counterpart in the ledger; a live CLAIM is an operator typing one, so the posting is
      // still owed and — on a reused posting key — what was declined may be a LATER edit than the one being
      // posted. The primitive has recorded the postponement; this reports it as NOT queued, which is what makes
      // the caller record the debt rather than settle it.
      if (created.suppressed !== null) {
        if (created.suppressed === 'handled_by_hand') handledByHand = true
        else handPostDeferred = true
        return
      }
      // The producer-side hold said SHADOW: recorded, nothing queued (no outbox job, no accounting event).
      if (created.shadowed) {
        shadowed = true
        return
      }
      const log = created.row
      await scheduleXeroAccountingOutbox(tx, {
        accountingSyncLogId: log.id,
      })
      // A parallel-phase DRAFT is never copied into the accounting event log (readers of POSTED sales-invoice events would take it for the order's invoice).
      try {
        const baseCurrency = await getBaseCurrencyCode()
        if (!parallelDraft) await mirrorAccountingSyncLogToEvent(tx, {
          syncLogId: log.id,
          connector: 'xero',
          type: params.type,
          referenceType: params.referenceType,
          referenceId: params.referenceId,
          payload,
          currency: baseCurrency,
          status: 'PENDING',
        })
      } catch (mirrorError) {
        mirrorErrorMessage = `Xero sync entry ${log.id} was queued but accounting event mirroring failed: ${String(mirrorError)}`
      }
    })
    if (priorVerdict) {
      const verdict = priorVerdict as Exclude<ReturnType<typeof classifyPriorAttempts>, { kind: 'none' }>
      // ALREADY PRESENT IS QUEUED: a row for this posting is standing, so the GL counterpart exists.
      // A document with an id EXISTS. Nothing is written, and nothing needs to be.
      if (verdict.kind === 'live' || verdict.kind === 'posted') {
        // o3d-f709 / M11 (D2): suppressed on an operator's typed document id is still suppressed and is
        // REPORTED. Best-effort here, exactly as this file's own refusal log below is: this enqueue opens
        // no transaction of its own at this point, so a failed log costs nothing and must not turn a
        // correct suppression into a throw.
        if (verdict.asserted) {
          await logActivity({
            entityType: 'SYSTEM',
            action: 'accounting_enqueue_suppressed_by_operator_assertion',
            tag: 'accounting',
            level: 'WARNING',
            description: describeAssertedPriorAttempt({
              ...params,
              syncLogId: verdict.syncLogId,
              ...(verdict.externalTransactionId ? { externalTransactionId: verdict.externalTransactionId } : {}),
            }),
            metadata: {
              connector: 'xero', type: params.type, referenceType: params.referenceType,
              referenceId: params.referenceId, assertingSyncLogId: verdict.syncLogId,
            },
          }).catch(() => { /* logging must never turn a suppression into a throw */ })
        }
        return verdict.kind === 'live' ? { queued: true } : { queued: true, reason: 'already-queued' }
      }
      // C1 / D1: an operator settled a prior attempt NOT_POSTED. REFUSED, not decided - the posting is
      // still owed; the operator hand-posts and marks it handled.
      if (verdict.kind === 'blocked') {
        await logActivity({
          entityType: 'SYSTEM',
          action: 'accounting_enqueue_refused_asserted_not_posted',
          tag: 'accounting',
          level: 'WARNING',
          description: describeBlockedPriorAttempt({ ...params, syncLogId: verdict.syncLogId }),
          metadata: {
            connector: 'xero', type: params.type, referenceType: params.referenceType,
            referenceId: params.referenceId, blockingSyncLogId: verdict.syncLogId,
          },
        }).catch(() => { /* logging must never turn a refusal into a throw */ })
        if (creditNoteBlocker) await recordRefundCreditNoteRefusal(db as unknown as PostingRefusalClient, accountingPostingKey(params), creditNoteBlocker)
        return { queued: false, reason: 'refused' }
      }
      // A shadow holds this posting and the hold no longer shadows it: REFUSED, nothing sent. The incumbent owns the posting.
      if (verdict.kind === 'held_shadow') {
        await logActivity({
          entityType: 'SYSTEM',
          action: 'accounting_enqueue_refused_held_shadow',
          tag: 'accounting',
          level: 'WARNING',
          description: describeHeldShadowOccupied({ ...params, syncLogId: verdict.syncLogId }),
          metadata: {
            connector: 'xero', type: params.type, referenceType: params.referenceType,
            referenceId: params.referenceId, blockingSyncLogId: verdict.syncLogId,
          },
        }).catch(() => { /* logging must never turn a refusal into a throw */ })
        // An inbox row for the operator to hand-post against and mark handled (one per posting key).
        const heldRow = await recordHeldShadowRefusal(db as unknown as PostingRefusalClient, accountingPostingKey(params), verdict.syncLogId)
        // heldShadow: a site that reports this refusal keeps the row written above (its remedy and reason) instead of overwriting it, but only when that row was
        // actually written; otherwise the site writes its own, as before.
        return heldRow?.recorded ? { queued: false, reason: 'refused', heldShadow: true } : { queued: false, reason: 'refused' }
      }
      // REFUSED, not decided: a failed attempt that may have landed. The posting is still owed and the
      // caller must not read this as success.
      if (verdict.kind === 'unresolved') {
        const description = describeUnresolvedPriorAttempt({ ...params, syncLogId: verdict.syncLogId })
        await logActivity({
          entityType: 'SYSTEM',
          action: 'accounting_enqueue_refused_unresolved_attempt',
          tag: 'accounting',
          level: 'WARNING',
          description,
          metadata: {
            connector: 'xero', type: params.type, referenceType: params.referenceType,
            referenceId: params.referenceId, blockingSyncLogId: verdict.syncLogId,
          },
        }).catch(() => { /* logging must never turn a refusal into a throw */ })
        if (creditNoteBlocker) await recordRefundCreditNoteRefusal(db as unknown as PostingRefusalClient, accountingPostingKey(params), creditNoteBlocker)
        return { queued: false, reason: 'refused' }
      }

    }
    if (staleDiscount) await logStaleOrderDiscountEnqueue('xero', params, staleDiscount)
    if (mirrorErrorMessage) {
      await logActivity({
        entityType: 'SYSTEM',
        action: 'accounting_event_mirror_error',
        tag: 'sync',
        level: 'WARNING',
        description: mirrorErrorMessage,
      })
    }
    // NONE of these is a decision that nothing will post: the order went away under this enqueue, the
    // payload it was built from had been superseded, or the ledger it was pinned to is no longer the
    // one being serviced. The posting is still owed in every case — `refused`, never
    // `not-configured`, which is the one no-op allowed to settle an obligation.
    if (deletedOrder || staleDiscount || pinnedLedgerRetired) return { queued: false, reason: 'refused' }
    // Not owed: the ledger has it, by hand. `queued: true` in the sense every caller reads — a counterpart
    // exists — with the reason saying it was not IMS that put it there.
    if (handledByHand) return { queued: true, reason: 'handled-by-hand' }
    // OWED, not settled: nothing is in the ledger yet and IMS wrote no row. See the r18 note above.
    if (handPostDeferred) return { queued: false, reason: 'hand-post-deferred' }
    // Recorded as a shadow, NOT queued: nothing is on the queue, and IMS owes the ledger nothing here (see 'shadowed'
    // on ConnectorEnqueueOutcome). `queued: false` so that no caller can read it as a posting that will be sent, and
    // `postingIsOwed` still answers false for it.
    if (shadowed) return { queued: false, reason: 'shadowed' }
    return { queued: true }
  } catch (error) {
    // A concurrent insert already queued this posting, so the counterpart exists — already present.
    //
    // o3d-d0pd: read through `isIdempotencyKeyIndexCollision`, not `String(error).includes(...)`. The
    // driver adapter this build uses reports a P2002 as a COLUMN LIST and puts the index name nowhere
    // the string form can see it (o3d-5od), so the old condition was never once true and an ordinary
    // race threw a raw P2002 out of the enqueue instead.
    if (params.idempotencyKey && isIdempotencyKeyIndexCollision(error)) {
      return { queued: true, reason: 'already-queued' }
    }
    throw error
  }
}
