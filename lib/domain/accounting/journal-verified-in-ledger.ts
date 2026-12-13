import { Prisma } from '@/app/generated/prisma/client'
import { logActivityInTransaction } from '@/lib/activity-log'
import { isUniqueConstraintViolation } from '@/lib/db/prisma-unique-violation'
import { lockFollowUpScope } from '@/lib/domain/accounting/followup-scope-lock'
import { updateMirroredAccountingEventStatus } from '@/lib/domain/accounting/accounting-event-mirror'
import { JOURNAL_PAYLOAD_SYNC_TYPES, payloadLinesLegible, readAccountNets } from '@/lib/domain/accounting/journal-account-nets'
import { LEDGER_STANDING_SELECT, ledgerStanding, workSlotStanding } from '@/lib/domain/accounting/ledger-standing'
import {
  OPERATOR_ASSERTION_SETTLEMENT_BASIS,
  OPERATOR_CONFIRMED_SETTLEMENT_BASIS,
  settlementMirrorGuard,
} from '@/lib/domain/accounting/sync-row-settlement'
import { STALE_PROCESSING_MS } from '@/lib/domain/accounting/cancel-order-invoice-sync'
import type { db } from '@/lib/db'

/**
 * THE AUDITED "VERIFIED IN LEDGER" ACTION FOR A JOURNAL IMS CANNOT PROVE FOR ITSELF.
 *
 * Three stuck states had no resolving route, and all three are one question: "did this journal reach the ledger, for this amount?"
 *
 *   1. A refund withheld its Allocated Inventory reversal because the Group A2 / reversal journal it depends on rests on an operator's
 *      assertion (a typed document id, `ledgerStanding` ASSERTED_POSTED): an assertion never proves an AMOUNT, and on a FULL refund no
 *      later refund resolves it.
 *   2. A refund's own earlier reversal sits PENDING / PROCESSING / FAILED on a RETIRED connector: the refund's discharge reads it as
 *      unsettled for ever, and per-row settlement records the same OPERATOR_ASSERTION (still ASSERTED_POSTED) - or cannot touch a
 *      PENDING row at all.
 *   3. (Folded in) an UNEARNED_REV_REVERSAL already confirmed once (AccountingJournalConfirmation) which still reads as asserted.
 *
 * The action: a person with the `sync` permission and a freshly verified session opens the journal in the ledger, reads the amount it
 * carries (and the document number) and enters them. IMS refuses unless the amount equals the journal's total debit as IMS queued it.
 * One compare-and-swap then moves the sync row to settlementBasis OPERATOR_CONFIRMED (ledger-standing row 3b: CONFIRMED_POSTED, a
 * distinct basis, NOT the plain OPERATOR_ASSERTION), and an AccountingJournalConfirmation row (kind LEDGER_VERIFIED) plus a WARNING
 * ActivityLog row record who, when, what amount and which document. Nothing is inferred: no code path writes the basis except this one,
 * and every other reader that meets it on any other shape reads UNKNOWN (fail closed).
 *
 * FAIL-CLOSED RULES (each has a test):
 *   - BOUND TO THE ROW. The caller names the row's id AND the state it was shown (status, attempt revision, document id, basis). Any
 *     difference is refused (STALE_ROW); the write itself is a compare-and-swap on the same four columns under the follow-up scope lock.
 *   - IDEMPOTENT. A row already OPERATOR_CONFIRMED answers success and writes nothing (no second confirmation, no second release).
 *   - ONLY THESE SHAPES. (a) SYNCED + OPERATOR_ASSERTION + a document id; (b) an unfinished row (PENDING / PROCESSING / FAILED, no id, no
 *     basis) whose connector is RETIRED - not the active connector AND its sync toggle off (`isAccountingConnectorRetired`), the same
 *     precondition per-row settlement adopts a stranded row on; the operator must then supply the document number, which becomes the
 *     row's id. On the ACTIVE connector such a row is retried, not confirmed. Anything else (CANCELLED, a connector-confirmed row, another
 *     basis) is refused.
 *   - ONLY JOURNAL TYPES (JOURNAL_PAYLOAD_SYNC_TYPES): their amount is the payload's own lines, so the stated figure can be checked. Payments,
 *     invoices and credit notes are refused: other readers fail closed on OPERATOR_ASSERTION for them and know nothing of this basis.
 *   - A MISMATCH names no figure (echoing IMS's would let an operator who never opened the ledger read it back).
 *
 * RESIDUAL LIMITS, stated: it is still a person's word - IMS reads no document - so the standing is "checked on the record", not a connector
 * confirmation; and the mirrored AccountingEvent of an already-SYNCED asserted row keeps its OPERATOR_ASSERTION post basis (its lines are
 * not rebuilt from an operator's word).
 */
export const LEDGER_VERIFIED_KIND = 'LEDGER_VERIFIED'

/**
 * ON THE DOCUMENT NUMBER OF AN UNFINISHED ENTRY ON A RETIRED CONNECTOR: it is what the operator typed from the ledger, stored as the row's
 * `externalTransactionId` (a CONFIRMED_POSTED standing needs one) and ALSO in the confirmation row's `documentNumber`, and the row's basis
 * OPERATOR_CONFIRMED is the marker that this id is operator-entered and may not be the connector's own identifier (for Xero a GUID). A
 * reader that would call the connector with a row's id (void, delete, ledger check) must treat an OPERATOR_CONFIRMED row's id as not addressable.
 * The mirrored event is written under the settlement guard, so its post basis is OPERATOR_ASSERTION (its body is the queued lines, never rebuilt
 * from an operator's word) while the sync row reads CONFIRMED_POSTED: the two are deliberately not the same claim - the sync row says "an
 * operator checked this amount", the mirror reserves CONFIRMED for lines the connector itself returned.
 */
/** The sync types this action may confirm: journals whose own lines carry the amount. */
export const VERIFIABLE_JOURNAL_TYPES: readonly string[] = JOURNAL_PAYLOAD_SYNC_TYPES

export type VerifyShape = 'ASSERTED_POSTED' | 'RETIRED_UNSETTLED' | 'ALREADY_CONFIRMED'

export type VerifyRefusalCode =
  | 'OBSERVED_REQUIRED'
  | 'ROW_MISSING'
  | 'NOT_A_JOURNAL'
  | 'NOT_CONFIRMABLE'
  | 'CONNECTOR_NOT_RETIRED'
  | 'STALE_ROW'
  | 'DOCUMENT_NUMBER_REQUIRED'
  | 'DOCUMENT_MISMATCH'
  | 'AMOUNT_INVALID'
  | 'AMOUNT_MISMATCH'
  | 'UNREADABLE'
  | 'SLOT_CONFLICT'

/** The row as the operator was shown it. Every field is required: an absent one would read as the permissive null. */
export type ObservedSyncRow = {
  status: string
  attemptRevision: number
  externalTransactionId: string | null
  settlementBasis: string | null
}

type ClassifiableRow = {
  type: string
  status: string
  externalTransactionId: string | null
  settlementBasis: string | null
  abandonedBeforeRemoteCall: boolean | null
  processingStartedAt?: Date | null
}

const UNFINISHED_STATUSES = ['PENDING', 'PROCESSING', 'FAILED']

function trimmedId(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

export function staleClaimCutoff(now: Date): Date {
  return new Date(now.getTime() - STALE_PROCESSING_MS)
}

function isStaleClaim(startedAt: Date | null | undefined, now: Date): boolean {
  return startedAt != null && startedAt.getTime() < staleClaimCutoff(now).getTime()
}

/** WHICH SHAPE THIS ROW IS, or why it may not be confirmed. Pure. */
export function classifyVerifiableRow(
  row: ClassifiableRow,
  connectorRetired: boolean,
  now: Date = new Date(),
): { ok: true; shape: VerifyShape } | { ok: false; code: VerifyRefusalCode; error: string } {
  if (!VERIFIABLE_JOURNAL_TYPES.includes(row.type)) {
    return { ok: false, code: 'NOT_A_JOURNAL', error: `${row.type} is not a journal whose amount IMS can check, so it cannot be confirmed here.` }
  }
  const hasId = trimmedId(row.externalTransactionId) !== ''
  if (row.settlementBasis === OPERATOR_CONFIRMED_SETTLEMENT_BASIS) {
    return ledgerStanding(row) === 'CONFIRMED_POSTED'
      ? { ok: true, shape: 'ALREADY_CONFIRMED' }
      : { ok: false, code: 'NOT_CONFIRMABLE', error: 'This row carries a confirmation basis but is not a posted journal; it is not a shape IMS writes, so it cannot be confirmed again.' }
  }
  // A settled-as-posted assertion: SYNCED is the only non-live status that holds the work slot (a CANCELLED cancelled-sale settlement reads ASSERTED_POSTED too and is not this shape).
  if (row.settlementBasis === OPERATOR_ASSERTION_SETTLEMENT_BASIS && hasId && ledgerStanding(row) === 'ASSERTED_POSTED' && workSlotStanding(row).slot === 'OCCUPIED') {
    return { ok: true, shape: 'ASSERTED_POSTED' }
  }
  if (UNFINISHED_STATUSES.includes(row.status) && row.settlementBasis === null && !hasId) {
    // A PROCESSING row is confirmable only once its claim is STALE: switching a connector's sync off does not stop a worker already inside its remote call,
    // so a live claim may still post, and an operator who hand-posted the journal would leave two in the ledger.
    if (row.status === 'PROCESSING' && !isStaleClaim(row.processingStartedAt, now)) {
      return { ok: false, code: 'NOT_CONFIRMABLE', error: 'A worker claimed this entry recently and may still be sending it, so it cannot be confirmed yet. Confirm it once the claim has gone stale (about 15 minutes after it started) and reload the page.' }
    }
    return connectorRetired
      ? { ok: true, shape: 'RETIRED_UNSETTLED' }
      : {
          ok: false,
          code: 'CONNECTOR_NOT_RETIRED',
          error: 'This entry is unfinished work on a connector that can still claim it (it is the active connector, or its sync switch is still on), so confirming it by hand could let that connector post it a second time. It is refused: the entry is retried from the sync page, and the sync switch of a retired connector has to be off first.',
        }
  }
  return {
    ok: false,
    code: 'NOT_CONFIRMABLE',
    error: 'Only a journal an operator settled as posted, or an unfinished journal on a retired connector, can be confirmed here.',
  }
}

/** The journal's total debit as IMS queued it: its own lines while legible, else the preserved per-account summary. Null when neither is readable. */
export function journalTotalDebit(row: { payload: unknown; payloadAccountNets?: unknown }): number | null {
  if (payloadLinesLegible(row.payload)) {
    const lines = (row.payload as { lines: unknown[] }).lines
    let total = 0
    for (const line of lines) {
      if (line === null || typeof line !== 'object' || Array.isArray(line)) return null
      const debit = Number((line as { debit?: unknown }).debit ?? 0)
      if (!Number.isFinite(debit)) return null
      total += debit
    }
    return round2(total)
  }
  const nets = readAccountNets(row.payloadAccountNets)
  if (!nets) return null
  return round2(Object.values(nets.accounts).reduce((sum, account) => sum + Math.max(0, account.debit), 0))
}

export type ConfirmVerifiedDeps = {
  client: typeof db
  /** Whether nothing can claim rows on this connector any more (`isAccountingConnectorRetired`). */
  connectorRetired: (connector: string) => Promise<boolean>
  now?: () => Date
}

export type ConfirmVerifiedInput = {
  syncLogId: string
  observed: ObservedSyncRow | null | undefined
  amount: number | string
  documentNumber?: string | null
  note?: string | null
  userId: string
  userLabel: string
}

export type ConfirmVerifiedResult =
  | {
      ok: true
      shape: VerifyShape
      alreadyConfirmed: boolean
      type: string
      referenceType: string
      referenceId: string
      connector: string
      mirror: 'updated' | 'not_updated' | 'not_applicable'
    }
  | { ok: false; code: VerifyRefusalCode; error: string }

function sameObserved(row: ObservedSyncRow & { id?: string }, observed: ObservedSyncRow): boolean {
  return row.status === observed.status
    && row.attemptRevision === observed.attemptRevision
    && trimmedId(row.externalTransactionId) === trimmedId(observed.externalTransactionId)
    && (row.settlementBasis ?? null) === (observed.settlementBasis ?? null)
}

export async function confirmJournalVerifiedInLedger(input: ConfirmVerifiedInput, deps: ConfirmVerifiedDeps): Promise<ConfirmVerifiedResult> {
  const { client } = deps
  const observed = input.observed
  if (!observed || typeof observed.status !== 'string' || typeof observed.attemptRevision !== 'number') {
    return { ok: false, code: 'OBSERVED_REQUIRED', error: 'The page did not say which state of the entry you were looking at, so nothing was confirmed. Reload the sync page.' }
  }
  const stated = typeof input.amount === 'number' ? input.amount : Number(String(input.amount).trim())
  if (String(input.amount).trim() === '' || !Number.isFinite(stated) || stated < 0) {
    return { ok: false, code: 'AMOUNT_INVALID', error: 'The amount must be a number: the amount the journal carries in the ledger.' }
  }
  const row = await client.accountingSyncLog.findUnique({
    where: { id: input.syncLogId },
    select: {
      id: true, connector: true, type: true, referenceType: true, referenceId: true, attemptRevision: true, processingStartedAt: true,
      payload: true, payloadAccountNets: true, ...LEDGER_STANDING_SELECT,
    },
  })
  if (!row) return { ok: false, code: 'ROW_MISSING', error: 'That sync entry no longer exists. Reload the sync page.' }

  const now = (deps.now ?? (() => new Date()))()
  const retired = await deps.connectorRetired(row.connector)
  const shape = classifyVerifiableRow(row, retired, now)
  if (!shape.ok) return shape
  const base = { type: row.type, referenceType: row.referenceType, referenceId: row.referenceId, connector: row.connector }
  // IDEMPOTENT: a journal already confirmed is a success that writes nothing (a double click, a lost response, a second operator).
  if (shape.shape === 'ALREADY_CONFIRMED') return { ok: true, shape: 'ALREADY_CONFIRMED', alreadyConfirmed: true, mirror: 'not_applicable', ...base }

  // BOUND TO WHAT WAS SHOWN: the row must still be the one the operator looked at.
  if (!sameObserved(row, observed)) {
    return { ok: false, code: 'STALE_ROW', error: 'This entry changed after it was shown to you (its status, attempt, document or basis moved), so nothing was confirmed. Reload the sync page and check it again.' }
  }

  const documentNumber = (input.documentNumber ?? '').trim()
  if (shape.shape === 'RETIRED_UNSETTLED' && documentNumber === '') {
    return { ok: false, code: 'DOCUMENT_NUMBER_REQUIRED', error: 'The document number the journal carries in the ledger is required: this entry has none recorded yet, and the number becomes the entry\'s document.' }
  }
  if (shape.shape === 'ASSERTED_POSTED' && documentNumber !== '' && documentNumber !== trimmedId(row.externalTransactionId)) {
    return { ok: false, code: 'DOCUMENT_MISMATCH', error: 'The document number does not match the one recorded on this entry. Nothing was confirmed: check which journal you opened in the ledger.' }
  }

  const queued = journalTotalDebit(row)
  if (queued == null) {
    return { ok: false, code: 'UNREADABLE', error: 'This journal has no readable lines and no preserved account summary, so there is no figure to confirm against and it cannot be confirmed from here.' }
  }
  if (Math.abs(round2(queued) - round2(stated)) > 0.005) {
    return {
      ok: false,
      code: 'AMOUNT_MISMATCH',
      // Deliberately silent about IMS's figure (see the module comment).
      error: 'The amount does not match the figure IMS queued for this journal. Nothing was confirmed. Open the journal in the ledger, read the amount it carries and enter exactly that; if the ledger and IMS genuinely disagree, reconcile them in the ledger first.',
    }
  }

  try {
    return await client.$transaction(async (tx) => {
      await lockFollowUpScope(tx, { connector: row.connector, type: row.type, referenceType: row.referenceType, referenceId: row.referenceId })
      // The retired test again, INSIDE the transaction and under the scope lock: a sync switch turned back on since the read refuses the confirmation.
      if (shape.shape === 'RETIRED_UNSETTLED' && !(await deps.connectorRetired(row.connector))) {
        return { ok: false as const, code: 'CONNECTOR_NOT_RETIRED' as const, error: 'The connector can claim its entries again (its sync switch is on), so nothing was confirmed. Retry the entry instead.' }
      }
      // THE COMPARE-AND-SWAP: the write lands only on the exact state that was shown. A row that moved between the read and here matches nothing.
      const claimed = await tx.accountingSyncLog.updateMany({
        where: {
          id: row.id,
          status: row.status,
          attemptRevision: row.attemptRevision,
          externalTransactionId: row.externalTransactionId,
          settlementBasis: row.settlementBasis,
          // A PROCESSING claim must STILL be the stale one that was read.
          ...(row.status === 'PROCESSING' ? { processingStartedAt: { lt: staleClaimCutoff(now) } } : {}),
        },
        data: shape.shape === 'RETIRED_UNSETTLED'
          ? {
              status: 'SYNCED',
              externalTransactionId: documentNumber,
              syncedAt: now,
              errorMessage: `Checked in the ledger by ${input.userLabel} (document ${documentNumber}); the connector is retired, so this entry never posted from IMS.`,
              settlementBasis: OPERATOR_CONFIRMED_SETTLEMENT_BASIS,
            }
          : { settlementBasis: OPERATOR_CONFIRMED_SETTLEMENT_BASIS },
      })
      if (claimed.count !== 1) return { ok: false as const, code: 'STALE_ROW' as const, error: 'This entry changed while you were confirming it, so nothing was confirmed. Reload the sync page and check it again.' }

      // The audit row. One per sync row (unique). An earlier confirmation of the same journal (the older unearned-revenue "Confirm in Xero", kind ASSERTED_JOURNAL)
      // is brought up to LEDGER_VERIFIED in place with THIS confirmation's amount, person, time and note and the prior state (the earlier confirmation is kept in the activity log), so the kind always says what the sync row now is.
      let earlier: { confirmedByUserId: string; confirmedAmount: number; confirmedAt: Date } | null = null
      const verified = {
        kind: LEDGER_VERIFIED_KIND,
        documentNumber: documentNumber || trimmedId(row.externalTransactionId) || null,
        priorStatus: row.status,
        priorSettlementBasis: row.settlementBasis,
      }
      const existing = await tx.accountingJournalConfirmation.findUnique({ where: { syncLogId: row.id }, select: { id: true, confirmedByUserId: true, confirmedAmount: true, confirmedAt: true } })
      if (existing) {
        // The row now records THIS confirmation (amount, person, time, note); the earlier one is kept in the activity log below.
        await tx.accountingJournalConfirmation.update({
          where: { syncLogId: row.id },
          data: { ...verified, confirmedAmount: round2(stated), confirmedByUserId: input.userId, confirmedAt: now, note: input.note?.trim() || null },
        })
        earlier = { confirmedByUserId: existing.confirmedByUserId, confirmedAmount: Number(existing.confirmedAmount), confirmedAt: existing.confirmedAt }
      } else {
        await tx.accountingJournalConfirmation.create({
          data: { syncLogId: row.id, confirmedAmount: round2(stated), confirmedByUserId: input.userId, confirmedAt: now, note: input.note?.trim() || null, ...verified },
        })
      }

      // A row that was unfinished work is now SYNCED: its mirrored event is terminalised with it (compare-and-swap, so a document the mirror already names is never overwritten).
      let mirror: 'updated' | 'not_updated' | 'not_applicable' = 'not_applicable'
      if (shape.shape === 'RETIRED_UNSETTLED') {
        const outcome = await updateMirroredAccountingEventStatus(tx, {
          connector: row.connector,
          syncLogId: row.id,
          type: row.type,
          referenceType: row.referenceType,
          referenceId: row.referenceId,
          payload: row.payload,
          status: 'POSTED',
          externalId: documentNumber,
          message: `Checked in the ledger by ${input.userLabel}`,
          guard: settlementMirrorGuard(),
        })
        mirror = outcome === 'updated' ? 'updated' : 'not_updated'
      }

      await logActivityInTransaction(tx, {
        entityType: 'SYNC',
        entityId: row.id,
        action: 'accounting_journal_verified_in_ledger',
        tag: 'accounting',
        level: 'WARNING',
        description: `${input.userLabel} recorded that they checked ${row.connector} ${row.type} for ${row.referenceType} ${row.referenceId} in the ledger: document ${documentNumber || trimmedId(row.externalTransactionId)}, amount £${round2(stated).toFixed(2)} equals the journal IMS queued. `
          + (shape.shape === 'RETIRED_UNSETTLED'
            ? `The entry was ${row.status} on a retired connector; it now counts as posted on that document. `
            : 'The entry had been settled as posted by an operator typing the document id; it now counts as checked in the ledger. ')
          + '(An operator\'s confirmation: IMS did not read the journal.)',
        metadata: {
          syncLogId: row.id,
          connector: row.connector,
          type: row.type,
          shape: shape.shape,
          priorStatus: row.status,
          priorSettlementBasis: row.settlementBasis,
          attemptRevision: row.attemptRevision,
          confirmedAmount: round2(stated),
          documentNumber: documentNumber || trimmedId(row.externalTransactionId),
          earlierConfirmation: earlier,
          documentNumberIsOperatorEntered: shape.shape === 'RETIRED_UNSETTLED',
          mirrorUpdate: mirror,
          userId: input.userId,
        },
        userId: input.userId,
      })
      return { ok: true as const, shape: shape.shape, alreadyConfirmed: false, mirror, ...base }
    })
  } catch (error) {
    // The row's work-slot index refused the move to SYNCED: another row already holds this posting's slot.
    if (isUniqueConstraintViolation(error) || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) {
      return { ok: false, code: 'SLOT_CONFLICT', error: 'Another entry for this same posting already holds its place, so this one cannot be marked posted. Nothing was confirmed; check the other entry first.' }
    }
    throw error
  }
}
