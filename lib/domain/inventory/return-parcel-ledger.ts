/**
 * RETURN PARCEL LEDGER: the ONE claim model behind "which refund does this logged return parcel belong to?".
 *
 * A logged Fulfillable (warehouse system) return is a PARCEL. One parcel can stand behind ONE refunded unit, never two. Three readers
 * used to each work out for themselves who owned a parcel (the backorder gate, the write-off / panel allocation, the arrival), and every
 * review round found another ordering in which two of them disagreed and one parcel proved two refunds. They now all read THIS ledger:
 *
 *   loggedWmsReturnUnitsAvailable / splitReturnedProductsByProof (lib/domain/inventory/physical-return-proof.ts)  the backorder gate
 *   loadProof (lib/domain/sales/return-expectation-writeoff.ts)                                                    the panel and the write-off
 *   receiveReturnAgainstExpectationsTx (lib/domain/sales/return-expectation-receipt.ts)                            the arrival
 *
 * PER (ORDER, PRODUCT), in COMPONENT units (a kit refund counts its components):
 *
 *   PARCELS    the returns-inbox rows that are logged: not erased, not dismissed, not ADOPTED by a refund (an adopted row belongs to its
 *              adopter). Ordered by when the parcel reached the warehouse (receivedAt, else when it was logged), then id.
 *   CLAIMANTS  ordered by when they came into being (a restock-at-once refund: the refund's creation; a return document: the document's
 *              creation), then a fixed tie-break:
 *                - BOOKING claimant: a refund that restocked AT ONCE (no return document) claims the units it booked back (its RETURN_INBOUND
 *                  movement), WHATEVER the warehouse it booked them into. A booking into quarantine or a RESTOCK-type warehouse proves its OWN
 *                  refund without a parcel, but it still consumes one if one exists, so that parcel can never prove anybody else.
 *                - DOCUMENT claimant: a return document line claims its RECEIVED units (taken from the RESTOCKED parcels: the restock is what
 *                  cleared them) and its OPEN units (qty - received - written off; written-off units never came back, so they claim nothing).
 *                  An in-transit refund books nothing itself, whatever warehouse it was aimed at, so it never proves itself.
 *   ASSIGNMENT two passes, each claimant taking the earliest parcels first:
 *                1. every document's RECEIVED units are PINNED to the parcels whose restock cleared them (`clearedLines` on the returns-inbox row,
 *                   written by that restock): a spent parcel stays with the document it cleared, so a later restock can never take it back from a
 *                   refund it already proved. LEGACY rows (restocked before the pin was recorded: `clearedLines` null) cannot say what they cleared;
 *                   the received units no pin accounts for take the earliest eligible LEGACY restocked parcels, by date (deterministic fallback;
 *                   a row restocked since the pin existed, even one that cleared nothing, is never a fallback candidate);
 *                2. every claimant in order takes what is left, earliest parcel first: a booking may take any parcel, an OPEN document unit only
 *                   a parcel that is not yet restocked (a restocked parcel is spent: it can never arrive again, so an open unit parked on it
 *                   could neither be received nor written off).
 *              A row closed REPLACED or INSPECT is never taken by a booking, nor by a document's open unit (owner rule: only REFUNDED_ONLY proves a
 *              refunded unit among the rows an operator closed without restocking; see NEVER_PROVES). The one exception is the parcel an operator is
 *              RESTOCKING right now (`arrivingParcelId`): it is physically here and clears its own document, whatever it was closed as before.
 *              THE FENCE: a restock-at-once booking never takes a parcel logged once a LATER return document of the order and product existed: that parcel
 *              is the document's (the one documented rule, kept). A document is not fenced by bookings.
 *              A parcel that was already RESTOCKED (or resolved without a restock) before a claimant existed was an earlier return's, so that
 *              claimant cannot take it. New, under-review and quarantined rows are never fenced.
 *
 * A refund is therefore proven ONLY by the parcel units assigned to it (or, for a restock-at-once refund, by its own booking into a
 * QUARANTINE / RESTOCK-type warehouse). Nothing is counted twice: every parcel unit is assigned to at most one claimant, and the arrival of a
 * parcel clears only the document units the ledger assigned to THAT parcel.
 *
 * Erring direction: any doubt is a HOLD. A claim that cannot be matched to a parcel stays unproven; a parcel nobody claims proves nothing.
 *
 * Pure kernel first (`assignReturnParcels`), then the one reader (`loadReturnParcelLedger`) that gathers the facts for it.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'

/** Rule (c), the row filter: a returns-inbox row is a logged return when it is not erased and not dismissed. Every reader uses this. */
export const LOGGED_WMS_RETURN_ROW_FILTER = { erasedAt: null, status: { not: 'DISMISSED' } } as const

/** Rule (c) for a row already in memory (same test as LOGGED_WMS_RETURN_ROW_FILTER). */
export function isLoggedWmsReturnRow(row: { status: string; erasedAt?: Date | null }): boolean {
  return row.status !== 'DISMISSED' && !row.erasedAt
}

/** Statuses an operator resolves a row to WITHOUT booking it back in: the parcel was dealt with some other way. */
const RESOLVED_WITHOUT_RESTOCK = ['REPLACED', 'REFUNDED_ONLY'] as const

/**
 * OWNER RULE (2026-12-14): for a returns-inbox row the warehouse logged, only a row closed REFUNDED_ONLY proves that a refunded unit came back. A row closed
 * REPLACED (a replacement was sent: a different unit) or INSPECT (still open, nothing decided) never stands for a restock-at-once refund's booking, nor for a
 * return document's open unit, so it neither takes them nor uses up a shortfall; the refund's real parcel proves it when it is logged.
 */
const NEVER_PROVES = ['REPLACED', 'INSPECT'] as const

/**
 * `firstClosedAt` after an operator sets `status`: the time the row was FIRST closed as Replaced or Refunded only, never cleared. The fence reads it (a row closed
 * before a claimant existed was an earlier return's), so a re-close, or a trip back through New, cannot move a row past a booking it was fenced from. Inspect,
 * Quarantined and Dismissed are not closes: they never set it, and a row closed Refunded only after inspection is closed (and fenced) from that close.
 */
export function nextFirstClosedAt(status: string, previous: Date | null | undefined, now: Date): Date | null {
  return previous ?? ((RESOLVED_WITHOUT_RESTOCK as readonly string[]).includes(status) ? now : null)
}

/**
 * Stamps `firstClosedAt` for a status edit, atomically and at most once: the `firstClosedAt: null` guard is evaluated by Postgres on the row's latest committed
 * version (after waiting on a concurrent edit's row lock), so two edits made at the same moment cannot overwrite each other's first close; the first writer wins.
 * Call it in the same transaction as the status write. A status that is not a close (see nextFirstClosedAt) stamps nothing.
 */
export async function stampFirstClose(
  tx: { wmsReturnsInbox: { updateMany: (args: { where: { id: string; firstClosedAt: null }; data: { firstClosedAt: Date } }) => Promise<{ count: number }> } },
  id: string,
  status: string,
  now: Date,
): Promise<boolean> {
  if (nextFirstClosedAt(status, null, now) == null) return false
  const stamped = await tx.wmsReturnsInbox.updateMany({ where: { id, firstClosedAt: null }, data: { firstClosedAt: now } })
  return stamped.count > 0
}

const OPEN_STATUSES = ['IN_TRANSIT', 'PARTIALLY_RECEIVED', 'PARTIALLY_WRITTEN_OFF'] as const

export const ledgerKey = (orderId: string, productId: string) => `${orderId}\u0000${productId}`
export const bookingKey = (refundId: string, productId: string) => `${refundId}\u0000${productId}`

export type LedgerParcel = {
  id: string
  orderId: string
  productId: string
  qty: DecimalInput
  /** When the parcel reached the warehouse (receivedAt, else when it was logged). */
  at: Date
  status: string
  /** When an operator resolved the row (restocked it, replaced it, ...). */
  resolvedAt?: Date | null
  /** When the row was first closed Replaced or Refunded only (the fence reads it before `resolvedAt`; a row closed before this was recorded falls back to `resolvedAt`). */
  firstClosedAt?: Date | null
  /** The document lines this parcel's restock cleared (the pin). null/undefined = a legacy row that did not record it. */
  clearedLines?: ReadonlyArray<{ lineId: string; qty: DecimalInput }> | null
}

export type LedgerBooking = {
  refundId: string
  orderId: string
  productId: string
  /** The units the refund booked back (component units). */
  qty: DecimalInput
  /** When the refund was made. */
  at: Date
}

export type LedgerDocumentLine = {
  lineId: string
  orderId: string
  productId: string
  refundId: string
  expectationId: string
  /** When the return document came into being. */
  at: Date
  /** The line's own creation time (a tie-break within a document). */
  lineAt: Date
  /** Units neither received nor written off (0 for a closed document). */
  open: DecimalInput
  received: DecimalInput
}

export type LedgerInput = {
  parcels: readonly LedgerParcel[]
  bookings: readonly LedgerBooking[]
  documents: readonly LedgerDocumentLine[]
  /** The parcel an operator is restocking right now: it may clear its own document even when it is closed Replaced or Inspect (it is physically here). */
  arrivingParcelId?: string
}

export type LedgerResult = {
  /** Parcel units assigned to each restock-at-once refund's booking, per `bookingKey(refundId, productId)`. */
  bookings: Map<string, Decimal>
  /** Per return-document line: the OPEN units a parcel proves, and which parcels they are (the arrival of a parcel clears exactly its own share). */
  documents: Map<string, { open: Decimal; byParcel: Map<string, Decimal> }>
  /** Document line ids in claim order (oldest document first), the order the arrival clears them in. */
  documentOrder: string[]
  /** Parcel units assigned to restock-at-once bookings, per parcel (a parcel's own units its refund already booked back). */
  bookingsByParcel: Map<string, Decimal>
  /** Units restock-at-once bookings booked back that the ledger could not match to any parcel (a fenced booking, or no parcel logged yet). */
  bookingShortfall: Decimal
  /** The same shortfall per booking (its creation time and the units left without a parcel), so a row can be matched only to bookings it is not fenced from. */
  bookingShortfalls: Array<{ at: Date; units: Decimal }>
  /** Units of each parcel nobody claimed. */
  parcelsLeft: Map<string, Decimal>
}

type Claim =
  | { kind: 'booking'; at: Date; rank: string; refundId: string; productId: string; units: Decimal }
  | { kind: 'document'; at: Date; rank: string; line: LedgerDocumentLine; open: Decimal; received: Decimal }

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** Pure. See the header. */
export function assignReturnParcels(input: LedgerInput): LedgerResult {
  const zero = toDecimal(0)
  const result: LedgerResult = { bookings: new Map(), documents: new Map(), documentOrder: [], bookingsByParcel: new Map(), bookingShortfall: zero, bookingShortfalls: [], parcelsLeft: new Map() }
  type Pooled = { id: string; at: Date; restocked: boolean; noProof: boolean; fenceResolvedAt: Date | null; left: Decimal; pinned: Map<string, Decimal> | null }
  const parcelsByKey = new Map<string, Pooled[]>()
  for (const parcel of input.parcels) {
    // A row with no quantity proves nothing (the arrival refuses to restock one too).
    const qty = parcel.qty == null ? zero : toDecimal(parcel.qty)
    if (!qty.gt(0)) continue
    const restocked = parcel.status === 'RESTOCKED'
    // A RESTOCKED row with no resolve time is dated by its arrival; a row resolved WITHOUT a restock is fenced only when it says when.
    const fenceResolvedAt = restocked ? (parcel.resolvedAt ?? parcel.at) : (RESOLVED_WITHOUT_RESTOCK as readonly string[]).includes(parcel.status) ? (parcel.firstClosedAt ?? parcel.resolvedAt ?? null) : null
    const key = ledgerKey(parcel.orderId, parcel.productId)
    const pool = parcelsByKey.get(key) ?? []
    let pinned: Map<string, Decimal> | null = null
    if (restocked && Array.isArray(parcel.clearedLines)) {
      pinned = new Map()
      for (const pin of parcel.clearedLines) {
        const units = pin.qty == null ? zero : toDecimal(pin.qty)
        if (units.gt(0)) pinned.set(pin.lineId, (pinned.get(pin.lineId) ?? zero).add(units))
      }
    }
    pool.push({ id: parcel.id, at: parcel.at, restocked, noProof: (NEVER_PROVES as readonly string[]).includes(parcel.status), fenceResolvedAt, left: qty, pinned })
    parcelsByKey.set(key, pool)
  }
  const claimsByKey = new Map<string, Claim[]>()
  const pushClaim = (key: string, claim: Claim) => claimsByKey.set(key, [...(claimsByKey.get(key) ?? []), claim])
  for (const booking of input.bookings) {
    const units = toDecimal(booking.qty)
    if (!units.gt(0)) continue
    pushClaim(ledgerKey(booking.orderId, booking.productId), { kind: 'booking', at: booking.at, rank: `b\u0000${booking.refundId}`, refundId: booking.refundId, productId: booking.productId, units })
  }
  for (const line of input.documents) {
    const open = toDecimal(line.open)
    const received = toDecimal(line.received)
    result.documents.set(line.lineId, { open: zero, byParcel: new Map() })
    if (!open.gt(0) && !received.gt(0)) continue
    pushClaim(ledgerKey(line.orderId, line.productId), { kind: 'document', at: line.at, rank: `d\u0000${line.expectationId}\u0000${line.lineAt.toISOString()}\u0000${line.lineId}`, line, open: open.gt(0) ? open : zero, received: received.gt(0) ? received : zero })
  }
  // Every document of the order and product, closed or written off included, fences the bookings made before it.
  const documentTimes = new Map<string, Date[]>()
  for (const line of input.documents) documentTimes.set(ledgerKey(line.orderId, line.productId), [...(documentTimes.get(ledgerKey(line.orderId, line.productId)) ?? []), line.at])
  const eligible = (pooled: Pooled, claimAt: Date) => pooled.left.gt(0) && !(pooled.fenceResolvedAt != null && pooled.fenceResolvedAt.getTime() < claimAt.getTime())

  const orderedLines = [...input.documents].sort((a, b) => a.at.getTime() - b.at.getTime() || cmp(`${a.expectationId}\u0000${a.lineAt.toISOString()}\u0000${a.lineId}`, `${b.expectationId}\u0000${b.lineAt.toISOString()}\u0000${b.lineId}`))
  result.documentOrder = orderedLines.map((line) => line.lineId)

  for (const [key, claims] of claimsByKey) {
    const pool = (parcelsByKey.get(key) ?? []).sort((a, b) => a.at.getTime() - b.at.getTime() || cmp(a.id, b.id))
    claims.sort((a, b) => a.at.getTime() - b.at.getTime() || cmp(a.rank, b.rank))
    const take = (claimAt: Date, wanted: Decimal, scope: 'legacy-restocked' | 'any' | 'unrestocked', onTake?: (parcelId: string, units: Decimal) => void, beforeAt?: Date | null, forBooking = false): Decimal => {
      let toTake = wanted
      let taken = zero
      for (const pooled of pool) {
        if (toTake.lte(0)) break
        if (scope === 'legacy-restocked' && (!pooled.restocked || pooled.pinned !== null)) continue
        if (scope === 'unrestocked' && pooled.restocked) continue
        if (pooled.noProof && (forBooking || (scope === 'unrestocked' && pooled.id !== input.arrivingParcelId))) continue
        if (beforeAt && pooled.at.getTime() >= beforeAt.getTime()) continue
        if (!eligible(pooled, claimAt)) continue
        const units = pooled.left.lt(toTake) ? pooled.left : toTake
        pooled.left = pooled.left.sub(units)
        toTake = toTake.sub(units)
        taken = taken.add(units)
        onTake?.(pooled.id, units)
      }
      return taken
    }
    // Pass 1: the units each document RECEIVED stay with the parcels whose restock cleared them (the pin), whatever claimants exist now.
    const unpinned = new Map<string, Decimal>()
    for (const claim of claims) {
      if (claim.kind !== 'document' || !claim.received.gt(0)) continue
      let still = claim.received
      for (const pooled of pool) {
        const pin = pooled.pinned?.get(claim.line.lineId)
        if (!pin || still.lte(0) || !pooled.left.gt(0)) continue
        const units = [pin, still, pooled.left].reduce((least, next) => (next.lt(least) ? next : least))
        pooled.left = pooled.left.sub(units)
        still = still.sub(units)
      }
      unpinned.set(claim.line.lineId, still)
    }
    // ... and the units no pin accounts for (legacy rows) take the earliest legacy restocked parcels.
    for (const claim of claims) {
      if (claim.kind !== 'document') continue
      const still = unpinned.get(claim.line.lineId)
      if (still && still.gt(0)) take(claim.at, still, 'legacy-restocked')
    }
    // Pass 2: everything else, claimant by claimant in the one fixed order.
    for (const claim of claims) {
      if (claim.kind === 'booking') {
        // THE FENCE: a parcel logged once a LATER return document of the order and product existed is that document's, not this booking's.
        let fence: Date | null = null
        for (const documentAt of documentTimes.get(key) ?? []) if (documentAt.getTime() > claim.at.getTime() && (fence === null || documentAt.getTime() < fence.getTime())) fence = documentAt
        const taken = take(claim.at, claim.units, 'any', (parcelId, units) => result.bookingsByParcel.set(parcelId, (result.bookingsByParcel.get(parcelId) ?? zero).add(units)), fence, true)
        const id = bookingKey(claim.refundId, claim.productId)
        result.bookings.set(id, (result.bookings.get(id) ?? zero).add(taken))
        result.bookingShortfall = result.bookingShortfall.add(claim.units.sub(taken))
        if (claim.units.sub(taken).gt(0)) result.bookingShortfalls.push({ at: claim.at, units: claim.units.sub(taken) })
        continue
      }
      if (!claim.open.gt(0)) continue
      const byParcel = new Map<string, Decimal>()
      const taken = take(claim.at, claim.open, 'unrestocked', (parcelId, units) => byParcel.set(parcelId, (byParcel.get(parcelId) ?? zero).add(units)))
      result.documents.set(claim.line.lineId, { open: taken, byParcel })
    }
  }
  for (const pool of parcelsByKey.values()) for (const pooled of pool) result.parcelsLeft.set(pooled.id, pooled.left)
  return result
}

/** Read the pin column: a list of { lineId, qty }, or null when the row never recorded one (or it is unreadable: then it is a legacy row). */
export function parseClearedLines(value: unknown): Array<{ lineId: string; qty: string }> | null {
  if (!Array.isArray(value)) return null
  const out: Array<{ lineId: string; qty: string }> = []
  for (const entry of value) {
    if (entry && typeof entry === 'object' && typeof (entry as { lineId?: unknown }).lineId === 'string' && (entry as { qty?: unknown }).qty != null) {
      out.push({ lineId: (entry as { lineId: string }).lineId, qty: String((entry as { qty: unknown }).qty) })
    } else return null
  }
  return out
}

export type LedgerReader = Pick<Prisma.TransactionClient, 'wmsReturnsInbox' | 'salesOrderRefund' | 'stockMovement' | 'returnExpectationLine'>

/**
 * The refund being judged by the backorder gate. Its booking is claimed even when the movement is not visible yet, for at least the units it
 * returns: the judged refund must always hold its own place in the order, never be assumed away.
 */
export type JudgedRefund = { refundId: string; quantities: ReadonlyMap<string, DecimalInput> }

/**
 * THE reader: gather the order's parcels, restock-at-once bookings and return documents, and run the kernel. Every reader of "is this unit
 * proven back / which document does this parcel clear" goes through here, with the same client, so they can never disagree.
 */
export async function loadReturnParcelLedger(
  client: LedgerReader,
  params: { orderIds: readonly string[]; productIds: readonly string[]; judged?: JudgedRefund; arrivingParcelId?: string },
): Promise<LedgerResult & { judgedKnown: boolean; judgedHasDocument: boolean; judgedWarehouseId: string | null }> {
  const orderIds = [...new Set(params.orderIds.filter(Boolean))]
  const productIds = [...new Set(params.productIds.filter(Boolean))]
  const empty = { ...assignReturnParcels({ parcels: [], bookings: [], documents: [] }), judgedKnown: false, judgedHasDocument: false, judgedWarehouseId: null }
  if (orderIds.length === 0 || productIds.length === 0) return empty
  const [rows, refunds, lines] = await Promise.all([
    client.wmsReturnsInbox.findMany({
      // A row a refund ADOPTED is that refund's parcel (it books no movement and has no document line for it).
      where: { orderId: { in: orderIds }, productId: { in: productIds }, refundAdoptions: { none: {} }, ...LOGGED_WMS_RETURN_ROW_FILTER },
      select: { id: true, orderId: true, productId: true, qty: true, status: true, receivedAt: true, createdAt: true, resolvedAt: true, firstClosedAt: true, clearedLines: true },
    }),
    client.salesOrderRefund.findMany({
      where: { orderId: { in: orderIds }, deletedAt: null },
      select: { id: true, orderId: true, createdAt: true, returnWarehouseId: true, returnExpectation: { select: { id: true } } },
    }),
    client.returnExpectationLine.findMany({
      where: { expectation: { orderId: { in: orderIds } }, productId: { in: productIds } },
      select: {
        id: true, productId: true, qty: true, qtyReceived: true, qtyWrittenOff: true, createdAt: true,
        expectation: { select: { id: true, orderId: true, refundId: true, status: true, createdAt: true } },
      },
    }),
  ])
  const parcels: LedgerParcel[] = rows.flatMap((row) => (row.orderId && row.productId
    ? [{ id: row.id, orderId: row.orderId, productId: row.productId, qty: row.qty, at: row.receivedAt ?? row.createdAt, status: row.status, resolvedAt: row.resolvedAt, firstClosedAt: row.firstClosedAt, clearedLines: parseClearedLines(row.clearedLines) }]
    : []))
  const documents: LedgerDocumentLine[] = lines.map((line) => {
    const open = (OPEN_STATUSES as readonly string[]).includes(line.expectation.status)
      ? toDecimal(line.qty as DecimalInput).sub(toDecimal(line.qtyReceived as DecimalInput)).sub(toDecimal(line.qtyWrittenOff as DecimalInput))
      : toDecimal(0)
    return {
      lineId: line.id, orderId: line.expectation.orderId, productId: line.productId, refundId: line.expectation.refundId, expectationId: line.expectation.id,
      at: line.expectation.createdAt, lineAt: line.createdAt, open: open.gt(0) ? open : toDecimal(0), received: line.qtyReceived as DecimalInput,
    }
  })
  // Only a refund that restocked AT ONCE books a RETURN_INBOUND against itself; a refund with a return document books nothing until the parcel arrives.
  const bookingRefunds = refunds.filter((refund) => !refund.returnExpectation)
  const refundById = new Map(bookingRefunds.map((refund) => [refund.id, refund]))
  const movements = bookingRefunds.length === 0 ? [] : await client.stockMovement.findMany({
    where: { type: 'RETURN_INBOUND', referenceType: 'SalesOrderRefund', referenceId: { in: bookingRefunds.map((refund) => refund.id) }, productId: { in: productIds } },
    select: { productId: true, qty: true, referenceId: true },
  })
  const booked = new Map<string, { refund: (typeof bookingRefunds)[number]; productId: string; qty: Decimal }>()
  for (const movement of movements) {
    const refund = movement.referenceId ? refundById.get(movement.referenceId) : undefined
    // EVERY RETURN_INBOUND the refund booked claims (whatever warehouse it went into): an unclaimed booking could only over-prove.
    if (!refund) continue
    const key = bookingKey(refund.id, movement.productId)
    const known = booked.get(key)
    booked.set(key, { refund, productId: movement.productId, qty: (known?.qty ?? toDecimal(0)).add(toDecimal(movement.qty as DecimalInput)) })
  }
  let judgedKnown = false
  let judgedHasDocument = false
  let judgedWarehouseId: string | null = null
  if (params.judged) {
    const refund = refunds.find((candidate) => candidate.id === params.judged?.refundId)
    if (refund) {
      judgedKnown = true
      judgedHasDocument = refund.returnExpectation != null
      judgedWarehouseId = refund.returnWarehouseId
      if (!judgedHasDocument) {
        for (const [productId, wanted] of params.judged.quantities) {
          const key = bookingKey(refund.id, productId)
          const known = booked.get(key)
          const units = toDecimal(wanted)
          booked.set(key, { refund, productId, qty: known && known.qty.gte(units) ? known.qty : units })
        }
      }
    }
  }
  const bookings: LedgerBooking[] = [...booked.values()].map((entry) => ({ refundId: entry.refund.id, orderId: entry.refund.orderId, productId: entry.productId, qty: entry.qty, at: entry.refund.createdAt }))
  return { ...assignReturnParcels({ parcels, bookings, documents, arrivingParcelId: params.arrivingParcelId }), judgedKnown, judgedHasDocument, judgedWarehouseId }
}
