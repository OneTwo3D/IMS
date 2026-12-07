/**
 * THE NIGHTLY CHECK FOR A LOST STORE-CREDIT ALLOCATION.
 *
 * A store-credit invoice is posted and then its refund credit notes are allocated to it, in the same entry. If the worker dies between the two (or the row write that records the
 * invoice as posted fails), the invoice stands in Xero at the FULL goods value, nothing ever tries the allocation again (a retry of the row is refused by the invoice-number check,
 * the number being held by IMS's own unlinked invoice), and nothing says so. Every outcome of the allocation step writes an activity entry on the order (applied, fell back to
 * the 813 line, or failed); this check finds a posted credit invoice with a refund-origin credit that has NONE of them, and raises a Sync > Exceptions row naming it.
 *
 * Detection, not a queue: the allocation call itself is idempotent, so whoever applies the credit note by hand (or an operator re-running the allocation) cannot double it.
 * The check only reads and writes the exceptions row; it never touches Xero.
 */

import { db } from '@/lib/db'
import { recordRefusedAction, REFUSED_ACTION_ENTITY_SALES_ORDER } from '@/lib/domain/refused-actions'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import {
  readSettlementPlan,
  STORE_CREDIT_ALLOCATED_ACTION,
  STORE_CREDIT_ALLOCATION_FAILED_ACTION,
  STORE_CREDIT_FALLBACK_ACTION,
  STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY,
} from '@/lib/domain/accounting/store-credit-settlement'

export type LostAllocation = { orderId: string; invoiceNumber: string; refundIds: number[] }

/** Posted sales invoices of the last `days` days carrying a settlement plan with a refund-origin credit, and no record of what became of the allocation. */
export async function findLostStoreCreditAllocations(client: Pick<typeof db, 'accountingSyncLog' | 'activityLog' | 'refusedAction'> = db, options: { days?: number; limit?: number; now?: Date } = {}): Promise<LostAllocation[]> {
  const since = new Date((options.now ?? new Date()).getTime() - (options.days ?? 60) * 86_400_000)
  const rows = await client.accountingSyncLog.findMany({
    where: { connector: 'xero', type: 'SALES_INVOICE', referenceType: 'SalesOrder', status: 'SYNCED', settlementBasis: null, createdAt: { gte: since }, payload: { path: [STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY, 'version'], equals: 1 } },
    select: { referenceId: true, payload: true, settlementBasis: true },
    orderBy: { createdAt: 'desc' },
    take: options.limit ?? 200,
  })
  const lost: LostAllocation[] = []
  for (const row of rows) {
    const payload = row.payload
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) continue
    const plan = readSettlementPlan(payload as Record<string, unknown>)
    const refundIds = [...new Set((plan?.credits ?? []).filter((c) => c.origin === 'refund').map((c) => c.refundId!))]
    if (refundIds.length === 0) continue
    // A row with a settlement basis was posted or asserted BY HAND (marked handled): its credit was settled by whoever did that, never by this entry.
    if (row.settlementBasis !== null) continue
    // An order that already has ANY settlement row on the Exceptions inbox, resolved or not, was seen: never raise (or reopen) it again for the same invoice.
    const seen = await client.refusedAction.findFirst({ where: { entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: row.referenceId, action: 'XERO_STORE_CREDIT_SETTLEMENT' }, select: { id: true } })
    if (seen) continue
    const recorded = await client.activityLog.findFirst({
      where: { entityType: 'SALES_ORDER', entityId: row.referenceId, action: { in: [STORE_CREDIT_ALLOCATED_ACTION, STORE_CREDIT_FALLBACK_ACTION, STORE_CREDIT_ALLOCATION_FAILED_ACTION] } },
      select: { id: true },
    })
    if (recorded) continue
    lost.push({ orderId: row.referenceId, invoiceNumber: String((payload as { invoiceNumber?: unknown }).invoiceNumber ?? ''), refundIds })
  }
  return lost
}

/** Finds them and raises one HIGH Exceptions row per order. WRITES: called only from the scheduled invariant-check cron, never from the read-only report. Returns what it found. */
export async function raiseLostStoreCreditAllocations(client: typeof db = db): Promise<LostAllocation[]> {
  const lost = await findLostStoreCreditAllocations(client)
  for (const l of lost) {
    await recordRefusedAction(client, {
      entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: l.orderId, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_ALLOCATION_UNRECORDED', permanence: 'PERMANENT', severity: 'HIGH',
      detail: withLedgerCheck(`Sales invoice ${l.invoiceNumber} is posted, but nothing records what became of applying the credit note(s) ${l.refundIds.map((r) => `SC-${r}`).join(', ')} to it (the worker probably stopped between the post and the allocation). `
        + `Check in Xero whether the credit was applied to the invoice; if not, apply credit note ${l.refundIds.map((r) => `SC-${r}`).join(', ')} to invoice ${l.invoiceNumber}. If the invoice was posted by hand with the credit booked on a liability line, do nothing: applying the note as well would settle it twice.`),
    })
  }
  return lost
}
