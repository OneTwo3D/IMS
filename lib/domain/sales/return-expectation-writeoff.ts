import { LOGGED_WMS_RETURN_ROW_FILTER, isLoggedWmsReturnRow, warehouseBookingProofBasis } from '@/lib/domain/inventory/physical-return-proof'
import { randomUUID } from 'node:crypto'
import { Prisma } from '@/app/generated/prisma/client'
import { businessDateYmd } from '@/lib/business-date'
import { recordTransitSubledgerMovement } from '@/lib/domain/accounting/transit-subledger-movement'
import { compareDecimal, roundQuantity, subtractMoney, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { deriveReturnExpectationStatus } from '@/lib/domain/workflows/return-expectation-state'
import { ReturnExpectationError } from '@/lib/domain/sales/return-expectation'
import {
  clearTransitInLedger,
  documentStreamValues,
  resolveClearingMode,
  tailValue,
  type ReceiptAccounting,
} from '@/lib/domain/sales/return-expectation-receipt'
import { postReturnWriteOffJournalTx } from '@/lib/domain/sales/return-expectation-writeoff-journal'
import type { ReturnExpectationCostEntry } from '@/lib/domain/sales/return-expectation-plan'

/**
 * RETURNS IN TRANSIT: what is still outstanding on a refund's return expectation, what has been PROVEN back, and the
 * operator's write-off of units that never come.
 *
 * OWNER RULE (2026-12-12): a physical return is proven only by
 *   (a) units booked into a QUARANTINE warehouse, or
 *   (b) units booked into a warehouse of type RESTOCK (by type only, never by name or code), or
 *   (c) a logged Fulfillable return that is not dismissed (the 3PL's returns feed, the `wms_returns_inbox`).
 * All of it comes from lib/domain/inventory/physical-return-proof.ts, the one shared rule.
 * Anything proven that way is NOT "in transit": the panel leaves it out and a write-off of it is refused. Nothing else proves a
 * return (a refund, a restock into an ordinary warehouse, a customer's word).
 *
 * HOW THE PROOF IS READ. Per order and product, the returns-inbox rows (rule c: a logged return is proof whether or not an operator has booked
 * it yet) are shared out the way the ARRIVAL shares a parcel out (return-expectation-receipt.ts), so the panel, the write-off and the arrival
 * always agree on which document owns a parcel:
 *   1. Rows an older refund used up come out first: the units a restock-at-once refund of the order booked back (RETURN_INBOUND by that
 *      SalesOrderRefund) take the earliest rows, and every document's RECEIVED units were taken from the RESTOCKED rows (the restock is what
 *      cleared them). Written-off units take no row: a parcel that turns up after a write-off belongs to whichever document is still open.
 *   2. What is left of the rows (typically NEW ones that no restock has booked in yet) proves the OPEN documents' outstanding units, oldest
 *      document first, exactly the order the arrival clears them in. There is NO date fence on these rows: a parcel the warehouse system logged before the
 *      refund existed (day 0, refund on day 2) proves that refund. Only a row that was already RESTOCKED before the document existed is
 *      fenced off for it (that restock was the earlier return's, or was adopted by the refund).
 *   3. A row adopted by a refund (refund_inbox_adoptions) never proves anything: the adoption already settled that refund.
 * Rules (a) and (b) read the booking the way production writes it. A refund routed in transit books NOTHING itself (refund-service.ts books
 * RETURN_INBOUND against the SalesOrderRefund only when it restocks at once); the units are booked when the parcel arrives, by the returns-inbox
 * restock (RETURN_INBOUND, referenceType WmsReturnsInbox, referenceId the inbox row) into the warehouse the operator picked. A row restocked into a
 * quarantine warehouse or a warehouse of type RESTOCK therefore counts as a returned parcel even where its log line was erased (rule c needs a
 * non-erased row); the same restock is what clears the document line (qtyReceived), so those units leave the outstanding quantity.
 *
 * WRITE-OFF VALUE. A line's cost snapshot is consumed from the front by arrivals (return-expectation-receipt.ts) and from the
 * BACK by write-offs, so the two never take the same units' cost. The amount journalled is cumulative like the arrival's: the
 * 2dp figure for everything written off so far less what was already journalled, and the write-off that closes the document
 * clears exactly what is left of the amount the refund posted to Stock in Transit.
 */

export const RETURN_IN_TRANSIT_ALERT_DAYS_SETTING = 'return_in_transit_alert_days'
export const RETURN_IN_TRANSIT_ALERT_DAYS_DEFAULT = 30
const DAY_MS = 24 * 60 * 60 * 1000

const OPEN_STATUSES = ['IN_TRANSIT', 'PARTIALLY_RECEIVED', 'PARTIALLY_WRITTEN_OFF'] as const

export type Client = Pick<Prisma.TransactionClient, 'returnExpectationLine' | 'wmsReturnsInbox' | 'stockMovement' | 'salesOrderRefund' | 'setting'>

/** Days after which an open return raises the alert. A missing, non-numeric or non-positive setting reads as the default. */
export async function readReturnInTransitAlertDays(client: Pick<Prisma.TransactionClient, 'setting'>): Promise<number> {
  const row = await client.setting.findUnique({ where: { key: RETURN_IN_TRANSIT_ALERT_DAYS_SETTING }, select: { value: true } })
  const parsed = Number((row?.value ?? '').replace(/"/g, '').trim())
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 3650 ? parsed : RETURN_IN_TRANSIT_ALERT_DAYS_DEFAULT
}

export function ageInDays(createdAt: Date, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - createdAt.getTime()) / DAY_MS))
}

function parseSnapshot(snapshot: unknown): ReturnExpectationCostEntry[] {
  if (!Array.isArray(snapshot)) throw new ReturnExpectationError('snapshot_unreadable')
  return snapshot.map((raw) => {
    const entry = raw as Record<string, unknown>
    if (typeof entry?.qty !== 'string') throw new ReturnExpectationError('snapshot_unreadable')
    return {
      qty: entry.qty,
      unitCostBase: typeof entry.unitCostBase === 'string' ? entry.unitCostBase : null,
      poLineId: typeof entry.poLineId === 'string' ? entry.poLineId : null,
      sourceCostLayerId: typeof entry.sourceCostLayerId === 'string' ? entry.sourceCostLayerId : null,
    }
  })
}

export { tailValue }

export type InTransitLine = {
  lineId: string
  expectationId: string
  reference: string
  orderId: string
  orderReference: string
  refundId: string
  creditNoteNumber: string | null
  productId: string
  sku: string
  status: string
  valued: boolean
  createdAt: Date
  ageDays: number
  qty: Decimal
  qtyReceived: Decimal
  qtyWrittenOff: Decimal
  /** Units neither received nor written off. */
  qtyOutstanding: Decimal
  /** Of those, units proven back by the owner rule (not in transit any more, awaiting their booking). */
  qtyProvenReturned: Decimal
  /** Outstanding less proven: the units a write-off may take. */
  qtyInTransit: Decimal
  /** Value of the in-transit units at the refund's own cost, 6dp (the tail of the snapshot). */
  valueInTransit: Decimal
}

export type LineRow = {
  id: string
  expectationId: string
  /** The refund line the document line came from (selected by LINE_SELECT). */
  refundLineId?: string
  productId: string
  sku: string
  qty: Prisma.Decimal
  qtyReceived: Prisma.Decimal
  qtyWrittenOff: Prisma.Decimal
  costSnapshot: unknown
  createdAt: Date
  expectation: {
    id: string
    reference: string
    orderId: string
    refundId: string
    status: string
    valuedAt: Date | null
    createdAt: Date
    order: { orderNumber: string | null; externalOrderNumber: string | null }
    refund: { creditNoteNumber: string | null }
  }
}

export const LINE_SELECT = {
  id: true,
  expectationId: true,
  refundLineId: true,
  productId: true,
  sku: true,
  qty: true,
  qtyReceived: true,
  qtyWrittenOff: true,
  costSnapshot: true,
  createdAt: true,
  expectation: {
    select: {
      id: true,
      reference: true,
      orderId: true,
      refundId: true,
      status: true,
      valuedAt: true,
      createdAt: true,
      order: { select: { orderNumber: true, externalOrderNumber: true } },
      refund: { select: { creditNoteNumber: true } },
    },
  },
} as const

export type ProofWarehouseRef = { type?: string | null; name?: string | null; code?: string | null } | null

/** A returns-inbox row, as the allocation reads it. `at` is when the parcel reached the warehouse (receivedAt, else when it was logged); `restockedAt` is when an operator booked it in (RESTOCKED rows). */
export type ProofInboxRow = { id: string; orderId: string | null; productId: string | null; qty: DecimalInput | null; status: string; erasedAt?: Date | null; at: Date; restockedAt?: Date | null }

/** Statuses an operator resolves a row to WITHOUT booking it back in: the parcel was dealt with some other way, so a row resolved before a document existed is not that document's return. */
const RESOLVED_WITHOUT_RESTOCK = ['REPLACED', 'REFUNDED_ONLY', 'INSPECT'] as const

/** A RETURN_INBOUND booking by a restock-at-once refund (referenceType SalesOrderRefund): the units that refund booked back itself. */
export type ProofBooking = { orderId: string; refundId: string; productId: string; qty: DecimalInput; /** When the refund was made: a booking never takes a row logged once a LATER document of the order and product existed (that parcel is the document's). Absent: no fence. */ refundCreatedAt?: Date | null }

export type ProofInput = {
  inboxRows: ProofInboxRow[]
  bookings: ProofBooking[]
  /** The warehouse each RESTOCKED inbox row was booked into (RETURN_INBOUND, referenceType WmsReturnsInbox), for rules (a) and (b). */
  inboxBookings?: ReadonlyMap<string, ProofWarehouseRef>
}

export const proofKey = (orderId: string, productId: string) => `${orderId}\u0000${productId}`

/**
 * Allocate proof to document lines. `lines` is EVERY line of the orders' documents (closed ones too: a received line used up the rows its
 * restock booked), ordered oldest document first. Returns the units each OPEN line has proven back that are still outstanding. Pure; see the
 * header for the rules.
 */
export function allocateProofToLines(lines: readonly LineRow[], input: ProofInput): Map<string, Decimal> {
  type Pooled = { at: Date; resolvedAt: Date | null; restocked: boolean; fenceable: boolean; id: string; left: Decimal }
  const pools = new Map<string, Pooled[]>()
  for (const row of input.inboxRows) {
    if (!row.orderId || !row.productId || row.qty == null) continue
    const restocked = row.status === 'RESTOCKED'
    // Rule (c): a logged row. Rules (a)/(b): a row booked into quarantine or a RESTOCK-type warehouse counts even where the log line was erased.
    const counts = isLoggedWmsReturnRow(row) || (restocked && warehouseBookingProofBasis(input.inboxBookings?.get(row.id) ?? {}) != null)
    if (!counts) continue
    const key = proofKey(row.orderId, row.productId)
    const pool = pools.get(key) ?? []
    // A RESTOCKED row with no resolve time is dated by its arrival; a row resolved WITHOUT a restock is fenced only when it says when.
    const fenceable = restocked || ((RESOLVED_WITHOUT_RESTOCK as readonly string[]).includes(row.status) && row.restockedAt != null)
    pool.push({ at: row.at, resolvedAt: row.restockedAt ?? (restocked ? row.at : null), restocked, fenceable, id: row.id, left: toDecimal(row.qty) })
    pools.set(key, pool)
  }
  for (const pool of pools.values()) pool.sort((a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id))
  // A restock-at-once refund booked its units back itself: they used up the earliest rows and prove nothing for a document. It takes only rows
  // logged before the NEXT document of the order and product existed: a parcel logged after that is the document's, which is also what the arrival
  // does (open documents clear before a booking nets the remainder), so the panel, the write-off and the arrival agree.
  for (const booking of input.bookings) {
    let toTake = toDecimal(booking.qty)
    const bookingKey = proofKey(booking.orderId, booking.productId)
    let fenceAt: number | null = null
    if (booking.refundCreatedAt) {
      for (const line of lines) {
        if (proofKey(line.expectation.orderId, line.productId) !== bookingKey) continue
        const created = line.expectation.createdAt.getTime()
        if (created > booking.refundCreatedAt.getTime() && (fenceAt === null || created < fenceAt)) fenceAt = created
      }
    }
    for (const pooled of pools.get(bookingKey) ?? []) {
      if (toTake.lte(0)) break
      if (fenceAt !== null && pooled.at.getTime() >= fenceAt) continue
      const take = pooled.left.lt(toTake) ? pooled.left : toTake
      pooled.left = pooled.left.sub(take)
      toTake = toTake.sub(take)
    }
  }
  // A row already RESTOCKED (or resolved without a restock: replaced, refunded only, inspected) before the document existed was an earlier return's
  // (or was adopted by the refund): not this document's. NEW, UNDER_REVIEW and QUARANTINED rows are never fenced.
  const eligible = (pooled: Pooled, line: LineRow) => pooled.left.gt(0) && !(pooled.fenceable && pooled.resolvedAt != null && pooled.resolvedAt.getTime() < line.expectation.createdAt.getTime())
  // Pass 1: the units each document RECEIVED were taken from the rows that were restocked, oldest document first.
  for (const line of lines) {
    let used = toDecimal(line.qtyReceived)
    for (const pooled of pools.get(proofKey(line.expectation.orderId, line.productId)) ?? []) {
      if (used.lte(0)) break
      if (!pooled.restocked || !eligible(pooled, line)) continue
      const take = pooled.left.lt(used) ? pooled.left : used
      pooled.left = pooled.left.sub(take)
      used = used.sub(take)
    }
  }
  // Pass 2: what is left of the rows (not yet booked in, or booked in after the document existed) proves the OPEN documents' outstanding units, oldest first (the arrival's order).
  const out = new Map<string, Decimal>()
  for (const line of lines) {
    out.set(line.id, toDecimal(0))
    if (!(OPEN_STATUSES as readonly string[]).includes(line.expectation.status)) continue
    const outstandingRaw = subtractMoney(subtractMoney(line.qty, line.qtyReceived), line.qtyWrittenOff)
    let want = outstandingRaw.gt(0) ? outstandingRaw : toDecimal(0)
    let covered = toDecimal(0)
    for (const pooled of pools.get(proofKey(line.expectation.orderId, line.productId)) ?? []) {
      if (want.lte(0)) break
      if (!eligible(pooled, line)) continue
      const take = pooled.left.lt(want) ? pooled.left : want
      pooled.left = pooled.left.sub(take)
      want = want.sub(take)
      covered = covered.add(take)
    }
    out.set(line.id, covered)
  }
  return out
}

export async function loadProof(client: Client, lines: readonly LineRow[]): Promise<Map<string, Decimal>> {
  if (lines.length === 0) return new Map()
  const orderIds = [...new Set(lines.map((line) => line.expectation.orderId))]
  const productIds = [...new Set(lines.map((line) => line.productId))]
  const warehouseSelect = { select: { type: true, name: true, code: true } } as const
  // Only refunds that restocked AT ONCE book a RETURN_INBOUND against themselves; a refund with a return document books nothing until the parcel arrives.
  const refunds = await client.salesOrderRefund.findMany({
    where: { orderId: { in: orderIds }, returnExpectation: { is: null } },
    select: { id: true, orderId: true, createdAt: true },
  })
  const refundById = new Map(refunds.map((refund) => [refund.id, refund]))
  const [inboxRows, movements] = await Promise.all([
    client.wmsReturnsInbox.findMany({
      // Logged rows (rule c) and restocked rows (their booking may prove them under rules a/b even where the log line was erased).
      where: { orderId: { in: orderIds }, productId: { in: productIds }, refundAdoptions: { none: {} }, OR: [LOGGED_WMS_RETURN_ROW_FILTER, { status: 'RESTOCKED' }] },
      select: { id: true, orderId: true, productId: true, qty: true, status: true, erasedAt: true, receivedAt: true, createdAt: true, resolvedAt: true },
    }),
    client.stockMovement.findMany({
      where: { type: 'RETURN_INBOUND', referenceType: 'SalesOrderRefund', referenceId: { in: refunds.map((refund) => refund.id) }, productId: { in: productIds } },
      select: { referenceId: true, productId: true, qty: true },
    }),
  ])
  const restockedIds = inboxRows.filter((row) => row.status === 'RESTOCKED').map((row) => row.id)
  const inboxMovements = restockedIds.length === 0 ? [] : await client.stockMovement.findMany({
    where: { type: 'RETURN_INBOUND', referenceType: 'WmsReturnsInbox', referenceId: { in: restockedIds } },
    select: { referenceId: true, toWarehouse: warehouseSelect },
  })
  const inboxBookings = new Map<string, ProofWarehouseRef>()
  for (const movement of inboxMovements) {
    if (!movement.referenceId) continue
    // A row booked into several warehouses counts once any of them is a proof warehouse.
    const known = inboxBookings.get(movement.referenceId)
    if (!known || warehouseBookingProofBasis(known ?? {}) == null) inboxBookings.set(movement.referenceId, movement.toWarehouse)
  }
  const bookings: ProofBooking[] = movements.flatMap((movement) => {
    const refund = movement.referenceId ? refundById.get(movement.referenceId) : undefined
    if (!refund) return []
    return [{ orderId: refund.orderId, refundId: refund.id, productId: movement.productId, qty: movement.qty, refundCreatedAt: refund.createdAt }]
  })
  return allocateProofToLines(lines, {
    inboxRows: inboxRows.map((row) => ({ id: row.id, orderId: row.orderId, productId: row.productId, qty: row.qty, status: row.status, erasedAt: row.erasedAt, at: row.receivedAt ?? row.createdAt, restockedAt: row.resolvedAt })),
    bookings,
    inboxBookings,
  })
}

/**
 * Work out what is still in transit on the OPEN lines. `lines` is every line of the orders' documents ordered oldest document first
 * (so the allocation matches the arrival's order); `provenByLine` is `allocateProofToLines`. Pure.
 */
export function positionLines(lines: readonly LineRow[], provenByLine: ReadonlyMap<string, Decimal>, now: Date): InTransitLine[] {
  const out: InTransitLine[] = []
  for (const line of lines) {
    if (!(OPEN_STATUSES as readonly string[]).includes(line.expectation.status)) continue
    const outstandingRaw = subtractMoney(subtractMoney(line.qty, line.qtyReceived), line.qtyWrittenOff)
    const outstanding = outstandingRaw.gt(0) ? outstandingRaw : toDecimal(0)
    const provenRaw = provenByLine.get(line.id) ?? toDecimal(0)
    const proven = provenRaw.lt(outstanding) ? provenRaw : outstanding
    const inTransit = outstanding.sub(proven)
    const end = subtractMoney(line.qty, line.qtyWrittenOff)
    const entries = parseSnapshot(line.costSnapshot)
    out.push({
      lineId: line.id,
      expectationId: line.expectationId,
      reference: line.expectation.reference,
      orderId: line.expectation.orderId,
      orderReference: line.expectation.order.orderNumber ?? line.expectation.order.externalOrderNumber ?? line.expectation.orderId,
      refundId: line.expectation.refundId,
      creditNoteNumber: line.expectation.refund.creditNoteNumber,
      productId: line.productId,
      sku: line.sku,
      status: line.expectation.status,
      valued: line.expectation.valuedAt != null,
      createdAt: line.expectation.createdAt,
      ageDays: ageInDays(line.expectation.createdAt, now),
      qty: toDecimal(line.qty),
      qtyReceived: toDecimal(line.qtyReceived),
      qtyWrittenOff: toDecimal(line.qtyWrittenOff),
      qtyOutstanding: outstanding,
      qtyProvenReturned: proven,
      qtyInTransit: inTransit,
      valueInTransit: inTransit.gt(0) ? tailValue(entries, end, inTransit) : toDecimal(0),
    })
  }
  return out
}

export const LINE_ORDER = [
  { expectation: { createdAt: 'asc' as const } },
  { expectation: { id: 'asc' as const } },
  { createdAt: 'asc' as const },
  { id: 'asc' as const },
]

/** Position every OPEN line of the orders (or of one document) with proof applied. Whole-order scope, closed documents included, so the allocation matches the arrival's. */
async function loadPositions(client: Client, scope: { orderIds?: string[]; expectationId?: string }, now: Date): Promise<InTransitLine[]> {
  let orderIds = scope.orderIds
  if (!orderIds) {
    const doc = await client.returnExpectationLine.findFirst({ where: { expectationId: scope.expectationId }, select: { expectation: { select: { orderId: true } } } })
    orderIds = doc ? [doc.expectation.orderId] : []
  }
  if (orderIds.length === 0) return []
  const lines = (await client.returnExpectationLine.findMany({
    where: { expectation: { orderId: { in: orderIds } } },
    select: LINE_SELECT,
    orderBy: LINE_ORDER,
  })) as unknown as LineRow[]
  return positionLines(lines, await loadProof(client, lines), now)
}

export type ReturnsInTransitFilter = {
  /** Order number, credit note or return reference, or SKU (case-insensitive substring). */
  query?: string
  /** Only documents at least this many days old. */
  minAgeDays?: number
  /** Only documents at or past the alert age. */
  overdueOnly?: boolean
  /** Include lines whose outstanding units are all proven returned (not in transit; waiting for their booking). Default false. */
  includeProven?: boolean
  now?: Date
  limit?: number
}

export type ReturnsInTransitResult = {
  rows: InTransitLine[]
  alertDays: number
  totals: { lines: number; qtyInTransit: Decimal; valueInTransit: Decimal; overdueLines: number }
  truncated: boolean
}

/** The "Returns in transit" panel: open return documents, one row per line, with the proof rule applied. */
export async function listReturnsInTransit(client: Client, filter: ReturnsInTransitFilter = {}): Promise<ReturnsInTransitResult> {
  const now = filter.now ?? new Date()
  const alertDays = await readReturnInTransitAlertDays(client)
  const openOrders = await client.returnExpectationLine.findMany({
    where: { expectation: { status: { in: [...OPEN_STATUSES] } } },
    select: { expectation: { select: { orderId: true } } },
    distinct: ['expectationId'],
  })
  const orderIds = [...new Set(openOrders.map((row) => row.expectation.orderId))]
  const all = await loadPositions(client, { orderIds }, now)
  const needle = filter.query?.trim().toLowerCase()
  const rows = all.filter((row) => {
    if (!filter.includeProven && row.qtyInTransit.lte(0)) return false
    if (filter.includeProven && row.qtyOutstanding.lte(0)) return false
    if (filter.minAgeDays != null && row.ageDays < filter.minAgeDays) return false
    if (filter.overdueOnly && row.ageDays < alertDays) return false
    if (needle) {
      const hay = [row.orderReference, row.reference, row.creditNoteNumber ?? '', row.sku].join(' ').toLowerCase()
      if (!hay.includes(needle)) return false
    }
    return true
  })
  rows.sort((a, b) => b.ageDays - a.ageDays || a.reference.localeCompare(b.reference) || a.sku.localeCompare(b.sku))
  const limit = filter.limit ?? 500
  const shown = rows.slice(0, limit)
  return {
    rows: shown,
    alertDays,
    totals: {
      lines: rows.length,
      qtyInTransit: rows.reduce((sum, row) => sum.add(row.qtyInTransit), toDecimal(0)),
      valueInTransit: rows.reduce((sum, row) => sum.add(row.valueInTransit), toDecimal(0)),
      overdueLines: rows.filter((row) => row.ageDays >= alertDays).length,
    },
    truncated: rows.length > shown.length,
  }
}

export type OverdueReturnDocument = {
  expectationId: string
  reference: string
  orderId: string
  orderReference: string
  ageDays: number
  thresholdDays: number
  lines: Array<{ sku: string; qtyInTransit: string; valueInTransit: string }>
  qtyInTransit: string
  valueInTransit: string
}

/**
 * Documents whose units are still in transit (proof rule applied) AFTER the alert age: one entry per document. A document is
 * overdue when its age in whole days is at least the threshold (30 days old alerts, 29 does not).
 */
export async function findOverdueReturnsInTransit(client: Client, options: { now?: Date } = {}): Promise<OverdueReturnDocument[]> {
  const now = options.now ?? new Date()
  const { rows, alertDays } = await listReturnsInTransit(client, { now, overdueOnly: true, limit: Number.MAX_SAFE_INTEGER })
  const byDoc = new Map<string, OverdueReturnDocument>()
  for (const row of rows) {
    let doc = byDoc.get(row.expectationId)
    if (!doc) {
      doc = {
        expectationId: row.expectationId,
        reference: row.reference,
        orderId: row.orderId,
        orderReference: row.orderReference,
        ageDays: row.ageDays,
        thresholdDays: alertDays,
        lines: [],
        qtyInTransit: '0',
        valueInTransit: '0',
      }
      byDoc.set(row.expectationId, doc)
    }
    doc.lines.push({ sku: row.sku, qtyInTransit: row.qtyInTransit.toFixed(6), valueInTransit: row.valueInTransit.toFixed(6) })
    doc.qtyInTransit = toDecimal(doc.qtyInTransit).add(row.qtyInTransit).toFixed(6)
    doc.valueInTransit = toDecimal(doc.valueInTransit).add(row.valueInTransit).toFixed(6)
  }
  return [...byDoc.values()]
}

// ---------------------------------------------------------------------------------------------------------------------
// WRITE-OFF
// ---------------------------------------------------------------------------------------------------------------------

export type WriteOffLineRequest = { lineId: string; qty: DecimalInput }

export type WriteOffPlanLine = { lineId: string; sku: string; qty: Decimal; valueBase: Decimal; writtenOffAfter: Decimal; entries: ReturnExpectationCostEntry[] }

/**
 * Decide a write-off against the document's positioned lines. Pure. REFUSES (never trims) a quantity above what is in transit, with
 * a distinct code when the shortfall is units that were proven returned.
 */
export function planReturnWriteOff(
  positions: readonly InTransitLine[],
  snapshots: ReadonlyMap<string, unknown>,
  requests: readonly WriteOffLineRequest[],
): WriteOffPlanLine[] {
  if (requests.length === 0) throw new ReturnExpectationError('writeoff_nothing_selected')
  const seen = new Set<string>()
  const plan: WriteOffPlanLine[] = []
  for (const request of requests) {
    if (seen.has(request.lineId)) throw new ReturnExpectationError('writeoff_quantity_invalid')
    seen.add(request.lineId)
    const qty = toDecimal(request.qty)
    if (!qty.isFinite() || qty.lte(0) || compareDecimal(roundQuantity(qty, 6), qty) !== 0) throw new ReturnExpectationError('writeoff_quantity_invalid')
    const position = positions.find((p) => p.lineId === request.lineId)
    if (!position) throw new ReturnExpectationError('writeoff_line_not_on_document')
    if (qty.gt(position.qtyInTransit)) {
      throw new ReturnExpectationError(
        qty.lte(position.qtyOutstanding) && position.qtyProvenReturned.gt(0) ? 'writeoff_already_proven_returned' : 'writeoff_exceeds_in_transit',
      )
    }
    const end = subtractMoney(position.qty, position.qtyWrittenOff)
    const entries = parseSnapshot(snapshots.get(request.lineId))
    plan.push({
      lineId: position.lineId,
      sku: position.sku,
      qty: roundQuantity(qty, 6),
      valueBase: tailValue(entries, end, qty),
      writtenOffAfter: position.qtyWrittenOff.add(qty),
      entries,
    })
  }
  return plan
}

export type WriteOffResult = {
  writeOffId: string
  expectationId: string
  /** True when this call found its own earlier confirmation (same requestKey) and did nothing. */
  replayed: boolean
  status: string
  valueBase: string
  journalAmount: string
  /** `nothing_to_post`: the write-off was recorded but no cent was owed yet (a sub-penny part carried forward, or nothing left on a closing write-off), so no journal exists. */
  ledgerOutcome: 'journalled' | 'no_ledger_effect' | 'nothing_to_post'
}

export const WRITE_OFF_REASON_MAX_LENGTH = 500
export const WRITE_OFF_REASON_MIN_LENGTH = 5

/** The operator-readable text for each refusal. Closed codes only: nothing in them is customer data. */
export function describeWriteOffRefusal(code: ReturnExpectationError['code']): string | null {
  switch (code) {
    case 'writeoff_reason_required': return `Give a reason of at least ${WRITE_OFF_REASON_MIN_LENGTH} characters.`
    case 'writeoff_nothing_selected': return 'Choose at least one line and a quantity to write off.'
    case 'writeoff_quantity_invalid': return 'Each quantity must be a positive number (up to 6 decimal places), once per line.'
    case 'writeoff_line_not_on_document': return 'That line is not an open line of this return document.'
    case 'writeoff_document_not_valued': return 'This return document has not been valued yet (its refund accounting is still being staged). Try again once it has.'
    case 'writeoff_document_closed': return 'This return document is already closed: nothing is outstanding on it.'
    case 'writeoff_exceeds_in_transit': return 'More units than are still in transit were chosen. Nothing was written off.'
    case 'writeoff_already_proven_returned': return 'Some of those units are already proven returned (booked into quarantine or the restock warehouse, or logged as a Fulfillable return). A returned parcel cannot be written off: book it in from the returns inbox instead. Nothing was written off.'
    case 'writeoff_request_key_reused': return 'This confirmation was already used for a different return document. Reopen the dialog and confirm again.'
    case 'writeoff_accounts_not_configured': return 'The Stock in Transit or Cost of goods sold account is not mapped, so the write-off journal cannot be posted. Nothing was written off.'
    case 'writeoff_journal_not_configured': return 'The inventory adjustment journal is switched off in the accounting settings, so the write-off journal cannot be posted and the value would stay in Stock in Transit. Switch it on, then write the units off. Nothing was written off.'
    case 'writeoff_journal_held': return 'The inventory adjustment journal is held (another writer owns it right now), so the journal that moves this value out of Stock in Transit cannot be posted. Nothing was written off or received; try again once the hold has ended.'
    case 'writeoff_journal_refused': return 'The accounting system refused the write-off journal. Nothing was written off; try again once the cause is cleared.'
    case 'awaiting_accounting': return 'Accounting is off or another ledger is active than the one this refund posted to, so the write-off cannot be posted. Nothing was written off.'
    case 'awaiting_refund_journal': return 'The refund journal that put these goods in transit is not queued or proven yet, so the write-off is held. Nothing was written off.'
    case 'awaiting_refund_valuation': return 'The refund has not been valued yet. Nothing was written off.'
    default: return null
  }
}

/**
 * Write units of a return document off: they never came back. Runs inside the caller's transaction, which must already hold the
 * order lock. Refuses what the owner rule says was proven returned. Posts DR Cost of goods sold / CR Stock in Transit at the
 * in-transit cost through the ordinary enqueue (so the producer hold decides live, shadow or nothing), records the matching
 * negative CUSTOMER_RETURN_IN_TRANSIT sub-ledger row in the same transaction and keeps an audit row.
 *
 * IDEMPOTENT: `requestKey` identifies one confirmation. A second call with the same key returns the first result and writes
 * nothing; a call with a new key finds the units already consumed and refuses.
 */
export async function writeOffReturnExpectationTx(
  tx: Prisma.TransactionClient,
  params: {
    expectationId: string
    requestKey: string
    userId: string | null
    reason: string
    lines: readonly WriteOffLineRequest[]
    accounting: ReceiptAccounting
    now?: Date
  },
): Promise<WriteOffResult> {
  const now = params.now ?? new Date()
  const reason = params.reason.trim()

  const prior = await tx.returnExpectationWriteOff.findUnique({ where: { requestKey: params.requestKey } })
  if (prior) {
    if (prior.expectationId !== params.expectationId) throw new ReturnExpectationError('writeoff_request_key_reused')
    const doc = await tx.returnExpectation.findUniqueOrThrow({ where: { id: prior.expectationId }, select: { status: true } })
    return {
      writeOffId: prior.id,
      expectationId: prior.expectationId,
      replayed: true,
      status: doc.status,
      valueBase: prior.valueBase.toFixed(6),
      journalAmount: prior.journalAmount.toFixed(2),
      ledgerOutcome: prior.ledgerOutcome === 'journalled' ? 'journalled' : prior.ledgerOutcome === 'nothing_to_post' ? 'nothing_to_post' : 'no_ledger_effect',
    }
  }
  if (reason.length < WRITE_OFF_REASON_MIN_LENGTH || reason.length > WRITE_OFF_REASON_MAX_LENGTH) throw new ReturnExpectationError('writeoff_reason_required')

  // Lock the document's lines, then read everything under the lock.
  await tx.$queryRaw`SELECT id FROM return_expectation_lines WHERE expectation_id = ${params.expectationId} ORDER BY id FOR UPDATE`
  const expectation = await tx.returnExpectation.findUnique({
    where: { id: params.expectationId },
    select: {
      id: true, reference: true, orderId: true, refundId: true, status: true, valuedAt: true,
      transitJournalKey: true, transitDebitBase: true, transitClearedAmount: true, transitWrittenOffAmount: true,
    },
  })
  if (!expectation) throw new ReturnExpectationError('writeoff_line_not_on_document')
  if (expectation.valuedAt == null) throw new ReturnExpectationError('writeoff_document_not_valued')
  if (!(OPEN_STATUSES as readonly string[]).includes(expectation.status)) throw new ReturnExpectationError('writeoff_document_closed')

  const positions = (await loadPositions(tx, { orderIds: [expectation.orderId] }, now)).filter((p) => p.expectationId === expectation.id)
  const snapshotRows = await tx.returnExpectationLine.findMany({ where: { expectationId: expectation.id }, select: { id: true, costSnapshot: true } })
  const plan = planReturnWriteOff(positions, new Map(snapshotRows.map((row) => [row.id, row.costSnapshot])), params.lines)

  // The ledger side is decided BEFORE anything is written (the same rule as the arrival), so a hold leaves nothing behind.
  const mode = await resolveClearingMode(tx, expectation.id, params.accounting)

  const writeOffId = randomUUID()
  const valueBase = plan.reduce((sum, line) => sum.add(line.valueBase), toDecimal(0))
  for (const line of plan) {
    await tx.returnExpectationLine.update({ where: { id: line.lineId }, data: { qtyWrittenOff: { increment: line.qty.toFixed(6) } } })
  }
  const lines = await tx.returnExpectationLine.findMany({
    where: { expectationId: expectation.id },
    select: { id: true, qty: true, qtyReceived: true, qtyWrittenOff: true, costSnapshot: true },
  })
  const status = deriveReturnExpectationStatus(lines)
  const closes = status === 'RECEIVED' || status === 'WRITTEN_OFF'
  await tx.returnExpectation.update({ where: { id: expectation.id }, data: { status, closedAt: closes ? now : null } })

  let ledgerOutcome: WriteOffResult['ledgerOutcome'] = 'no_ledger_effect'
  let journalAmount = toDecimal(0)
  let journalKey: string | null = null

  if (mode.kind === 'none') {
    if (mode.record) {
      await tx.activityLog.create({
        data: {
          entityType: 'SALES_ORDER', entityId: expectation.refundId, action: 'return_expectation_writeoff_debit_not_posted', tag: 'accounting', level: 'WARNING',
          description: 'Units of a return were written off for a refund whose Stock in Transit debit was never posted (cancelled or shadowed), so no write-off journal was queued.',
          metadata: { expectationId: expectation.id, writeOffId },
        },
      })
    }
  } else if (expectation.transitJournalKey != null && expectation.transitDebitBase != null) {
    // Cumulative, like the arrival: everything written off so far (2dp) less what was journalled. EACH UNIT'S VALUE GOES TO THE ACCOUNT OF
    // WHAT HAPPENED TO THAT UNIT (arrived: Inventory, written off: Cost of goods sold), journalled or not. The write-off that closes the
    // document therefore (1) clears to Inventory what arrivals earned but could not journal, then (2) writes off to COGS the posted
    // amount less the arrived value (journalled or not) and less what earlier write-offs journalled.
    const { arrived, writtenOff } = documentStreamValues(lines)
    const arrivedTarget = roundQuantity(arrived, 2)
    const postedCents = roundQuantity(expectation.transitDebitBase, 2)
    const journalDate = businessDateYmd(now)
    if (closes) {
      const owedInventory = subtractMoney(arrivedTarget, expectation.transitClearedAmount)
      if (compareDecimal(owedInventory, 0) > 0) {
        await clearTransitInLedger(tx, {
          expectation: { id: expectation.id, reference: expectation.reference, refundId: expectation.refundId },
          inboxId: `catchup-${writeOffId}`,
          amount: owedInventory.toNumber(),
          subledgerBase: owedInventory,
          arrivedAt: now,
          accounting: params.accounting,
          connector: mode.connector,
        })
        const cleared = await tx.returnExpectation.findUniqueOrThrow({ where: { id: expectation.id }, select: { transitClearedAmount: true } })
        // The catch-up took no journal (a shadow): closing the document now would strand the arrived units' value in Stock in Transit for good, because a closed document can
        // never be reached by an arrival or a write-off again. Refuse; nothing is written, and the operator retries once the hold ends.
        if (compareDecimal(cleared.transitClearedAmount, expectation.transitClearedAmount) === 0) throw new ReturnExpectationError('writeoff_journal_held')
      }
    }
    const cents = closes
      ? subtractMoney(subtractMoney(postedCents, arrivedTarget), expectation.transitWrittenOffAmount)
      : subtractMoney(roundQuantity(writtenOff, 2), expectation.transitWrittenOffAmount)

    // The sub-ledger equals the journal, except that the closing write-off also takes the sub-penny residue so the document's rows net to zero.
    const rowPrefixes = [`return-expectation-receipt:${expectation.id}:`, `return-expectation-writeoff:${expectation.id}:`]
    let subledgerBase = cents
    if (closes) {
      const clearedSoFar = await tx.transitSubledgerMovement.aggregate({
        where: { sourceType: 'CUSTOMER_RETURN_IN_TRANSIT', sourceRef: expectation.refundId, OR: rowPrefixes.map((p) => ({ idempotencyKey: { startsWith: p } })) },
        _sum: { baseDelta: true },
      })
      subledgerBase = subtractMoney(expectation.transitDebitBase, subtractMoney(0, clearedSoFar._sum.baseDelta ?? 0))
    }
    if (compareDecimal(cents, 0) <= 0) {
      if (closes && compareDecimal(subledgerBase, 0) !== 0) {
        await recordTransitSubledgerMovement(tx, {
          sourceType: 'CUSTOMER_RETURN_IN_TRANSIT',
          sourceRef: expectation.refundId,
          idempotencyKey: `return-expectation-writeoff:${expectation.id}:${writeOffId}:residue`,
          baseDelta: subledgerBase.neg(),
          journalDate,
        })
      }
      // No journal exists for this write-off: say so, never 'journalled'.
      ledgerOutcome = 'nothing_to_post'
    } else {
      const posted = await postReturnWriteOffJournalTx(tx, {
        expectation: { id: expectation.id, reference: expectation.reference, refundId: expectation.refundId },
        keyId: writeOffId,
        cents,
        subledgerBase,
        journalDate,
        connector: mode.connector,
      })
      if (posted.kind === 'journalled') {
        ledgerOutcome = 'journalled'
        journalAmount = cents
        journalKey = posted.idempotencyKey
      } else if (posted.kind === 'not_configured') {
        // The journal type is switched off: accepting the write-off would close units whose value nothing can ever move out of transit.
        throw new ReturnExpectationError('writeoff_journal_not_configured')
      } else if (closes) {
        // A shadow on the CLOSING write-off: the document would close with the rest of its value still in Stock in Transit, and a closed document is out of
        // reach of every later arrival and write-off. Refuse instead (nothing is written); the write-off can be repeated once the hold has ended.
        throw new ReturnExpectationError('writeoff_journal_held')
      } else {
        await tx.activityLog.create({
          data: {
            entityType: 'SALES_ORDER', entityId: expectation.refundId, action: 'return_expectation_writeoff_not_journalled', tag: 'accounting', level: 'WARNING',
            description: 'Units of a return were written off but the ledger took no entry for it (the posting is held by the outbound writer switch), so no write-off journal was sent. The document is still open: the arrival or write-off that closes it posts what is still owed.',
            metadata: { expectationId: expectation.id, writeOffId },
          },
        })
      }
    }
  }

  await tx.returnExpectationWriteOff.create({
    data: {
      id: writeOffId,
      expectationId: expectation.id,
      requestKey: params.requestKey,
      userId: params.userId,
      reason,
      lines: plan.map((line) => ({ lineId: line.lineId, sku: line.sku, qty: line.qty.toFixed(6), valueBase: line.valueBase.toFixed(6) })),
      valueBase: valueBase.toFixed(6),
      journalAmount: journalAmount.toFixed(2),
      journalKey,
      ledgerOutcome,
    },
  })
  await tx.activityLog.create({
    data: {
      userId: params.userId,
      entityType: 'SALES_ORDER',
      entityId: expectation.orderId,
      action: 'return_expectation_written_off',
      tag: 'inventory',
      level: 'INFO',
      description: `Wrote off returned goods that never arrived (${expectation.reference}): ${plan.map((line) => `${line.qty.toFixed(0) === line.qty.toString() ? line.qty.toFixed(0) : line.qty.toString()} x ${line.sku}`).join(', ')}. Reason: ${reason}`,
      metadata: { expectationId: expectation.id, writeOffId, valueBase: valueBase.toFixed(6), journalAmount: journalAmount.toFixed(2), ledgerOutcome, status },
    },
  })

  return { writeOffId, expectationId: expectation.id, replayed: false, status, valueBase: valueBase.toFixed(6), journalAmount: journalAmount.toFixed(2), ledgerOutcome }
}
