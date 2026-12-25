import { createHash } from 'node:crypto'
import { gateAccountingPayloadContact } from '@/lib/domain/erasure/contact-gate'
import { reportUnrecordedShadow } from '@/lib/domain/outbound-shadow/unrecorded'
import type { Prisma } from '@/app/generated/prisma/client'
import { lockOrderForRow, recomputeInvoicingStateForRow } from '@/lib/domain/sales/invoicing-state-sites'
import { accountingPostingKeyForRow } from '@/lib/accounting/posting-key'
import { withSavepoint } from '@/lib/db/savepoint'
import { RETIRED_TAX_CODE_REASON, RetiredTaxCodeInPayloadError, retiredTaxCodesInPayload } from '@/lib/tax/retired-tax-code-guard'
import { HELD_SHADOW_SETTLEMENT_BASIS } from '@/lib/domain/accounting/sync-row-settlement'
import { SHADOWED_OBLIGATION_WHERE } from '@/lib/domain/accounting/ledger-standing'
import { ownershipRowFor } from '@/lib/security/writer-ownership-map'
import { isParallelDraftPayload } from '@/lib/domain/accounting/parallel-draft-invoice'
import { destinationAndOperationForSyncType, payloadDateIsUnknown, xeroProducerSeamVerdict, xeroResolveObligationAt, type ObligationParentReader, type XeroSeamVerdict } from '@/lib/domain/accounting/xero-producer-seam'
import { attachShadowSyncLog, findShadowOfWork, recordOutboundShadow } from '@/lib/domain/outbound-shadow/record'
import { clearAccountingPostingRefusal, type PostingRefusalClient } from '@/lib/domain/accounting/posting-refusal-inbox'
import {
  HandPostDeferralUnrecordableError,
  lockPostingKey,
  readPostingSuppression,
  recordHandPostDeferral,
  reportSuppressedPosting,
  type PostingSuppressionClient,
} from '@/lib/domain/accounting/posting-suppression'

/**
 * o3d-j625 r6 (review H3) — THE ONE PLACE AN ACCOUNTING SYNC ROW IS CREATED, AND THEREFORE THE ONE PLACE A
 * REFUSED POSTING IS CLEARED.
 *
 * r5 cleared an outstanding refusal from the two facade enqueues only. Rows are also written by the
 * connector queues, the daily batches and — the finding — the follow-up enqueues in both sync processors.
 * The supplier-credit-note allocation sweep recorded a refusal "keyed exactly as the allocation's own
 * enqueue", and that enqueue is `enqueueFollowUpSyncLog`, which never cleared anything: a row that could
 * not clear, under inbox copy saying it would.
 *
 * So the clear moved to the write. Every `accountingSyncLog.create` in app/ and lib/ goes through this
 * function (tests/accounting/sync-log-row-primitive.test.ts fails on one that does not), and this function
 * clears the refusal whose key the new row carries — derived from the row's own fields by
 * `accountingPostingKeyForRow`, which equals the key the enqueue's params produce. Whatever path queues a
 * posting, its outstanding row clears, and a row that is unclearable by construction cannot recur.
 *
 * IN THE SAME CLIENT, UNDER A SAVEPOINT. The clear commits or rolls back with the row it is about (a clear
 * that survived a rolled-back create would mark the debt paid over a posting never written), and a failure
 * in it cannot abort the caller's transaction (25P02) — see posting-refusal-inbox.ts. On an autocommit
 * client the savepoint helper simply runs the statement.
 */
export type SyncLogRowClient = {
  accountingSyncLog: {
    create(args: { data: Prisma.AccountingSyncLogUncheckedCreateInput }): Promise<{ id: string }>
    /** Asked for a shadow ROW of the subject (the second half of subject-level occupancy). Optional only for structural test doubles. */
    findFirst?: (args: { where: Prisma.AccountingSyncLogWhereInput; select: { id: true } }) => Promise<{ id: string } | null>
  } & NonNullable<ObligationParentReader['accountingSyncLog']>
}

/** A payload flagged `dateUnknown` reached the enqueue with a verdict that would send it (live, or the hold not enforced). Never queued: today's date would re-date a posted ledger document. */
export class DateUnknownPayloadNotShadowedError extends Error {
  constructor(public readonly type: string, public readonly verdict: 'live' | 'legacy') {
    super(`The ${type} was refused: its document date is unknown (today's date stood in for it) and it would be SENT (${verdict}), which would re-date the posted document in the ledger. Nothing was queued. Only a recorded shadow may carry an unknown date.`)
    this.name = 'DateUnknownPayloadNotShadowedError'
  }
}

/**
 * The posting already has a shadow (the caller read it as a HELD_SHADOW prior attempt) and the producer seam would now SEND, not shadow:
 * a live row beside the shadow would double-post what the incumbent owns. Thrown BEFORE anything is written, so the caller's
 * transaction is intact; the two enqueues turn it into a refusal with nothing sent.
 */
/**
 * The sync types that CREATE a document, one per subject: a sales invoice (subject: the sales order), a bill (the purchase invoice), a sales and a
 * supplier credit note (the refund, the supplier credit note). A shadow of any content for the same subject and operation occupies it.
 */
export const SUBJECT_OCCUPIED_SYNC_TYPES: ReadonlySet<string> = new Set(['SALES_INVOICE', 'PURCHASE_INVOICE', 'CREDIT_NOTE', 'PURCHASE_CREDIT_NOTE'])

export class HeldShadowOccupiedError extends Error {
  constructor(public readonly priorShadowSyncLogId: string, public readonly verdict: 'live' | 'legacy') {
    super(`A shadow (sync row ${priorShadowSyncLogId}) already holds this posting and the hold no longer shadows it (${verdict}). Nothing was queued.`)
    this.name = 'HeldShadowOccupiedError'
  }
}

/**
 * ── o3d-j625 r18 (Codex round 17, HIGH 1) — THE ANSWER IS NO LONGER `T | null` ──
 *
 * r7 returned `null` for "marked handled — posted by hand", and r16 made the SAME `null` also mean "an
 * operator is posting it by hand right now", on the argument that the answer this function has to give is
 * identical: write nothing. Round 17 showed what that costs one level up. The four callers turn this answer
 * into an enqueue OUTCOME, and for a completed hand posting the right outcome is `{ queued: true }` — a
 * counterpart exists, stop retrying — while for a live claim it is the opposite: nothing exists, the posting
 * is still owed, and on a REUSED posting key the thing being postponed may be a DIFFERENT, LATER edit. One
 * `null` could not carry both, so every caller answered `handled-by-hand` and the later edit was lost with no
 * sync row, no refusal and no debt.
 *
 * So the two are told apart HERE, in a shape no caller can read as the row: `{ row, suppressed }`. A `if
 * (!created)` on the old return would have compiled and silently become always-false; this does not compile
 * at all until each site says what it means to do, which is the point of changing the shape rather than
 * adding a field.
 *
 *   { row, suppressed: null }                 written.
 *   { row: null, suppressed: 'handled_by_hand' }  a human already put it in the ledger. Nothing is owed.
 *   { row: null, suppressed: 'hand_post_claim' }  a human is in the ledger NOW. Still owed, and POSTPONED:
 *                                                 the postponement is recorded on the refusal row before
 *                                                 this returns, so the act that ends the claim can discharge
 *                                                 it. See recordHandPostDeferral.
 *
 * THROWS `PostingSuppressionUnreadableError` when whether it was marked handled cannot be READ (o3d-j625
 * r8), and `HandPostDeferralUnrecordableError` when a postponement cannot be RECORDED (r18). Both are a
 * third answer rather than a `row: null`: nothing is written, nothing is asserted, and the caller may retry.
 */
export type CreateAccountingSyncLogRowResult<T> =
  | { row: T; suppressed: null; shadowed?: undefined }
  | { row: null; suppressed: 'handled_by_hand' | 'hand_post_claim'; shadowed?: undefined }
  /**
   * THE PRODUCER-SIDE HOLD SAID SHADOW (lib/security/producer-disposition.ts): the posting is recorded as a shadow and
   * NOTHING IS QUEUED. `shadowed` is the CANCELLED shadow row that carries it (an existing one when the same work was
   * produced before). `row` is null on purpose: a caller that goes on to schedule an outbox job or mirror an event for
   * `row` does not compile, and every caller must say what a shadow means to it. A shadow has no outbox job, no
   * accounting event and no live claim on the posting.
   */
  | { row: null; suppressed: null; shadowed: T }

export async function createAccountingSyncLogRow<T extends { id: string }>(
  client: SyncLogRowClient,
  rawData: Prisma.AccountingSyncLogUncheckedCreateInput,
  options?: {
    /**
     * Wrap the INSERT itself in a savepoint — for a caller that expects a unique-index collision and handles
     * it (the in-transaction enqueue does). The clear always runs in its own.
     */
    createInSavepoint?: boolean
    /**
     * The caller's prior-attempt read found this HELD_SHADOW row. A repeat shadow is still recorded (the hold is on);
     * a verdict that would SEND throws {@link HeldShadowOccupiedError} before any write.
     */
    priorShadowSyncLogId?: string
    /**
     * Record this posting as a SHADOW whatever the seam says (a producer answer of live or legacy is replaced), with this operator sentence: the caller
     * holds evidence that the work belongs to the incumbent writer's era (a durable shadow record of the same batch family) and must not send it.
     */
    forceShadow?: { notice: string }
    /**
     * The caller built this posting as a parallel-phase DRAFT sales invoice with the admin switch ON (lib/domain/accounting/parallel-draft-invoice.ts). Only then may the
     * seam let a well-formed draft through although Xeroom owns the operation; a stamped payload without this is judged as an ordinary posting (a shadow).
     */
    parallelDraftSwitchOn?: boolean
    /**
     * REQUIRED with `parallelDraftSwitchOn` for a draft: the payload the REAL sales invoice would have carried (exactly what the switch-OFF path writes as its shadow, bookkeeping stamps
     * included), built by the enqueue before the draft was derived from it. The durable shadow record is written from THIS payload, so its digest is the digest the switch-OFF
     * shadow of the same work has (one record, not two, in the shadow counts). A draft enqueued without it, or whose record cannot be written, is NOT queued as a draft: it
     * falls back to the plain shadow path (the HELD_SHADOW row, which the subject-occupied check also reads) and the failure is reported.
     */
    draftShadowPayload?: Record<string, unknown>
  },
): Promise<CreateAccountingSyncLogRowResult<T>> {
  // THE ERASURE GATE ON THE CONTACT BLOCK, at the one place a sync row is written (see lib/domain/erasure/contact-gate.ts): an erased
  // order's row never carries the contact name or email, whatever the caller read before it got here.
  const data = await gateAccountingPayloadContact(client, rawData)
  const key = accountingPostingKeyForRow({
    type: String(data.type),
    referenceType: data.referenceType,
    referenceId: data.referenceId,
    payload: data.payload,
  })
  // o3d-j625 r7: the mark-handled suppression, read under the same per-key lock the mark takes.
  //
  // o3d-j625 r8 (Codex HIGH): and a read that CANNOT be made throws out of here, before the create —
  // deliberately not caught. r7 let an unreadable suppression mean "not suppressed", so a lookup that
  // failed after the posting was marked handled wrote a PENDING row for it and the connector posted it a
  // second time. The caller's transaction rolls back and the operation is retried; see the reasoning in
  // posting-suppression.ts, including why refusing just this enqueue was the worse of the two answers.
  await lockPostingKey(client as unknown as PostingSuppressionClient, key)
  const suppression = await readPostingSuppression(client as unknown as PostingSuppressionClient, key)
  if (suppression.suppressed) {
    /**
     * o3d-j625 r18 — A LIVE CLAIM IS RECORDED AS A POSTPONEMENT BEFORE THIS RETURNS, OR NOTHING IS RETURNED.
     *
     * The read above happened under this key's advisory lock, and so does this write, so `'no-claim'` here
     * means the claim was given back between them by a transaction that could not have been serialised with
     * this one (a client that cannot take the lock: a structural test double). The honest response is to
     * PROCEED — there is no claim, so there is nothing to postpone and the row should be written — never to
     * postpone against a claim nobody holds. `'unrecordable'` throws: an unrecorded postponement is
     * indistinguishable from the lost edit this round is about.
     */
    if (suppression.basis === 'hand_post_claim') {
      const recorded = await recordHandPostDeferral(client as unknown as PostingSuppressionClient, key, new Date())
      if (recorded === 'unrecordable') throw new HandPostDeferralUnrecordableError(key)
      if (recorded === 'recorded') {
        await reportSuppressedPosting(key, suppression)
        return { row: null, suppressed: 'hand_post_claim' }
      }
    } else {
      await reportSuppressedPosting(key, suppression)
      return { row: null, suppressed: 'handled_by_hand' }
    }
  }
  // THE RE-KEYED-AWAY TAX CODE GUARD (lib/tax/retired-tax-code-guard.ts): a payload built from a rate's old code, enqueued after a tax re-key retired it, is refused here under the shared lock.
  const retiredFindings = await retiredTaxCodesInPayload(client, { type: String(data.type), payload: data.payload })
  if (retiredFindings.length > 0) {
    const retiredCodes = retiredFindings.map((f) => f.code)
    const retiredReason = retiredFindings.some((f) => f.reason === RETIRED_TAX_CODE_REASON) ? RETIRED_TAX_CODE_REASON : retiredFindings[0]!.reason
    try {
      const [{ db }, { recordAccountingPostingRefusal }, { defaultPostingRefusalKind }] = await Promise.all([
        import('@/lib/db'), import('@/lib/domain/accounting/posting-refusal-inbox'), import('@/lib/domain/accounting/posting-refusal-kinds'),
      ])
      // Same shape as accounting.ts recordRefusalIfAsked: the enqueue does not know which SITE called it, so it records the posting's default kind.
      const given = {
        chartConnector: typeof data.connector === 'string' ? data.connector : null,
        activeConnector: typeof data.connector === 'string' ? data.connector : null,
        reason: retiredReason,
        committed: 'the document change that raised this posting is committed in IMS',
        remedy: 'The payload carried a tax code that a tax re-key retired. Nothing was queued; repeat the action (or re-send the document) so it is rebuilt from the current tax rates.',
        detail: { codes: retiredCodes },
      }
      const record = { ...given, kind: defaultPostingRefusalKind(key.type, key.referenceType) }
      await recordAccountingPostingRefusal(db as unknown as PostingRefusalClient, key, record)
    } catch { /* best effort: the throw below is the refusal; the inbox row is the operator's trail */ }
    throw new RetiredTaxCodeInPayloadError(retiredCodes, retiredReason)
  }
  // THE PRODUCER SEAM. After the suppression read on purpose: a posting marked handled by hand, or held by an operator's
  // claim, is answered above whatever the hold says, so a shadow can never discharge or postpone a claim.
  // A follow-up carries no date of its own: it takes the obligation of the row it was raised from (read in this same transaction).
  let verdict = xeroProducerSeamVerdict({
    connector: String(data.connector),
    type: String(data.type),
    payload: data.payload,
    ...(options?.parallelDraftSwitchOn === true ? { parallelDraftSwitchOn: true } : {}),
    obligationAt: await xeroResolveObligationAt(client, { type: String(data.type), payload: data.payload, connector: String(data.connector), referenceType: String(data.referenceType), referenceId: String(data.referenceId) }),
  })
  // Only a LIVE verdict is converted: a hold that is not enforced (legacy) is never turned into a shadow, and a shadow stays what the seam said.
  if (options?.forceShadow && verdict.kind === 'live') {
    verdict = {
      kind: 'shadow',
      destination: verdict.destination,
      operation: verdict.operation,
      // The REAL phase, cut-off and grant of the decision; only the reason says why this one is a shadow, and the owner is the one the operation had before.
      decision: { ...verdict.decision, disposition: 'SHADOW', reason: 'incumbent_era_record', owner: ownershipRowFor(verdict.destination, verdict.operation)?.owners.P1 ?? 'unknown' },
      notice: options.forceShadow.notice,
    }
  }
  // A payload that says its document date is unknown (today's date stands in for it) may only be RECORDED as a shadow: queued live, today's date would re-date a posted invoice in the ledger.
  // Refused whatever the writer map says, so a later ownership change cannot turn the flag into a send. Nothing is written; the caller's transaction rolls back.
  if (verdict.kind !== 'shadow' && payloadDateIsUnknown(data.payload)) throw new DateUnknownPayloadNotShadowedError(String(data.type), verdict.kind)
  if (verdict.kind !== 'shadow' && options?.priorShadowSyncLogId) throw new HeldShadowOccupiedError(options.priorShadowSyncLogId, verdict.kind)
  // THE DURABLE HALF, FOR EVERY CREATOR: when the seam would SEND, a recorded shadow of exactly this work occupies the posting, whether or not the caller
  // looked, and whether or not the shadow's sync row still exists. Covers the follow-up enqueue, which has its own live-row check and never read shadows.
  // EXCEPT the daily batches (subject DailyBatch): their shadows are a deliberate held state with their own rules (the rows a shadowed batch was built
  // from stay unconsumed and the batch is rebuilt when the hold lifts; the recreate verdict refuses over a stamped shadow batch), so they are not occupied here.
  // A client that cannot be asked THROWS inside findShadowOfWork: "could not ask" is never "none recorded". Only a test run (which sets
  // IMS_TEST_STRUCTURAL_DOUBLES in tests/no-outbound-network.cjs) may skip a structural double that has no `$queryRaw`; production never does.
  const canAsk = typeof (client as { $queryRaw?: unknown }).$queryRaw === 'function' || process.env.IMS_TEST_STRUCTURAL_DOUBLES !== '1'
  // A parallel-phase DRAFT does not meet a recorded shadow of the same order: the shadow records what IMS would have sent as the real invoice (a document Xeroom owns), the
  // draft is a different document under another key and another number, and refusing it would only leave inbox noise for every order shadowed before the switch went on.
  const isParallelDraftRow = options?.parallelDraftSwitchOn === true && String(data.type) === 'SALES_INVOICE' && isParallelDraftPayload(data.payload)
  if (verdict.kind !== 'shadow' && !isParallelDraftRow && String(data.connector) === 'xero' && String(data.referenceType) !== 'DailyBatch' && canAsk) {
    const target = destinationAndOperationForSyncType(String(data.type))
    const eventKey = (data.payload as { _idempotencyKey?: unknown } | null | undefined)?._idempotencyKey
    const found = await findShadowOfWork(client, {
      destination: target?.destination ?? 'xero',
      operations: target ? [target.operation] : [`unmapped:${String(data.type)}`],
      subjectType: String(data.referenceType),
      subjectId: String(data.referenceId),
      payload: { type: String(data.type), payload: data.payload },
      type: String(data.type),
      // A document-creating type has ONE document per subject: a shadow of any content for it occupies (the payload-hashed keys of an edited order are new
      // keys and new digests, so identity by content or key would walk past the shadow and post a second document once the hold stops shadowing).
      subjectLevel: SUBJECT_OCCUPIED_SYNC_TYPES.has(String(data.type)),
      ...(typeof eventKey === 'string' && eventKey !== '' ? { idempotencyKey: eventKey } : {}),
    })
    if (found) throw new HeldShadowOccupiedError(found.accountingSyncLogId ?? `(the sync row has expired; shadow record ${found.id})`, verdict.kind)
    // THE SAME SUBJECT QUESTION ON THE SYNC-ROW PATH. The durable record is best effort (a shadow whose record failed to write still leaves its HELD_SHADOW
    // row), so a document-creating type also asks the sync log for a shadow row of the subject: an edited document (a new payload-hashed key) must not walk
    // past a shadow whose durable record was never written. Fails closed like the durable read: a client that cannot be asked throws.
    if (SUBJECT_OCCUPIED_SYNC_TYPES.has(String(data.type))) {
      const findFirst = (client.accountingSyncLog as SyncLogRowClient['accountingSyncLog']).findFirst
      if (typeof findFirst !== 'function') {
        if (process.env.IMS_TEST_STRUCTURAL_DOUBLES !== '1') throw new Error('createAccountingSyncLogRow needs a client that can read accountingSyncLog to check a shadow of the subject')
      } else {
        const shadowRow = await findFirst.call(client.accountingSyncLog, {
          where: { AND: [SHADOWED_OBLIGATION_WHERE, { connector: 'xero', type: data.type as Prisma.AccountingSyncLogWhereInput['type'], referenceType: String(data.referenceType), referenceId: String(data.referenceId) }] },
          select: { id: true },
        })
        if (shadowRow) throw new HeldShadowOccupiedError(shadowRow.id, verdict.kind)
      }
    }
  }
  // A parallel-phase DRAFT is ADDITIVE to the shadow evidence: Xeroom may have invoiced this order, and that fact must outlive the draft row (retention removes/compacts it).
  // The record is written BEFORE the draft row and must succeed: without it the draft row is the only trace, and nothing reads a draft row as occupying the order. When it cannot
  // be written the posting degrades to the plain shadow path (what the switch OFF writes), so the evidence is never silently absent.
  // `shadowSource` is what a shadow (if one is written) is made from: the row as enqueued, or, after the fallback below, the real invoice payload.
  let shadowSource = data
  if (isParallelDraftRow) {
    // The real invoice payload goes through the SAME erasure gate as the row (same client, same order): the switch-OFF shadow of this work digests the gated payload, so this
    // digest must too (one record, not two), and the fallback HELD_SHADOW row below must never carry an erased contact's name or email.
    const realPayload = options?.draftShadowPayload
      ? ((await gateAccountingPayloadContact(client, { referenceType: String(data.referenceType), referenceId: String(data.referenceId), payload: options.draftShadowPayload })).payload as Record<string, unknown>)
      : undefined
    const recorded = realPayload ? await recordDraftShadowEvidence(client, data, realPayload) : false
    if (!recorded) {
      if (!realPayload) throw new Error('createAccountingSyncLogRow: a parallel-phase draft needs draftShadowPayload (the payload of the real invoice) to record its shadow evidence')
      const real = xeroProducerSeamVerdict({ connector: String(data.connector), type: String(data.type), payload: realPayload })
      if (real.kind !== 'shadow') throw new Error('createAccountingSyncLogRow: the real invoice payload of a parallel-phase draft is not a shadow; nothing was queued')
      shadowSource = { ...data, payload: realPayload as Prisma.InputJsonValue }
      verdict = real
    }
  }
  let rowData = data
  let shadow: PreparedShadow | null = null
  if (verdict.kind === 'shadow') {
    const prepared = await prepareShadow(client, shadowSource, verdict)
    // The same work was shadowed before and its row still stands: count the repeat, write nothing.
    if (prepared.existingSyncLogId) return { row: null, suppressed: null, shadowed: { id: prepared.existingSyncLogId } as T }
    shadow = prepared
    rowData = prepared.data
  }
  // THE ONE INSERT of an accounting sync row (tests/accounting/sync-log-row-primitive.test.ts holds this file to exactly one):
  // a live row, or the shadow row prepared above.
  // Canonical lock order: a sales invoice's order is locked before its row is written (see invoicing-state.ts).
  await lockOrderForRow(client, { type: String(data.type), referenceType: String(data.referenceType), referenceId: String(data.referenceId) })
  const create = () => client.accountingSyncLog.create({ data: rowData }) as Promise<T>
  const row = options?.createInSavepoint ? await withSavepoint(client, create) : await create()
  if (shadow) {
    await linkShadow(client, shadow.recordId, row.id)
    // A shadow discharges no refusal: it is not a posting, and an outstanding refusal still describes a debt IMS has not paid.
    return { row: null, suppressed: null, shadowed: row }
  }
  // A queued sales invoice is an invoice: the order's invoicing state follows the row, in the same client (and so the same transaction).
  await recomputeInvoicingStateForRow(client, { type: String(data.type), referenceType: String(data.referenceType), referenceId: String(data.referenceId) })
  await clearAccountingPostingRefusal(
    client as unknown as PostingRefusalClient,
    key,
    { withSavepoint: <R,>(fn: () => Promise<R>) => withSavepoint(client, fn) },
  )
  return { row, suppressed: null }
}

/**
 * The durable shadow record (outbound_shadow_writes) of the REAL sales invoice a parallel-phase draft stands beside. Written from `realPayload`, the payload the switch-OFF path would
 * have shadowed (bookkeeping stamps included: the digest keeps the nested underscore keys), so the digest, the decision and the summary are those of the switch-OFF shadow and the
 * same work counts once. Nothing is linked to a sync row: the record is subject-keyed evidence read by the order-delete guard, the number-correction count and the subject-occupied
 * check, and must not depend on the draft row surviving.
 *
 * Returns whether the evidence now stands: true when it was written (or the real payload would not be a shadow, so there is nothing to record), false when the write failed (reported;
 * the caller then degrades to the plain shadow path instead of queuing a draft with no evidence).
 */
export async function recordDraftShadowEvidence(client: SyncLogRowClient, data: Prisma.AccountingSyncLogUncheckedCreateInput, realPayload: Record<string, unknown>): Promise<boolean> {
  try {
    const verdict = xeroProducerSeamVerdict({ connector: String(data.connector), type: String(data.type), payload: realPayload })
    if (verdict.kind !== 'shadow') return true
    await withSavepoint(client, () => recordOutboundShadow(client, {
      destination: verdict.destination,
      operation: verdict.operation,
      subjectType: String(data.referenceType),
      subjectId: String(data.referenceId),
      payload: { type: String(data.type), payload: realPayload },
      summary: shadowSummary({ ...data, payload: realPayload as Prisma.InputJsonValue }),
      decision: verdict.decision,
    }))
    return true
  } catch (error) {
    reportUnrecordedShadow({ destination: 'xero', operation: 'sales-invoice-draft-shadow', subject: `${String(data.type)} ${String(data.referenceType)} ${String(data.referenceId)}`, error })
    return false
  }
}

type PreparedShadow = {
  /** The CANCELLED / HELD_SHADOW row to INSERT in place of the live one. */
  data: Prisma.AccountingSyncLogUncheckedCreateInput
  /** The `outbound_shadow_writes` row counting this work, or null when recording it failed. */
  recordId: string | null
  existingSyncLogId: string | null
}

/**
 * The shadow of a posting IMS would have queued: a CANCELLED row, basis HELD_SHADOW, no document id, created in
 * stamping custody with no remote attempt (so it reads SHADOW_NOT_SENT_BY_IMS, ledger-standing.ts row 5a: not sent by IMS, and NOT proof of absence), carrying
 * the single-sourced operator sentence as its error message; plus the `outbound_shadow_writes` row that counts repeats.
 *
 * REPEATS DO NOT MAKE ROWS. The shadow table's unique key (destination, operation, subject, payload digest) decides:
 * the same work produced again, which the recreate sweeps and a retried action do every tick while the hold is on,
 * counts an occurrence and names the sync-log row that already carries it. If that row has been deleted by
 * retention, a new one is written and the shadow points at it.
 *
 * A shadow write that FAILS is lost evidence, never lost work: it is rolled back to its savepoint and the sync-log row
 * (the durable shadow) is still written, so the caller's transaction is never aborted by the record-keeping. The only
 * thing lost is the dedupe for that one call.
 */
async function prepareShadow(
  client: SyncLogRowClient,
  data: Prisma.AccountingSyncLogUncheckedCreateInput,
  verdict: Extract<XeroSeamVerdict, { kind: 'shadow' }>,
): Promise<PreparedShadow> {
  let recorded: Awaited<ReturnType<typeof recordOutboundShadow>> | null = null
  try {
    recorded = await withSavepoint(client, () => recordOutboundShadow(client, {
      destination: verdict.destination,
      operation: verdict.operation,
      subjectType: String(data.referenceType),
      subjectId: String(data.referenceId),
      payload: { type: String(data.type), payload: data.payload },
      summary: shadowSummary(data),
      decision: verdict.decision,
    }))
  } catch (error) {
    reportUnrecordedShadow({ destination: verdict.destination, operation: verdict.operation, subject: `${String(data.type)} ${String(data.referenceType)} ${String(data.referenceId)}`, error })
  }
  return {
    data: {
      ...data,
      status: 'CANCELLED',
      settlementBasis: HELD_SHADOW_SETTLEMENT_BASIS,
      abandonedBeforeRemoteCall: true,
      externalTransactionId: null,
      errorMessage: verdict.notice,
    },
    recordId: recorded?.id ?? null,
    existingSyncLogId: recorded?.accountingSyncLogId ?? null,
  }
}

/**
 * The non-secret summary stored with a shadow. An invoice payment's subject is its ORDER, so the payment id is added: without it nothing
 * can say which payment of the order was shadowed once the sync row has expired (the payload itself is stored only as a digest).
 */
export function shadowSummary(data: Prisma.AccountingSyncLogUncheckedCreateInput): Record<string, string> {
  const summary: Record<string, string> = { type: String(data.type), connector: String(data.connector) }
  // The event identity the payload digest does not carry (the digest drops every underscore-prefixed key, the idempotency key included).
  const key = (data.payload as { _idempotencyKey?: unknown } | null | undefined)?._idempotencyKey
  if (typeof key === 'string' && key !== '') summary.keyDigest = createHash('sha256').update(key).digest('hex')
  if (data.type === 'INVOICE_PAYMENT') {
    const payload = data.payload as { paymentId?: unknown } | null | undefined
    if (typeof payload?.paymentId === 'string' && payload.paymentId !== '') summary.paymentId = payload.paymentId
  }
  return summary
}

async function linkShadow(client: SyncLogRowClient, recordId: string | null, syncLogId: string): Promise<void> {
  if (recordId === null) return
  try {
    await withSavepoint(client, () => attachShadowSyncLog(client, recordId, syncLogId))
  } catch (error) {
    reportUnrecordedShadow({ destination: 'xero', operation: 'link-shadow', subject: `shadow ${recordId} to sync row ${syncLogId}`, error })
  }
}
