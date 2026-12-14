/**
 * THE NIGHTLY CHECK FOR A LOST STORE-CREDIT ALLOCATION.
 *
 * A store-credit invoice is posted and then its refund credit notes are allocated to it, in the same entry. If the worker dies between the two (or the row write that records the
 * invoice as posted fails), the invoice stands in Xero at the FULL goods value, nothing ever tries the allocation again (a retry of the row is refused by the invoice-number check,
 * the number being held by IMS's own unlinked invoice), and nothing says so. Every outcome of the allocation step writes an activity entry on the order (applied, fell back to
 * the 813 line, or failed); this check finds a posted credit invoice with a refund-origin credit that has NONE of them, and raises a Sync > Exceptions row naming it.
 * A durable marker (storeCreditAllocationPendingAt on the sync row) is written before the invoice is sent and cleared when the allocation is confirmed; a row still carrying it is flagged even when an
 * operator has since settled the row by hand (which sets a settlementBasis and would otherwise hide it).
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

/** The activity entry the raiser writes against the order when it flags an allocation: it names the invoice, so the next run knows THAT allocation was already flagged (the Exceptions row is one per order and gate, and is overwritten by the next flag). */
export const STORE_CREDIT_ALLOCATION_FLAGGED_ACTION = 'xero_store_credit_allocation_flagged'
/** The Exceptions gates that record what became of ONE invoice's allocation. The held-invoice gate is about an order whose invoice was never posted, so it says nothing about any allocation and is not one of them. */
const ALLOCATION_OUTCOME_GATES = ['SC_ALLOCATION_UNRECORDED', 'SC_ALLOCATION_RECORD_UNWRITTEN', 'SC_ALLOCATION_FAILED', 'SC_CREDIT_NOTE_NOT_ALLOCATABLE']
const ALLOCATION_OUTCOME_ACTIONS = [STORE_CREDIT_ALLOCATED_ACTION, STORE_CREDIT_FALLBACK_ACTION, STORE_CREDIT_ALLOCATION_FAILED_ACTION, STORE_CREDIT_ALLOCATION_FLAGGED_ACTION]

/** Does this free text name this invoice the way every writer of these records does ("Sales invoice <number>" then ":" or a space)? A bare number elsewhere in the text (an amount, an account code) never matches. */
function namesInvoice(text: string | null | undefined, invoiceNumber: string): boolean {
  if (!text) return false
  const escaped = invoiceNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`Sales invoice ${escaped}(?=[: ])`).test(text)
}

const FLAGGED_ROW_HEADING = 'Lost store-credit allocations on this order: '
const EARLIER_NOTE = ' Earlier note on this row: '
const SEEN_NOTE = 'Invoices of this order already raised or recorded earlier (nothing to do for them here): '
/** Every invoice number a row's text names the way the writers do ("Sales invoice <number>" then ":" or a space). */
function invoicesNamedIn(text: string): string[] {
  return [...new Set([...text.matchAll(/Sales invoice ([^\s:]+)(?=[: ])/g)].map((m) => m[1]))]
}
const creditNotes = (refundIds: number[]) => refundIds.map((r) => `SC-${r}`).join(', ')

export type LostAllocation = { orderId: string; invoiceNumber: string; refundIds: number[] }

/** Posted sales invoices of the last `days` days carrying a settlement plan with a refund-origin credit, and no record of what became of the allocation. */
export async function findLostStoreCreditAllocations(client: Pick<typeof db, 'accountingSyncLog' | 'activityLog' | 'refusedAction'> = db, options: { days?: number; limit?: number; now?: Date } = {}): Promise<LostAllocation[]> {
  const since = new Date((options.now ?? new Date()).getTime() - (options.days ?? 60) * 86_400_000)
  const rows = await client.accountingSyncLog.findMany({
    where: { connector: 'xero', type: 'SALES_INVOICE', referenceType: 'SalesOrder', status: 'SYNCED', OR: [{ storeCreditAllocationPendingAt: { not: null } }, { settlementBasis: null }], createdAt: { gte: since }, payload: { path: [STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY, 'version'], equals: 1 } },
    select: { referenceId: true, payload: true, settlementBasis: true, storeCreditAllocationPendingAt: true },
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
    // A row with a settlement basis was posted or asserted BY HAND (marked handled): its credit was settled by whoever did that, never by this entry, UNLESS the allocation-pending marker is
    // still set: the marker is written before the invoice is sent and cleared only when the allocation is confirmed, so a hand-settled row that still carries it (the worker died between the
    // post and the allocation, the retry was refused by the invoice-number check, and the operator settled the row) is flagged whatever its basis.
    if (row.settlementBasis !== null && row.storeCreditAllocationPendingAt === null) continue
    // Each allocation is judged on its OWN evidence, keyed on its invoice number: an earlier invoice of the same order that was settled, flagged, or resolved on the Exceptions inbox says nothing about
    // this one. An allocation that already has an outcome entry or an Exceptions row naming its invoice (resolved or not) was seen: never raise (or reopen) it again.
    const invoiceNumber = String((payload as { invoiceNumber?: unknown }).invoiceNumber ?? '')
    const seenRows = await client.refusedAction.findMany({ where: { entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: row.referenceId, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: { in: ALLOCATION_OUTCOME_GATES } }, select: { detail: true } })
    if (seenRows.length > 0 && (invoiceNumber === '' || seenRows.some((r) => namesInvoice(r.detail, invoiceNumber)))) continue
    const recorded = await client.activityLog.findMany({
      where: { entityType: 'SALES_ORDER', entityId: row.referenceId, action: { in: ALLOCATION_OUTCOME_ACTIONS } },
      select: { description: true },
    })
    if (recorded.length > 0 && (invoiceNumber === '' || recorded.some((r) => namesInvoice(r.description, invoiceNumber)))) continue
    lost.push({ orderId: row.referenceId, invoiceNumber, refundIds })
  }
  return lost
}

/**
 * Finds them and raises ONE HIGH Exceptions row per order (the row is unique per order and gate, so a flag replaces the row's text): the text lists EVERY invoice of the order that is lost or was
 * flagged earlier and is still unhandled (the open row's episode), and carries forward any other note the open row held, so a later flag never hides an earlier one from the operator.
 * WRITES: called only from the scheduled invariant-check cron, never from the read-only report. Returns what it found (this run's new finds only).
 */
export async function raiseLostStoreCreditAllocations(client: typeof db = db): Promise<LostAllocation[]> {
  const lost = await findLostStoreCreditAllocations(client)
  const byOrder = new Map<string, LostAllocation[]>()
  for (const l of lost) byOrder.set(l.orderId, [...(byOrder.get(l.orderId) ?? []), l])
  for (const [orderId, found] of byOrder) {
    const prior = await client.refusedAction.findFirst({ where: { entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: orderId, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_ALLOCATION_UNRECORDED' }, select: { detail: true, firstSeenAt: true, resolvedAt: true } })
    const open = prior && prior.resolvedAt === null ? prior : null
    const all = new Map<string, number[]>()
    let note = ''
    if (open) {
      // Invoices flagged earlier in THIS episode (the row is still open, so nobody has handled them).
      const earlier = await client.activityLog.findMany({ where: { entityType: 'SALES_ORDER', entityId: orderId, action: STORE_CREDIT_ALLOCATION_FLAGGED_ACTION, createdAt: { gte: open.firstSeenAt } }, select: { description: true } })
      for (const e of earlier) {
        const m = /^Sales invoice (.+?): no record of applying credit note\(s\) /.exec(e.description)
        if (m) all.set(m[1], [...new Set([...(e.description.match(/SC-(\d+)/g) ?? []).map((x) => Number(x.slice(3)))])])
      }
      const detail = open.detail ?? ''
      // The row's own listing too: an invoice named there whose flagged entry could not be written is still unhandled, so it stays on the row.
      const listing = detail.includes(EARLIER_NOTE) ? detail.slice(0, detail.indexOf(EARLIER_NOTE)) : detail
      for (const m of listing.matchAll(/Sales invoice ([^\s:]+) is posted, but nothing records what became of applying the credit note\(s\) ([^)]*?) to it/g)) {
        if (!all.has(m[1])) all.set(m[1], [...new Set([...(m[2].match(/SC-(\d+)/g) ?? []).map((x) => Number(x.slice(3)))])])
      }
      const carried = detail.includes(EARLIER_NOTE) ? detail.slice(detail.indexOf(EARLIER_NOTE) + EARLIER_NOTE.length) : (detail.startsWith(FLAGGED_ROW_HEADING) || detail.includes(`${FLAGGED_ROW_HEADING}`) ? '' : detail)
      if (carried) note = `${EARLIER_NOTE}${carried}`
    } else if (prior?.detail) {
      // A handled (or auto-closed) row starts a new episode, but what its text said about an invoice is evidence that invoice was seen (applied, handled or only noted): keep the names,
      // so the next flag does not wipe them and an applied allocation is not raised again as lost.
      const seen = invoicesNamedIn(prior.detail)
      if (seen.length > 0) note = `${EARLIER_NOTE}${SEEN_NOTE}${seen.map((n) => `Sales invoice ${n}: seen earlier.`).join(' ')}`
    }
    for (const l of found) all.set(l.invoiceNumber, l.refundIds)
    const lines = [...all].map(([number, refundIds]) => `Sales invoice ${number} is posted, but nothing records what became of applying the credit note(s) ${creditNotes(refundIds)} to it (the worker probably stopped between the post and the allocation).`)
    await recordRefusedAction(client, {
      entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: orderId, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_ALLOCATION_UNRECORDED', permanence: 'PERMANENT', severity: 'HIGH',
      // A newly lost invoice on an already-alerted open row alerts again: an operator working from the first alert must see it.
      reAlert: open !== null,
      detail: withLedgerCheck(`${FLAGGED_ROW_HEADING}${lines.join(' ')} `
        + `For each invoice named: check in Xero whether the credit was applied to it; if not, apply the credit note(s) named for it to that invoice by hand, then mark this row handled. If an invoice was posted by hand with the credit booked on a liability line, do nothing for it but mark this row handled: applying the note as well would settle it twice.${note}`),
    })
    // Remember each allocation flagged (the next run reads these; the row's own text also names them). Best effort.
    for (const l of found) {
      await client.activityLog.create({
        data: { entityType: 'SALES_ORDER', entityId: l.orderId, action: STORE_CREDIT_ALLOCATION_FLAGGED_ACTION, tag: 'accounting', level: 'WARNING', description: `Sales invoice ${l.invoiceNumber}: no record of applying credit note(s) ${creditNotes(l.refundIds)} to it; flagged on the Exceptions inbox.` },
      }).catch((error) => console.error('store-credit flagged-allocation entry could not be written', l.orderId, error instanceof Error ? error.message : String(error)))
    }
  }
  return lost
}
