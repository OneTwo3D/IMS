'use server'

import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { revalidatePath } from 'next/cache'
import { freshAuthFailureResult, requireFreshPermission, requirePermission } from '@/lib/auth/server'
import type { FreshAuthFailureResult } from '@/lib/auth/session-gates'
import { resolveAsnCancelRequest } from '@/lib/domain/wms/transfer-dispatch-cancel-asn'
import { refusedActionLabel, refusedActionSubject, type RefusedActionPermanence, type RefusedActionSeverity } from '@/lib/domain/refused-actions'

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

/** Open (unresolved) refusals, most serious first, then oldest first. */
export async function listRefusedActions(): Promise<RefusedActionPage> {
  await requirePermission('sync')
  const where = { resolvedAt: null }
  const [total, found] = await Promise.all([
    db.refusedAction.count({ where }),
    db.refusedAction.findMany({ where, orderBy: [{ severity: 'desc' }, { firstSeenAt: 'asc' }, { id: 'asc' }], take: REFUSED_ACTION_PAGE_SIZE }),
  ])
  const rows = found.map((row): RefusedActionRow => ({
    id: row.id,
    orderId: row.entityType === 'SALES_ORDER' ? row.entityId : null,
    entityType: row.entityType,
    transferId: row.action === 'WMS_ASN_CANCEL_REQUEST' ? transferIdOf(row.intent) : null,
    queryText: row.action === 'WMS_ASN_CANCEL_REQUEST' ? row.detail : null,
    subject: refusedActionSubject(row),
    label: refusedActionLabel(row.action),
    gate: row.gate,
    severity: row.severity,
    permanence: row.permanence,
    detail: row.detail,
    wantedLines: wantedLinesOf(row.intent),
    attempts: row.attempts,
    firstSeenAt: row.firstSeenAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    alerted: row.alertedAt !== null,
    canMarkHandled: row.action === 'XERO_STORE_CREDIT_SETTLEMENT' && row.gate === 'SC_ALLOCATION_UNRECORDED',
  }))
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
 * Mark a lost store-credit allocation row (XERO_STORE_CREDIT_SETTLEMENT / SC_ALLOCATION_UNRECORDED) handled: the operator checked in the ledger and applied the credit note by hand,
 * or found nothing owed. Admin, Manager and Finance (sales.refund) with a fresh sign-in. Closes the row as OPERATOR_CONFIRMED and logs who and when on the order. IMS never applies the
 * credit note itself. The invoices the row named are then recorded as handled: a later lost invoice on the order reopens the row naming only that one.
 */
export async function markStoreCreditAllocationHandledAction(refusedActionId: string): Promise<MarkStoreCreditAllocationHandledResult> {
  try {
    const session = await requireFreshPermission('sales.refund')
    if (typeof refusedActionId !== 'string' || refusedActionId === '') return { success: false, error: 'No row was named.' }
    const row = await db.refusedAction.findUnique({ where: { id: refusedActionId }, select: { entityType: true, entityId: true, action: true, gate: true, resolvedAt: true } })
    if (!row || row.action !== 'XERO_STORE_CREDIT_SETTLEMENT' || row.gate !== 'SC_ALLOCATION_UNRECORDED') return { success: false, error: 'That is not a lost store-credit allocation row.' }
    if (row.resolvedAt) return { success: false, error: 'That row was already marked handled.' }
    const now = new Date()
    const { count } = await db.refusedAction.updateMany({ where: { id: refusedActionId, resolvedAt: null }, data: { resolvedAt: now, resolution: 'OPERATOR_CONFIRMED' } })
    if (count === 0) return { success: false, error: 'That row was already marked handled.' }
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: row.entityId,
      action: 'xero_store_credit_allocation_marked_handled',
      tag: 'accounting',
      userId: session.user.id,
      description: 'Marked the lost store-credit allocation row handled: the credit note(s) were checked in the ledger.',
      metadata: { refusedActionId, at: now.toISOString() },
    })
    revalidatePath('/sync/exceptions')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}
