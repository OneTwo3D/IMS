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

/** What one record says became of ONE invoice's allocation. Only a "fallback" is conditional evidence (see findLostStoreCreditAllocations). */
type AllocationOutcome = 'applied' | 'fallback' | 'failed' | 'flagged'
const ACTION_OUTCOME: Record<string, AllocationOutcome> = {
  [STORE_CREDIT_ALLOCATED_ACTION]: 'applied',
  [STORE_CREDIT_FALLBACK_ACTION]: 'fallback',
  [STORE_CREDIT_ALLOCATION_FAILED_ACTION]: 'failed',
  [STORE_CREDIT_ALLOCATION_FLAGGED_ACTION]: 'flagged',
}
/** The text of EVERY line a record carries for this invoice (each from its "Sales invoice <number>" to the next invoice line or the end): an invoice can have a fallback line and a failed line in one record. */
function linesFor(text: string, invoiceNumber: string): string[] {
  const escaped = invoiceNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`Sales invoice ${escaped}(?=[: ])`, 'g')
  const out: string[] = []
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const rest = text.slice(m.index + 1)
    const next = rest.search(/Sales invoice /)
    out.push(next < 0 ? text.slice(m.index) : text.slice(m.index, m.index + 1 + next))
  }
  return out
}
function outcomeOfRefusedRow(gate: string, detail: string | null, invoiceNumber: string): AllocationOutcome {
  if (gate === 'SC_ALLOCATION_FAILED') return 'failed'
  if (gate === 'SC_CREDIT_NOTE_NOT_ALLOCATABLE') return 'fallback'
  if (gate === 'SC_ALLOCATION_UNRECORDED') return 'flagged'
  // The unwritten-record row carries one line per invoice and outcome (see recordStoreCreditOutcomeFallback).
  const lines = linesFor(detail ?? '', invoiceNumber)
  if (lines.some((l) => /posted at the full value/.test(l))) return 'failed'
  if (lines.some((l) => /issued-credit liability \(813\)/.test(l))) return 'fallback'
  return 'applied'
}

const FLAGGED_ROW_HEADING = 'Lost store-credit allocations on this order: '
const EARLIER_NOTE = ' Earlier note on this row: '
const SEEN_NOTE = 'Already handled earlier, nothing to do for them here: '
/** What the raiser keeps on the row's intent (structured, never parsed back from the text): the invoices still unhandled, and the ones an earlier handled episode already covered. */
type RowEvidence = { lost: Array<{ number: string; refundIds: number[] }>; seen: string[] }
function readEvidence(intent: unknown): RowEvidence | null {
  if (!intent || typeof intent !== 'object' || Array.isArray(intent)) return null
  const { lost, seen } = intent as { lost?: unknown; seen?: unknown }
  if (!Array.isArray(lost) && !Array.isArray(seen)) return null
  const out: RowEvidence = { lost: [], seen: [] }
  for (const l of Array.isArray(lost) ? lost : []) {
    if (l && typeof l === 'object' && typeof (l as { number?: unknown }).number === 'string' && Array.isArray((l as { refundIds?: unknown }).refundIds)) out.lost.push({ number: (l as { number: string }).number, refundIds: (l as { refundIds: unknown[] }).refundIds.filter((x): x is number => typeof x === 'number') })
  }
  for (const n of Array.isArray(seen) ? seen : []) if (typeof n === 'string') out.seen.push(n)
  return out
}
/** The note an earlier row carried (the text after its "Earlier note" marker, or the whole text of a row this raiser did not write), without the "already handled" listing (that one is rebuilt from the structured list). */
function carriedNoteOf(detail: string): string {
  const text = detail.includes(EARLIER_NOTE) ? detail.slice(detail.indexOf(EARLIER_NOTE) + EARLIER_NOTE.length) : (detail.includes(FLAGGED_ROW_HEADING) ? '' : detail)
  const at = text.indexOf(SEEN_NOTE)
  // A row from before the structured list: its listing sentences are the invoices themselves (read separately), not a note.
  return (at >= 0 ? text.slice(0, at) : text).replace(/Sales invoice .+? is posted, but nothing records what became of applying the credit note\(s\) [^)]*?\)? ?to it(?: \([^)]*\))?\./g, '').trim()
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
    // Evidence is matched PER OUTCOME. While the allocation-pending marker is still set the allocation was NOT confirmed, so a record that the invoice fell back to the 813 line says nothing about the
    // credit note whose allocation failed: an invoice with both a fallback and a failed allocation, whose failure record could not be written, is still raised.
    const unconfirmed = row.storeCreditAllocationPendingAt !== null
    const proves = (outcome: AllocationOutcome) => !(unconfirmed && outcome === 'fallback')
    const seenRows = await client.refusedAction.findMany({ where: { entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: row.referenceId, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: { in: ALLOCATION_OUTCOME_GATES } }, select: { detail: true, gate: true } })
    if (seenRows.length > 0 && (invoiceNumber === '' || seenRows.some((r) => namesInvoice(r.detail, invoiceNumber) && proves(outcomeOfRefusedRow(r.gate, r.detail, invoiceNumber))))) continue
    const recorded = await client.activityLog.findMany({
      where: { entityType: 'SALES_ORDER', entityId: row.referenceId, action: { in: ALLOCATION_OUTCOME_ACTIONS } },
      select: { description: true, action: true },
    })
    if (recorded.length > 0 && (invoiceNumber === '' || recorded.some((r) => namesInvoice(r.description, invoiceNumber) && proves(ACTION_OUTCOME[r.action] ?? 'applied')))) continue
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
    // The read of the row and its upsert are one transaction holding the row's lock: an operator pressing Mark handled in between waits for it (and then finds the row changed), or committed before it (and this run reads the row as handled).
    await client.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM refused_actions WHERE entity_type = ${REFUSED_ACTION_ENTITY_SALES_ORDER} AND entity_id = ${orderId} AND action = 'XERO_STORE_CREDIT_SETTLEMENT' AND gate = 'SC_ALLOCATION_UNRECORDED' FOR UPDATE`
    const prior = await tx.refusedAction.findFirst({ where: { entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: orderId, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_ALLOCATION_UNRECORDED' }, select: { detail: true, intent: true, firstSeenAt: true, resolvedAt: true } })
    const open = prior && prior.resolvedAt === null ? prior : null
    const all = new Map<string, number[]>()
    const seen = new Set<string>()
    let note = ''
    let carried = ''
    const evidence = readEvidence(prior?.intent)
    for (const n of evidence?.seen ?? []) seen.add(n)
    if (open) {
      // Invoices flagged earlier in THIS episode (the row is still open, so nobody has handled them).
      const earlier = await tx.activityLog.findMany({ where: { entityType: 'SALES_ORDER', entityId: orderId, action: STORE_CREDIT_ALLOCATION_FLAGGED_ACTION, createdAt: { gte: open.firstSeenAt } }, select: { description: true } })
      for (const e of earlier) {
        const m = /^Sales invoice (.+?): no record of applying credit note\(s\) /.exec(e.description)
        if (m) all.set(m[1], [...new Set([...(e.description.match(/SC-(\d+)/g) ?? []).map((x) => Number(x.slice(3)))])])
      }
      // The row's own structured list too: an invoice on it whose flagged entry could not be written is still unhandled. (A row from before the list existed: read its listing sentences, with the same any-characters rule as namesInvoice.)
      const detail = open.detail ?? ''
      if (evidence) {
        for (const l of evidence.lost) if (!all.has(l.number)) all.set(l.number, l.refundIds)
      } else {
        for (const m of (detail.includes(EARLIER_NOTE) ? detail.slice(0, detail.indexOf(EARLIER_NOTE)) : detail).matchAll(/Sales invoice (.+?) is posted, but nothing records what became of applying the credit note\(s\) ([^)]*?) to it/g)) {
          if (!all.has(m[1])) all.set(m[1], [...new Set([...(m[2].match(/SC-(\d+)/g) ?? []).map((x) => Number(x.slice(3)))])])
        }
      }
      carried = carriedNoteOf(detail)
    } else if (prior) {
      // A handled row: what it covered is HANDLED. Those invoices go under "already handled, nothing to do" on the new row (never relisted with an instruction or alerted), and stay named so the finder does not raise them again.
      for (const l of evidence?.lost ?? []) seen.add(l.number)
      if (!evidence) for (const m of (prior.detail ?? '').matchAll(/Sales invoice (.+?)(?: is posted, but|: )/g)) seen.add(m[1])
      // A note the handled row carried (an invoice named only there, such as an older "applied, the record could not be written" line) is evidence too: keep it on the reopened row.
      carried = carriedNoteOf(prior.detail ?? '')
    }
    for (const n of all.keys()) seen.delete(n)
    for (const l of found) seen.delete(l.invoiceNumber)
    if (seen.size > 0 || carried) note = `${EARLIER_NOTE}${carried}${carried && seen.size > 0 ? ' ' : ''}${seen.size > 0 ? `${SEEN_NOTE}${[...seen].map((n) => `Sales invoice ${n}: already handled.`).join(' ')}` : ''}`
    for (const l of found) all.set(l.invoiceNumber, l.refundIds)
    const lines = [...all].map(([number, refundIds]) => `Sales invoice ${number} is posted, but nothing records what became of applying the credit note(s) ${creditNotes(refundIds)} to it (the worker probably stopped between the post and the allocation).`)
    await recordRefusedAction(tx, {
      entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: orderId, action: 'XERO_STORE_CREDIT_SETTLEMENT', gate: 'SC_ALLOCATION_UNRECORDED', permanence: 'PERMANENT', severity: 'HIGH',
      // A newly lost invoice on an already-alerted open row alerts again: an operator working from the first alert must see it.
      reAlert: open !== null,
      intent: { lost: [...all].map(([number, refundIds]) => ({ number, refundIds })), seen: [...seen] },
      detail: withLedgerCheck(`${FLAGGED_ROW_HEADING}${lines.join(' ')} `
        + `For each invoice named: check in Xero whether the credit was applied to it; if not, apply the credit note(s) named for it to that invoice by hand, then press Mark handled on this row (Sync > Exceptions, or Sales > Store-credit warnings). If an invoice was posted by hand with the credit booked on a liability line, do nothing for it but press Mark handled: applying the note as well would settle it twice.${note}`),
    })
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
