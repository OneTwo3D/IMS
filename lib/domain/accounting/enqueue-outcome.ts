import type { ActivityEntityType } from '@/app/generated/prisma/client'
import { withHandPostSafety } from '@/lib/domain/accounting/hand-post-instruction'
import { logActivity } from '@/lib/activity-log'
import {
  clearAccountingPostingRefusal,
  recordAccountingPostingRefusal,
  type PostingRefusalClient,
  type PostingRefusalKey,
} from '@/lib/domain/accounting/posting-refusal-inbox'
import type { PostingRefusalKind } from '@/lib/domain/accounting/posting-refusal-kinds'

/**
 * o3d-j625 r3 (Codex HIGH 1, MEDIUM) — A REFUSAL ON A PATH THAT DISCARDS THE RESULT IS A SILENT
 * NON-POSTING.
 *
 * r2 gave the enqueues a way to say `refused` — "this particular call declined and the posting is
 * still owed" — and then left the result on the floor at most of the sites that can now receive it. A
 * census of the 26 production enqueue call sites found 13 that discarded the return value entirely and
 * 10 more that read only its truthiness, and the consequences are not uniformly harmless:
 *
 *   lib/cost-layers.ts        recorded the COGS SUBLEDGER movement and returned `true`, so its caller
 *                             removed the delta from the compensating landed-cost COGS journal. THE GL
 *                             RECEIVED NEITHER POSTING WHILE THE SUBLEDGER CLAIMED IT DID. That is the
 *                             worst outcome in the issue: the two ledgers disagree and nothing says so.
 *   accounting-fx-revaluation `reversed += 1` / `revalued += 1` after a refusal, so the run reported a
 *                             reversal that never happened and a later run's "already revalued" read
 *                             agreed with it.
 *   everything else           committed a receipt / return / bill / cancellation / manufacturing order
 *                             and reported `{ success: true }` with nothing queued and no warning.
 *
 * WHAT "HANDLING IT" MEANS HERE, and it is deliberately NOT "roll everything back". A retired chart
 * must not be able to stop a warehouse receiving stock or an operator saving a bill edit — that trades a
 * silent non-posting for a denial of service on the core workflow, which is a worse failure and a
 * harder one to notice. So the rule applied across the sweep is:
 *
 *   1. NEVER report success, settle an obligation, increment a count, or remove a delta from a
 *      compensating journal on an enqueue that did not queue. Where a local write's only purpose was to
 *      mirror the GL posting (a subledger row), it does not happen either.
 *   2. Where the local state claimed by the same transaction would be a LIE without the posting —
 *      a bill marked PAID, a credit note marked POSTED — roll back. Those sites already do.
 *   3. Otherwise keep the local state and REPORT, at ERROR, naming what stands in IMS, what the ledger
 *      does not have, and what a human has to do. That is what this module is for.
 *
 * THE SHAPE OF THE REPORT IS SHARED so the 13 sites cannot drift into 13 different half-descriptions of
 * the same condition, which is how the `refused`/`not-configured` distinction ended up invisible at
 * every site that had its own wording.
 */

/**
 * The part of an enqueue outcome this module reads. Structural on purpose: both
 * `AccountingEnqueueOutcome` (the facade and the `WithOutcome` adapter) and a hand-built
 * `{ queued }` from the boolean in-transaction enqueue satisfy it, so a site that has only the boolean
 * can still report correctly instead of being excused for having less information.
 */
export type EnqueueOutcomeLike = {
  queued: boolean
  reason?: 'not-configured' | 'refused' | 'already-queued' | 'handled-by-hand' | 'hand-post-deferred' | 'shadowed'
  connector?: string | null
  /**
   * o3d-j625 r5 (review HIGH 1/2/3) — THE POSTING KEY, FROM THE ENQUEUE'S OWN PARAMS.
   *
   * r4 had every reporting site hand-write this beside the enqueue, and three of fourteen disagreed with
   * what the CLEAR matches: one row could never clear, one shared a key with a different posting (so a
   * successful cancellation resolved a reversal that was never written), and payments were keyed per
   * document where the obligation is per receipt. The enqueue now reports the key it derived, so a
   * reporting site cannot key its row on anything else.
   */
  posting?: { type: string; referenceType: string; referenceId: string; scope: string }
  /** The active connector as the refusal saw it (review L-7), not as a later report re-reads it. */
  activeConnector?: string | null
  /** True when the enqueue already wrote the outstanding row — this report then MERGES (review M-5). */
  refusalRecorded?: boolean
  /** True when the refusal is because a shadow occupies the posting: the enqueue's own inbox row is authoritative and this report must not overwrite it. */
  heldShadow?: boolean
}

/**
 * Is this posting STILL OWED?
 *
 * `queued: true`                 no — a sync row is durable (this call wrote it, or found one standing).
 * `queued: false, shadowed`    no - the producer-side hold said SHADOW: IMS recorded a shadow and created no outbox job
 *                                and no accounting event. IMS owes the ledger nothing for it in the current phase
 *                                (another writer owns the operation, or none does). NOT a statement that the document
 *                                is in the ledger, and NOT a queued posting either: it is its own state, so `queued`
 *                                is false and a site that mirrors a queued posting (a subledger row) or claims
 *                                "posted" must test `queued`, never `postingIsOwed`.
 * `queued: false, not-configured` no — there is no connector, or it does not post this type, so no GL
 *                                counterpart will ever exist and nothing is outstanding.
 * `queued: false, refused`       YES.
 * `queued: false, hand-post-deferred` YES (o3d-j625 r18) — an operator holds the hand-posting claim, so IMS
 *                                declined to queue it WHILE they are in the ledger. Nothing exists yet. This
 *                                needs no special case: it is not `not-configured`, so it reads as owed, and
 *                                that is what makes each reporting site record the debt round 17 found lost.
 * `queued: false`, no reason     YES, and that is the answer the boolean in-transaction enqueue gives.
 *                                A bare `false` cannot tell the two apart, so it is read the SAFE way:
 *                                treating an unknown as `not-configured` would settle an obligation on
 *                                a refusal, which is the exact mistake this module exists to stop. A
 *                                site that needs the distinction uses `queueAccountingSyncTxWithOutcome`.
 */
export function postingIsOwed(outcome: EnqueueOutcomeLike): boolean {
  if (outcome.queued) return false
  return outcome.reason !== 'not-configured' && outcome.reason !== 'shadowed'
}

/**
 * Did the producer-side hold record this posting as a SHADOW (nothing queued, nothing sent, nothing owed)?
 *
 * The one name for the third state, so a site that must tell "queued" from "shadowed" from "owed" does not compare
 * the reason string itself.
 */
export function isShadowedOutcome(outcome: { queued: boolean; reason?: string | null }): boolean {
  return !outcome.queued && outcome.reason === 'shadowed'
}

/**
 * Is the posting accounted for: either durably queued, or recorded as a shadow that IMS owes nothing for? True for the
 * outcomes that need no refusal debt and no rollback; it is NOT "a posting will be sent" (that is `queued`).
 */
export function enqueueNeedsNoFurtherAction(outcome: EnqueueOutcomeLike): boolean {
  return outcome.queued || isShadowedOutcome(outcome)
}

/** What the activity-log report says for a refusal over a shadow: the site's own "enter it by hand" text would misstate it (the incumbent most likely posted it). */
const HELD_SHADOW_REPORT_REMEDY = 'A shadow record shows another writer owned this work; whether that writer posted it is not known here. The exception inbox entry carries the remedy.'

/**
 * Report a posting that IMS owes the ledger and did not queue, next to the local state that stands
 * anyway.
 *
 * `committed` and `remedy` are REQUIRED, and that is the point of the function. An enqueue that
 * declined is only interesting because something else DID happen — the receipt is booked, the order is
 * complete, the delta is in a journal that is not going to be written — and a report that does not say
 * what stands is one an operator cannot act on. Making both mandatory means a new site cannot log a
 * bare "not queued" and consider the refusal handled.
 *
 * Never throws: it is the LAST thing a site does about a decline, and a failed audit write must not
 * turn a reported divergence into an unreported exception. It is `logActivity`, not
 * `logActivityPersisted`, deliberately — no caller here makes a decision on the strength of having
 * warned, so there is nothing for the stronger signal to change.
 */
export async function reportPostingNotQueued(params: {
  entityType: ActivityEntityType
  entityId?: string | null
  /** The activity-log action, e.g. `manufacturing_journal_not_queued`. */
  action: string
  /**
   * o3d-j625 r6 (review H4) — WHICH KIND OF SITE THIS IS (posting-refusal-kinds.ts). Required: it decides
   * whether the inbox row clears itself when the posting is queued or is closed by someone marking it handled.
   */
  kind: PostingRefusalKind
  /** The posting that is owed, as an operator would name it: "the COGS reversal for shipment X". */
  posting: string
  /** What IMS committed regardless, and therefore what the ledger now disagrees with. */
  committed: string
  /** What a human has to do. */
  remedy: string
  outcome: EnqueueOutcomeLike
  metadata?: Record<string, unknown>
  /**
   * o3d-j625 r6 (review M3) — THE CALLER'S TRANSACTION, for a site that reports from INSIDE one. The row is
   * then written through it (under a savepoint), so it rolls back with the change it is about: a batch
   * that later throws leaves no outstanding row for a stock movement that never existed. Omitted, the row
   * is written through the pool, which is right for a site that reports after its commit.
   */
  inTransaction?: {
    client: PostingRefusalClient
    withSavepoint: <T>(fn: () => Promise<T>) => Promise<T>
    /** Given by a caller that may run this again after a rollback: the activity entries are written through `client` too, as this user, so they are not doubled. */
    activity?: { userId: string | null }
  }
}): Promise<void> {
  const { inTransaction } = params
  const log: typeof logActivity = inTransaction?.activity
    ? async (entry) => {
      // Imported here: many test doubles of the activity log give `logActivity` alone.
      const { logActivityInTransaction } = await import('@/lib/activity-log')
      await logActivityInTransaction(inTransaction.client as unknown as Parameters<typeof logActivityInTransaction>[0], { ...entry, userId: inTransaction.activity!.userId })
    }
    : logActivity
  await log({
    entityType: params.entityType,
    entityId: params.entityId ?? null,
    action: params.action,
    tag: 'accounting',
    level: 'ERROR',
    description:
      `NOTHING WAS QUEUED for ${params.posting}, but ${params.committed}. The accounting connector was `
      + `not told, nothing retries this on its own, and the ledger and IMS now disagree. ${params.outcome.heldShadow === true ? HELD_SHADOW_REPORT_REMEDY : withHandPostSafety(params.remedy)}`,
    metadata: {
      ...params.metadata,
      enqueueQueued: params.outcome.queued,
      // `undefined` where the site only had the boolean — recorded as the absence it is rather than
      // guessed at, so a report cannot claim a reason the enqueue never gave.
      enqueueReason: params.outcome.reason ?? null,
      enqueueConnector: params.outcome.connector ?? null,
    },
  }).catch(() => { /* a report that cannot be written must not become the site's exception */ })
  // o3d-j625 r4: and the same thing, durably, where an operator will find it without going looking.
  //
  // o3d-j625 r5 — THE KEY IS THE ENQUEUE'S OWN (review HIGH 1/2/3). An outcome that carries no key came
  // from a double or from a path that never reached an enqueue; there is nothing honest to key a row on, so
  // none is written and the omission is reported rather than guessed at.
  const posting = params.outcome.posting
  if (!posting) {
    await log({
      entityType: params.entityType,
      entityId: params.entityId ?? null,
      action: 'accounting_posting_refusal_not_recorded',
      tag: 'accounting',
      level: 'ERROR',
      description:
        `The ${params.posting} was not queued and could not be recorded as outstanding work: the enqueue `
        + 'reported no posting key, so the exception inbox will not list it.',
      metadata: { ...params.metadata },
    }).catch(() => { /* nothing else to try */ })
    return
  }
  // A refusal over a SHADOW already has its inbox row, written by the enqueue with the held-shadow reason and remedy (check the accounting system first; the
  // incumbent most likely posted it). This site's generic "not in the ledger, enter it by hand" text would replace that remedy, and (pooled path) the reason
  // and count, so the report stays in the activity log only.
  if (params.outcome.heldShadow === true) return
  const client = params.inTransaction?.client ?? (await import('@/lib/db')).db as unknown as PostingRefusalClient
  await recordAccountingPostingRefusal(
    client,
    posting,
    {
      kind: params.kind,
      chartConnector: (params.metadata?.chartConnector as string | undefined) ?? null,
      // review L-7: the connector the REFUSAL saw, where the enqueue reported it. A read taken now would be
      // a different moment's answer.
      activeConnector: params.outcome.activeConnector ?? await activeAccountingConnectorForReport(),
      reason: params.outcome.reason ?? 'refused',
      committed: params.committed,
      remedy: params.remedy,
      detail: { enqueueConnector: params.outcome.connector ?? null, ...params.metadata },
    },
    // review M-5: where the facade already wrote this row, it wrote the SPECIFIC reason. Merging adds what
    // only this site knows (what stands in IMS, the remedy) without counting the refusal twice or degrading
    // its reason.
    //
    // o3d-j625 r9 — this flag is the enqueue's INTENT, not proof a row exists. Since the record may now
    // decline (a suppressed key, or a contended one inside a caller's transaction), `refusalRecorded` can be
    // true with no row to merge into. That is harmless and deliberately not threaded back: with no existing
    // row `recordAccountingPostingRefusal` takes its upsert's CREATE branch, which writes the whole record
    // regardless of `mergeOnly` — the merge shape only narrows an UPDATE. Nothing is lost, so the outcome is
    // not plumbed through three layers to change nothing.
    { mergeOnly: params.outcome.refusalRecorded === true, withSavepoint: params.inTransaction?.withSavepoint },
  )
}

/**
 * The connector active at the moment of the report — used only when the enqueue reported none.
 * Display-only (the inbox row's "active" column); never a routing input. Never throws, including when a
 * test double of `@/lib/accounting` does not provide the resolver.
 */
export async function activeAccountingConnectorForReport(): Promise<string | null> {
  try {
    const { getActiveAccountingConnectorInfo } = await import('@/lib/accounting')
    return (await getActiveAccountingConnectorInfo())?.id ?? null
  } catch {
    return null
  }
}


/**
 * o3d-j625 r28 (Codex round 27, HIGH 1) — SETTLE THE DEBT FOR A QUEUED ENQUEUE, AND BELIEVE THE ANSWER.
 *
 * The step the facade takes after a connector queue has committed. It exists as its own named function for
 * two reasons, and the second is the important one:
 *
 *  1. The clear and the outcome adjustment are ONE decision. r26 fixed the clear and left the outcome
 *     alone, and the gap between the two is the finding this function closes: a queue committed a PENDING
 *     row, an operator took the refusal for hand posting in the window before the clear (which CANCELS the
 *     provably-unsent row), the clear rightly declined — and the facade still answered `queued: true`. The
 *     sales-invoice-update caller then logged `sales_invoice_update_queued` for a posting with no row
 *     anywhere. Keeping both halves in one function means a future author cannot do one without the other.
 *
 *  2. A REAL CALLER CAN DRIVE IT. Rounds 17 and 27 were both found at a boundary: the code was right where
 *     it was read and wrong one layer out. A test that exercises the facade's post-queue logic through the
 *     actual consumer — `syncSalesInvoiceUpdate`, which chooses between "queued" and "owed" on the strength
 *     of this answer — is the test that would have caught this round, and it needs this step reachable
 *     without standing up a connector.
 *
 * `hand-post-deferred` is r18's existing reason, not a new one: "an operator holds the hand-posting claim,
 * so IMS declined to queue this WHILE they are in the ledger; nothing exists yet." After the claim cancelled
 * the row, nothing does. Every consumer already handles it — `postingIsOwed` reads it as owed and the
 * update-sync sites branch on it by name — so no caller meets an unfamiliar shape, which is the safer
 * direction than teaching twenty-odd sites a new word.
 *
 * The `switch` is exhaustive with a `never` default deliberately: a third way for the clear to decline is a
 * `tsc` error here rather than a silent fall-through to `queued: true`. That is the same device the
 * connector switch uses, and the one r18 used when `createAccountingSyncLogRow` began returning
 * `{ row, suppressed }`.
 */
export async function settleQueuedEnqueueAgainstHandPostClaim<T extends { queued: boolean; reason?: EnqueueOutcomeLike['reason'] }>(
  outcome: T,
  posting: PostingRefusalKey,
  client: PostingRefusalClient,
  options?: { withSavepoint?: <R>(fn: () => Promise<R>) => Promise<R> },
): Promise<T> {
  // A shadow is settled like a queue: IMS owes the ledger nothing for it, and the hand-post claim is read the same way.
  if (!outcome.queued && outcome.reason !== 'shadowed') return outcome
  const cleared = await clearAccountingPostingRefusal(client, posting, options)
  switch (cleared.outcome) {
    case 'cleared':
      return outcome
    case 'declined-hand-post-claim':
      return { ...outcome, queued: false, reason: 'hand-post-deferred' }
    case 'declined-hand-post-claim-not-recorded':
      /**
       * o3d-j625 r30 (Codex round 29, HIGH 1) — OWED, AND EXPLICITLY NOT POSTPONED.
       *
       * A live claim was read, so the queue's row has been cancelled and the posting is owed — but the
       * postponement did not commit, so `handPostDeferredCount` does not include this edit. It must therefore
       * NOT be answered `hand-post-deferred`: r18 made that reason mean "postponed AND counted", and
       * `HandPostDeferralUnrecordableError` exists precisely because a postponement nobody records is one of
       * the two ways round 17's edit was lost. Answering it here would re-tell that lie in the one case where
       * it is false.
       *
       * `refused` is the honest answer and needs no new vocabulary at the twenty-odd consumer sites: it is
       * owed (`postingIsOwed` reads it as owed), it is recorded as an outstanding row by whichever site
       * reports it, and no site anywhere treats it as a postponement that is being tracked for an operator.
       * The clear has already logged the condition at ERROR naming the holder.
       */
      return { ...outcome, queued: false, reason: 'refused' }
    default: {
      const unhandledClearOutcome: never = cleared
      return unhandledClearOutcome
    }
  }
}
