'use server'

import { db } from '@/lib/db'
import { logActivity, logActivityInTransaction } from '@/lib/activity-log'
import { revalidatePath } from 'next/cache'
import { freshAuthFailureResult, requireFreshPermission, requirePermission } from '@/lib/auth/server'
import type { FreshAuthFailureResult } from '@/lib/auth/session-gates'
import { resolveAsnCancelRequest } from '@/lib/domain/wms/transfer-dispatch-cancel-asn'
import { readPrestartRefundBookingEnabled } from '@/lib/domain/prestart-refunds/booking'
import { PRESTART_REFUND_ACTION, PRESTART_REFUND_CLOSE_LABELS, PRESTART_REFUND_CREDIT_NOTE_REMINDER, PRESTART_REFUND_OUTCOMES, closePrestartRefundTask, prestartRefundSummary, type PrestartRefundOutcome } from '@/lib/domain/prestart-refunds/task'
import { isStoreCreditMarkHandledRow, STORE_CREDIT_MARK_HANDLED_GATES, refusedActionLabel, refusedActionSubject, type RefusedActionPermanence, type RefusedActionSeverity } from '@/lib/domain/refused-actions'

/**
 * SYNC > EXCEPTIONS: ACTIONS A GATE REFUSED OR STALLED.
 *
 * Read-only. Each row is one standing refusal (lib/domain/refused-actions.ts): what IMS was asked to do, which gate said no, whether it can ever
 * succeed, how long it has stood, and the intent (order and warehouse numbers, SKUs, quantities: no personal data). Rows close themselves when the
 * action later succeeds or the order no longer needs it; the highest-severity rows come first.
 */

const REFUSED_ACTION_PAGE_SIZE = 100

export type RefusedActionRow = {
  id: string
  orderId: string | null
  /** What the row is about (SALES_ORDER, WMS_ASN_MAP, ...). */
  entityType: string
  /** The copy-ready text to paste into a warehouse query, for a row that is one (an ASN cancel request). */
  queryText: string | null
  subject: string
  label: string
  /** The transfer an ASN cancel request belongs to (its intent names it); null for every other row. */
  transferId: string | null
  gate: string
  severity: RefusedActionSeverity
  permanence: RefusedActionPermanence
  detail: string | null
  /** The lines IMS wanted the warehouse order to hold, when the intent names them. */
  wantedLines: string | null
  attempts: number
  firstSeenAt: string
  lastSeenAt: string
  alerted: boolean
  /** A lost store-credit allocation row: an operator closes it with Mark handled once the credit note was applied in the ledger (or nothing is owed). */
  canMarkHandled: boolean
  /** The refunded items and amount of a shop refund task; null for every other row. */
  refundSummary: string | null
  /** A shop refund task: a person closes it by saying what happened. */
  canClosePrestartRefund: boolean
  /** Who makes the credit note, on a shop refund task while the guided booking is on; null otherwise. */
  creditNoteReminder: string | null
  /** The refund record a shop refund task opens; null until IMS has written it, and for every other row. */
  refundRecordId: string | null
  /** What the page showed (attempts and last-seen time): Mark handled closes the row only while it still holds this, so a warning raised since the page loaded is never closed unseen. */
  version: string
}
export type RefusedActionPage = { rows: RefusedActionRow[]; total: number; shown: number }

function transferIdOf(intent: unknown): string | null {
  if (!intent || typeof intent !== 'object' || Array.isArray(intent)) return null
  const id = (intent as { transferId?: unknown }).transferId
  return typeof id === 'string' && id !== '' ? id : null
}

function wantedLinesOf(intent: unknown): string | null {
  if (!intent || typeof intent !== 'object' || Array.isArray(intent)) return null
  const lines = (intent as { lines?: unknown }).lines
  if (!Array.isArray(lines) || lines.length === 0) return null
  const parts = lines.flatMap((line) => (line && typeof line === 'object' && typeof (line as { sku?: unknown }).sku === 'string' ? [`${Number((line as { quantity?: unknown }).quantity)} x ${(line as { sku: string }).sku}`] : []))
  return parts.length > 0 ? parts.join(', ') : null
}

type RefusedActionDbRow = Awaited<ReturnType<typeof db.refusedAction.findMany>>[number]
const versionOf = (row: { attempts: number; lastSeenAt: Date }) => `${row.attempts}@${row.lastSeenAt.toISOString()}`

function salesOrderIdOf(intent: unknown): string | null {
  if (!intent || typeof intent !== 'object' || Array.isArray(intent)) return null
  const id = (intent as { salesOrderId?: unknown }).salesOrderId
  return typeof id === 'string' && id !== '' ? id : null
}

function toRefusedActionRow(row: RefusedActionDbRow): RefusedActionRow {
  return {
    id: row.id,
    orderId: row.entityType === 'SALES_ORDER' ? row.entityId : row.action === PRESTART_REFUND_ACTION ? salesOrderIdOf(row.intent) : null,
    entityType: row.entityType,
    transferId: row.action === 'WMS_ASN_CANCEL_REQUEST' ? transferIdOf(row.intent) : null,
    queryText: row.action === 'WMS_ASN_CANCEL_REQUEST' ? row.detail : null,
    subject: refusedActionSubject(row),
    label: refusedActionLabel(row.action),
    gate: row.gate,
    severity: row.severity,
    permanence: row.permanence,
    detail: row.detail,
    wantedLines: row.action === PRESTART_REFUND_ACTION ? null : wantedLinesOf(row.intent),
    refundSummary: row.action === PRESTART_REFUND_ACTION ? prestartRefundSummary(row.entityId, row.intent) : null,
    canClosePrestartRefund: row.action === PRESTART_REFUND_ACTION,
    creditNoteReminder: null,
    refundRecordId: null,
    attempts: row.attempts,
    firstSeenAt: row.firstSeenAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    alerted: row.alertedAt !== null,
    canMarkHandled: isStoreCreditMarkHandledRow(row),
    version: versionOf(row),
  }
}

/** Open (unresolved) refusals, most serious first, then oldest first. */
export async function listRefusedActions(): Promise<RefusedActionPage> {
  await requirePermission('sync')
  const where = { resolvedAt: null }
  const [total, found] = await Promise.all([
    db.refusedAction.count({ where }),
    db.refusedAction.findMany({ where, orderBy: [{ severity: 'desc' }, { firstSeenAt: 'asc' }, { id: 'asc' }], take: REFUSED_ACTION_PAGE_SIZE }),
  ])
  const records = await refundRecordIds(found)
  const reminder = records.size > 0 && (await readPrestartRefundBookingEnabled(db)) ? PRESTART_REFUND_CREDIT_NOTE_REMINDER : null
  const rows = found.map((row) => ({
    ...toRefusedActionRow(row),
    refundRecordId: row.action === PRESTART_REFUND_ACTION ? records.get(row.entityId) ?? null : null,
    creditNoteReminder: row.action === PRESTART_REFUND_ACTION ? reminder : null,
  }))
  return { rows, total, shown: rows.length }
}

async function refundRecordIds(found: readonly RefusedActionDbRow[]): Promise<Map<string, string>> {
  const refundIds = found.filter((row) => row.action === PRESTART_REFUND_ACTION).map((row) => row.entityId)
  if (refundIds.length === 0) return new Map()
  const records = await db.prestartRefund.findMany({ where: { externalRefundId: { in: refundIds } }, select: { id: true, externalRefundId: true } })
  return new Map(records.map((record) => [record.externalRefundId, record.id]))
}

export type PrestartRefundRecordView = {
  orderNumber: string
  shopRefundId: string
  refundedOn: string | null
  saleSettledOn: string | null
  amount: string | null
  currency: string | null
  open: boolean
  /** Why it was closed, who closed it (null: IMS itself, or not recorded) and when. */
  outcome: string | null
  closedBy: string | null
  closedAt: string | null
  /** The task's own wording: what is asked of the person. */
  task: string | null
  /** Only while the guided booking is on; null otherwise. */
  creditNoteReminder: string | null
  hasGiftCard: boolean
  lines: Array<{
    sku: string
    name: string | null
    refundedQuantity: string
    orderedQuantity: string | null
    product: { id: string; sku: string; name: string } | null
    isGiftCard: boolean
    isKit: boolean
  }>
}

/** A stated amount at the precision of its currency, with more places when the shop stated more. */
function formatStatedAmount(amount: { decimalPlaces(): number; toFixed(places: number): string }, currency: string | null): string {
  let places = 2
  // The stored code is three capital letters or nothing, so Intl answers for any of them.
  if (currency) places = new Intl.NumberFormat('en-GB', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2
  return amount.toFixed(Math.max(places, amount.decimalPlaces()))
}

/** The record of one shop refund IMS cannot book, for its read-only page. Null when there is none. */
export async function getPrestartRefundRecord(recordId: string): Promise<PrestartRefundRecordView | null> {
  await requirePermission('sync')
  if (typeof recordId !== 'string' || recordId === '') return null
  const record = await db.prestartRefund.findUnique({
    where: { id: recordId },
    include: { lines: { orderBy: { lineNo: 'asc' }, include: { product: { select: { id: true, sku: true, name: true } } } } },
  })
  if (!record) return null
  const [task, closer] = await Promise.all([
    db.refusedAction.findFirst({ where: { entityType: 'SHOP_REFUND', entityId: record.externalRefundId, action: PRESTART_REFUND_ACTION }, select: { detail: true } }),
    record.closedByUserId ? db.user.findUnique({ where: { id: record.closedByUserId }, select: { name: true } }) : null,
  ])
  return {
    orderNumber: record.externalOrderNumber,
    shopRefundId: record.externalRefundId,
    refundedOn: record.refundedOn?.toISOString().slice(0, 10) ?? null,
    saleSettledOn: record.saleSettledOn?.toISOString().slice(0, 10) ?? null,
    amount: record.amount ? formatStatedAmount(record.amount, record.currency) : null,
    currency: record.currency,
    open: record.state === 'OPEN',
    outcome: record.closeOutcome ? PRESTART_REFUND_CLOSE_LABELS[record.closeOutcome] ?? record.closeOutcome : null,
    closedBy: closer?.name ?? null,
    closedAt: record.closedAt?.toISOString() ?? null,
    task: task?.detail ?? null,
    creditNoteReminder: (await readPrestartRefundBookingEnabled(db)) ? PRESTART_REFUND_CREDIT_NOTE_REMINDER : null,
    hasGiftCard: record.lines.some((line) => line.isGiftCard),
    lines: record.lines.map((line) => ({
      sku: line.sku,
      name: line.name,
      refundedQuantity: String(line.refundedQuantity),
      orderedQuantity: line.orderedQuantity === null ? null : String(line.orderedQuantity),
      product: line.product,
      isGiftCard: line.isGiftCard,
      isKit: line.isKit,
    })),
  }
}

/**
 * Open store-credit warnings (a credit note that may still be unapplied in the ledger), for the people who act on them. Needs sales.refund (Admin, Manager, Finance), NOT sync: Finance
 * cannot open Sync > Exceptions, so these rows are also listed on Sales > Store-credit warnings.
 */
export async function listStoreCreditWarnings(): Promise<RefusedActionPage> {
  await requirePermission('sales.refund')
  const where = { resolvedAt: null, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: { in: [...STORE_CREDIT_MARK_HANDLED_GATES] } }
  const [total, found] = await Promise.all([
    db.refusedAction.count({ where }),
    db.refusedAction.findMany({ where, orderBy: [{ firstSeenAt: 'asc' }, { id: 'asc' }], take: REFUSED_ACTION_PAGE_SIZE }),
  ])
  const rows = found.map(toRefusedActionRow)
  return { rows, total, shown: rows.length }
}

export type ConfirmAsnCancelRequestResult = { success: boolean; error?: string } | FreshAuthFailureResult

/**
 * Done on an "ask the warehouse to cancel the ASN" row: the operator raised the query in the warehouse's system. Needs the sync permission and a
 * fresh sign-in. Only that action can be closed here; every other refusal closes itself.
 */
export async function confirmAsnCancelRequestAction(refusedActionId: string): Promise<ConfirmAsnCancelRequestResult> {
  try {
    const session = await requireFreshPermission('sync')
    if (typeof refusedActionId !== 'string' || refusedActionId === '') return { success: false, error: 'No request was named.' }
    const row = await db.refusedAction.findUnique({ where: { id: refusedActionId }, select: { entityId: true, action: true, resolvedAt: true, intent: true } })
    if (!row || row.action !== 'WMS_ASN_CANCEL_REQUEST') return { success: false, error: 'That is not an open request to cancel an ASN.' }
    if (row.resolvedAt) return { success: false, error: 'That request was already marked done.' }
    if (await resolveAsnCancelRequest(db, row.entityId)) {
      const intent = row.intent && typeof row.intent === 'object' && !Array.isArray(row.intent) ? row.intent as { transferId?: unknown; externalAsnId?: unknown; orderNumber?: unknown } : {}
      // Who said the warehouse was asked: the row holds only the resolution, so the actor goes in the activity log.
      await logActivity({
        entityType: 'STOCK_TRANSFER',
        entityId: typeof intent.transferId === 'string' ? intent.transferId : row.entityId,
        action: 'asn_cancel_request_confirmed',
        tag: 'stock',
        userId: session.user.id,
        description: `Confirmed the warehouse was asked to cancel ASN ${typeof intent.externalAsnId === 'string' ? intent.externalAsnId : row.entityId} for transfer ${typeof intent.orderNumber === 'string' ? intent.orderNumber : ''}`.trim(),
        metadata: { asnMapId: row.entityId, refusedActionId },
      })
    }
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

export type MarkStoreCreditAllocationHandledResult = { success: boolean; error?: string } | FreshAuthFailureResult

/**
 * Mark a store-credit allocation warning (XERO_STORE_CREDIT_SETTLEMENT, gate SC_ALLOCATION_UNRECORDED or SC_ALLOCATION_FAILED) handled: the operator checked in the ledger and applied the credit
 * note by hand, or found nothing owed. Admin, Manager and Finance (sales.refund) with a fresh sign-in. Closes the row as OPERATOR_CONFIRMED and writes who and when on the order, in the same
 * transaction as the close (no audit entry, no close). IMS never applies the credit note itself. `expectedVersion` is the row's version when the page loaded: the row closes only while it still
 * holds that, so a warning raised since (a further lost invoice) is never closed unseen. The invoices the row named are then recorded as handled: a later lost invoice reopens the row naming only that one.
 */
export async function markStoreCreditAllocationHandledAction(refusedActionId: string, expectedVersion: string): Promise<MarkStoreCreditAllocationHandledResult> {
  try {
    const session = await requireFreshPermission('sales.refund')
    if (typeof refusedActionId !== 'string' || refusedActionId === '') return { success: false, error: 'No row was named.' }
    const expected = typeof expectedVersion === 'string' ? /^(\d+)@(.+)$/.exec(expectedVersion) : null
    const expectedAt = expected ? new Date(expected[2]) : null
    if (!expected || !expectedAt || Number.isNaN(expectedAt.getTime())) return { success: false, error: 'This warning changed: reload the page and check it again.' }
    const row = await db.refusedAction.findUnique({ where: { id: refusedActionId }, select: { entityType: true, entityId: true, action: true, gate: true, resolvedAt: true } })
    if (!row || !isStoreCreditMarkHandledRow(row)) return { success: false, error: 'That is not a store-credit allocation warning.' }
    if (row.resolvedAt) return { success: false, error: 'That row was already marked handled.' }
    const now = new Date()
    const outcome = await db.$transaction(async (tx) => {
      const { count } = await tx.refusedAction.updateMany({ where: { id: refusedActionId, resolvedAt: null, attempts: Number(expected[1]), lastSeenAt: expectedAt }, data: { resolvedAt: now, resolution: 'OPERATOR_CONFIRMED' } })
      if (count === 0) return 'changed' as const
      // Inside the close: a failed audit write throws and rolls the close back.
      await logActivityInTransaction(tx, {
        entityType: 'SALES_ORDER',
        entityId: row.entityId,
        action: 'xero_store_credit_allocation_marked_handled',
        tag: 'accounting',
        userId: session.user.id,
        description: 'A person marked the store-credit allocation warning handled.',
        metadata: { refusedActionId, gate: row.gate, at: now.toISOString() },
      })
      return 'closed' as const
    })
    if (outcome === 'changed') {
      const again = await db.refusedAction.findUnique({ where: { id: refusedActionId }, select: { resolvedAt: true } })
      return { success: false, error: again?.resolvedAt ? 'That row was already marked handled.' : 'This warning changed since the page loaded: reload the page and check it again.' }
    }
    revalidatePath('/sync/exceptions')
    revalidatePath('/sales/store-credit-warnings')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

export type ClosePrestartRefundTaskResult = { success: boolean; error?: string } | FreshAuthFailureResult

/**
 * Done on a shop refund task (a refund IMS cannot book): the person says what happened to the goods. Needs the sync permission and a fresh sign-in. IMS
 * books nothing here. The close and the audit entry naming the person are one transaction (no audit entry, no close). A closed task is never reopened.
 */
export async function closePrestartRefundTaskAction(refusedActionId: string, outcome: PrestartRefundOutcome): Promise<ClosePrestartRefundTaskResult> {
  try {
    const session = await requireFreshPermission('sync')
    if (typeof refusedActionId !== 'string' || refusedActionId === '') return { success: false, error: 'No task was named.' }
    if (typeof outcome !== 'string' || !Object.prototype.hasOwnProperty.call(PRESTART_REFUND_OUTCOMES, outcome)) return { success: false, error: 'Choose what happened to the goods.' }
    const row = await db.refusedAction.findUnique({ where: { id: refusedActionId }, select: { entityId: true, action: true, intent: true } })
    if (!row || row.action !== PRESTART_REFUND_ACTION) return { success: false, error: 'That is not a shop refund task.' }
    const closed = await db.$transaction(async (tx) => {
      if (!(await closePrestartRefundTask(tx, { taskId: refusedActionId, shopRefundId: row.entityId, outcome, userId: session.user.id }))) return false
      await logActivityInTransaction(tx, {
        entityType: 'SYNC',
        entityId: row.entityId,
        action: 'prestart_refund_task_closed',
        tag: 'sync',
        userId: session.user.id,
        description: `Closed the task for shop refund ${row.entityId} (order ${refusedActionSubject(row)}): ${PRESTART_REFUND_OUTCOMES[outcome].toLowerCase()}.`,
        metadata: { refusedActionId, externalRefundId: row.entityId, outcome },
      })
      return true
    })
    if (!closed) return { success: false, error: 'That task was already closed.' }
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}
