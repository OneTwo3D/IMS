/**
 * THE one definition of "how much of this purchase-order line has already landed" (o3d-papk).
 *
 * WHY THIS EXISTS. Two columns record the same fact and, until this module, every reader picked one:
 *
 *   · `purchase_order_lines.qtyReceived` — incremented by the manual receipt (`receivePurchaseOrder`) and by
 *     the WMS webhook book-in (booked-in-service).
 *   · `wms_asn_line_maps.qtyAccountedViaSnapshot` — incremented by the WMS stock-sync ALIGNMENT, which brings
 *     the units into stock, lays their cost layer (with the PO line) and queues the STOCK_RECEIPT journal
 *     WITHOUT ever writing `qtyReceived`.
 *
 * So an aligned PO line has landed units and a `qtyReceived` of zero, and every reader that asked only
 * `qty - qtyReceived` concluded the units had not arrived. The worst of them was the operator's manual
 * receipt: it accepted the full line quantity on top of the units alignment had already booked, so stock
 * went up by more than the physical goods, with a second cost layer and a second journal (o3d-papk,
 * "Sequence A").
 *
 * THE COMBINATOR IS `qtyReceived + Σ unabsorbed snapshot`, NOT a max and not a plain sum of both columns.
 * The two counters overlap by design: when the WMS book-in arrives for units alignment had already credited,
 * `reconcileBookedInQuantities` folds them into `qtyReceived` and records the same amount on
 * `qtyAccountedViaReceipt`. `max(0, qtyAccountedViaSnapshot - qtyAccountedViaReceipt)` is therefore the part
 * of the credit NOT yet in `qtyReceived`. Summed over EVERY ASN row of the line — CLOSED AND RETIRED ROWS
 * INCLUDED, because a retired reservation's credit is still real stock — it counts each landed unit exactly
 * once, including when one line spans several ASNs (which a `max` over the rows silently under-counts).
 *
 * This is the transfer combinator (transfer-landed-quantity.ts) without the dispatch snapshot: a PO line has
 * none. It is a SEPARATE module with its OWN brands on purpose — a PO answer accepted where a transfer
 * answer is meant (or the reverse) must not type-check, which is the confusion round 7 of 6oyu.19 had to
 * undo for the two transfer residues.
 *
 * WRITE-THROUGH (alignment writing `qtyReceived`) IS REJECTED: `reconcileBookedInQuantities` treats the
 * LINE-wide `qtyReceived` as manual receipts against THIS ASN, so units alignment had parked there would be
 * read as manual and a replacement ASN would add no stock.
 *
 * CANCELLED. Landed stays a physical fact; OUTSTANDING is gated by the order's status — a CANCELLED or CLOSED
 * order expects nothing more, so its outstanding is 0 whatever its lines say.
 *
 * RETURNS ARE NOT SUBTRACTED: a returned unit did land.
 *
 * SUPPLIER REPLACEMENTS. A line also records `qtyReopened` (returned units the supplier is to send again) and
 * `qtyReplaced` (how many of those have landed again). What has landed then counts a replaced unit twice, so:
 *
 *     awaiting replacement = qtyReopened - qtyReplaced
 *     ordinary landed      = landed - qtyReplaced
 *     ordinary             = max(0, qty - ordinary landed)      still to come and still to be paid for
 *     total                = ordinary + awaiting                still to come, as goods
 *     kept                 = max(0, qtyReceived - qtyReturned + awaiting)   what the supplier may bill
 *     creditable returned  = qtyReturned - qtyReopened          what the supplier is to credit
 *
 * UNITS CLOSED AS NEVER ARRIVING. A line also records `qtyClosedShort` (units of it that will never come) and `qtyClosedBilled`
 * (of those, the units the supplier had billed: their money is settled by the closing). Database check:
 * 0 <= qtyClosedBilled <= qtyClosedShort <= qty.
 *
 *     ordinary             = max(0, qty - qtyClosedShort - ordinary landed)
 *     kept                 = max(0, qtyReceived - qtyReturned + awaiting + qtyClosedBilled)
 *     expected             = qty - qtyClosedShort                         what the order still stands for, as goods
 *     most billable        = qty - (qtyClosedShort - qtyClosedBilled)     closed units that were never billed cannot be billed
 *
 * A GOODS figure (units to receive, incoming stock) takes `total`. A MONEY figure (value still to be paid) takes
 * `ordinary`: a replacement is free. There is no single "outstanding" field, so every reader has to choose.
 * Which units arrive first: the ordinary ones, then the replacements.
 */

import type { Decimal, DecimalInput } from '@/lib/domain/math/decimal'
import { addMoney, roundQuantity, subtractMoney, toDecimal } from '@/lib/domain/math/decimal'

/**
 * Quantity tolerance, matching WMS_RECEIPT_QTY_EPSILON in lib/domain/wms/asn-reconciliation.ts. Re-declared
 * rather than imported so this module has no dependency on the WMS reconciliation code.
 */
export const PO_LANDED_QTY_EPSILON = 0.0001

/** Purchase-order statuses that expect nothing more: outstanding is zero whatever the lines say. */
export const PO_STATUSES_EXPECTING_NOTHING = ['CANCELLED', 'CLOSED'] as const

/** Can a WMS receipt (alignment or book-in) still be brought to rest against an order in this status? */
export function isPurchaseOrderUsableForWmsReceipt(status: string): boolean {
  return !(PO_STATUSES_EXPECTING_NOTHING as ReadonlyArray<string>).includes(status)
}

declare const PO_LINE_LANDED_QTY_BRAND: unique symbol

/**
 * The answer to "how much of this purchase-order line has already landed". BRANDED ON PURPOSE: the brand is
 * a `declare`d unique symbol, so nothing outside this module can produce one. A caller passing
 * `Number(line.qtyReceived)`, a credit column or a hand-made object fails to compile.
 */
export type PurchaseOrderLineLandedQty = {
  readonly [PO_LINE_LANDED_QTY_BRAND]: 'purchase-order-line-landed-qty'
  readonly poLineId: string
  /** Total landed quantity, to 6dp. */
  readonly qty: Decimal
  readonly qtyNumber: number
  /** The `purchase_order_lines.qtyReceived` component. */
  readonly fromQtyReceived: Decimal
  /** Σ max(0, qtyAccountedViaSnapshot − qtyAccountedViaReceipt) over EVERY ASN row of the line. */
  readonly fromUnabsorbedWmsSnapshot: Decimal
}

/** The two WMS counters this module reads from one `wms_asn_line_maps` row. */
export type PurchaseOrderLineWmsAsnCounters = {
  qtyAccountedViaSnapshot: DecimalInput
  qtyAccountedViaReceipt: DecimalInput
}

function maxZero(value: Decimal): Decimal {
  return value.lt(0) ? toDecimal(0) : value
}

/**
 * The part of one ASN row's alignment credit that a webhook receipt has NOT yet folded into `qtyReceived`.
 * Floored at zero: once a receipt has absorbed the whole credit the columns are equal, and a remote
 * regression can push `qtyAccountedViaReceipt` past the snapshot without units un-landing.
 */
function unabsorbedSnapshotQty(row: PurchaseOrderLineWmsAsnCounters): Decimal {
  return maxZero(subtractMoney(toDecimal(row.qtyAccountedViaSnapshot), toDecimal(row.qtyAccountedViaReceipt)))
}

/**
 * Build the landed quantity for one PO line. THE ONLY constructor of `PurchaseOrderLineLandedQty`.
 *
 * `wmsAsnLines` must be EVERY `wms_asn_line_maps` row with `sourceType = 'PURCHASE_ORDER_LINE'` and this
 * `sourceLineId`, closed rows included. Pass an empty array when the line never went near a 3PL.
 */
export function resolvePurchaseOrderLineLandedQty(input: {
  poLineId: string
  qtyReceived: DecimalInput
  wmsAsnLines: ReadonlyArray<PurchaseOrderLineWmsAsnCounters>
}): PurchaseOrderLineLandedQty {
  const qtyReceived = maxZero(toDecimal(input.qtyReceived))
  const unabsorbed = input.wmsAsnLines.reduce(
    (sum, row) => addMoney(sum, unabsorbedSnapshotQty(row)),
    toDecimal(0),
  )
  const total = roundQuantity(addMoney(qtyReceived, unabsorbed), 6)
  return {
    poLineId: input.poLineId,
    qty: total,
    qtyNumber: total.toNumber(),
    fromQtyReceived: roundQuantity(qtyReceived, 6),
    fromUnabsorbedWmsSnapshot: roundQuantity(unabsorbed, 6),
  } as PurchaseOrderLineLandedQty
}

/** The minimum a client must expose for the loaders. */
export type PurchaseOrderLandedQtyClient = {
  wmsAsnLineMap: {
    findMany: (args: {
      where: { sourceType: 'PURCHASE_ORDER_LINE'; sourceLineId: { in: string[] } }
      select: { sourceLineId: true; qtyAccountedViaSnapshot: true; qtyAccountedViaReceipt: true }
    }) => Promise<Array<{
      sourceLineId: string
      qtyAccountedViaSnapshot: DecimalInput
      qtyAccountedViaReceipt: DecimalInput
    }>>
  }
}

/**
 * Landed quantity for a set of PO lines in ONE query. NO `closedAt` FILTER, deliberately: a retired
 * reservation's credit is still real stock.
 *
 * Pass the transaction client when the answer has to agree with rows the same transaction has locked. The
 * landed read needs no line lock of its own: every writer of a PO row's credit columns (alignment, the
 * book-in, the retirement disposal) holds the `purchase_orders` row first (the #715 gate), so a read taken
 * under that row lock cannot interleave with one.
 */
export async function loadPurchaseOrderLineLandedQty(
  client: PurchaseOrderLandedQtyClient,
  lines: ReadonlyArray<{ id: string; qtyReceived: DecimalInput }>,
): Promise<Map<string, PurchaseOrderLineLandedQty>> {
  const result = new Map<string, PurchaseOrderLineLandedQty>()
  if (lines.length === 0) return result

  const asnRows = await client.wmsAsnLineMap.findMany({
    where: { sourceType: 'PURCHASE_ORDER_LINE', sourceLineId: { in: lines.map((line) => line.id) } },
    select: { sourceLineId: true, qtyAccountedViaSnapshot: true, qtyAccountedViaReceipt: true },
  })
  const byLineId = new Map<string, PurchaseOrderLineWmsAsnCounters[]>()
  for (const row of asnRows) {
    const bucket = byLineId.get(row.sourceLineId)
    if (bucket) bucket.push(row)
    else byLineId.set(row.sourceLineId, [row])
  }

  for (const line of lines) {
    result.set(line.id, resolvePurchaseOrderLineLandedQty({
      poLineId: line.id,
      qtyReceived: line.qtyReceived,
      wmsAsnLines: byLineId.get(line.id) ?? [],
    }))
  }
  return result
}

/**
 * One line's landed quantity out of a map built by `loadPurchaseOrderLineLandedQty`. Throws rather than
 * defaulting to zero: a missing entry means the caller loaded a different set of lines than it is iterating,
 * and silently answering "nothing has landed" is the failure this module exists to remove.
 */
export function requirePoLineLandedQty(
  landedByLineId: ReadonlyMap<string, PurchaseOrderLineLandedQty>,
  poLineId: string,
): PurchaseOrderLineLandedQty {
  const landed = landedByLineId.get(poLineId)
  if (!landed) {
    throw new Error(
      `requirePoLineLandedQty: no landed quantity was loaded for purchase-order line ${poLineId}. ` +
      'Load it with loadPurchaseOrderLineLandedQty over the SAME set of lines being iterated (o3d-papk).',
    )
  }
  return landed
}

/** Is the whole line accounted for? The RECEIVED status derivation: nothing to come, replacements included. */
export function isPurchaseOrderLineFullyLanded(facts: PoLineQuantityFacts, landed: PurchaseOrderLineLandedQty): boolean {
  return roundQuantity(purchaseOrderLineRemainder(facts, landed.qty).total, 6).lte(PO_LANDED_QTY_EPSILON)
}

/**
 * THE PURCHASE ORDER'S RECEIPT STATUS FROM WHAT HAS LANDED (o3d-papk, D1): RECEIVED when every line has landed,
 * otherwise PARTIALLY_RECEIVED. ONE definition, adopted by the manual receipt, the WMS book-in and the WMS
 * stock-sync alignment so the three cannot drift (the alignment landed units without any of them noticing,
 * which left an order fully stocked by alignment open for ever). Pure: callers decide whether the order's
 * CURRENT status may move to it (see `validatePurchaseOrderStatusTransition`).
 */
export function derivePurchaseOrderReceiptStatus(
  lines: ReadonlyArray<PoLineQuantityFacts & { landed: PurchaseOrderLineLandedQty }>,
): 'RECEIVED' | 'PARTIALLY_RECEIVED' {
  return lines.every((line) => isPurchaseOrderLineFullyLanded(line, line.landed)) ? 'RECEIVED' : 'PARTIALLY_RECEIVED'
}

/**
 * A REOPENED order whose ORDERED goods are all in: whatever is still awaited is replacements. The order's received date is
 * when the ordered goods arrived, which awaited replacements do not put off (supplier lead times read it). False for an order
 * with no replacements, whose date is set when it turns RECEIVED. Every receipt path asks this.
 */
export function purchaseOrderOrderedGoodsIn(
  lines: ReadonlyArray<PoLineQuantityFacts & { landed: PurchaseOrderLineLandedQty }>,
): boolean {
  return lines.some((line) => toDecimal(line.qtyReopened).gt(0))
    && lines.every((line) => purchaseOrderLineRemainder(line, line.landed.qty).ordinarySigned.lte(0))
}

// ---------------------------------------------------------------------------
// THE REPLACEMENT FACTS OF A LINE, AND WHAT FOLLOWS FROM THEM
// ---------------------------------------------------------------------------

/** A quantity column. Narrower than DecimalInput on purpose: a column a query did not read must not type-check. */
export type PoLineQty = Exclude<DecimalInput, null | undefined>

/** The columns of a purchase-order line that say what it expects. All REQUIRED, so a select that omits one fails to compile. */
export type PoLineQuantityFacts = {
  qty: PoLineQty
  qtyReopened: PoLineQty
  qtyReplaced: PoLineQty
  qtyClosedShort: PoLineQty
  qtyClosedBilled: PoLineQty
}

/** Returned units the supplier is still to send again. */
export function purchaseOrderLineAwaitingReplacementQty(facts: Pick<PoLineQuantityFacts, 'qtyReopened' | 'qtyReplaced'>): Decimal {
  return maxZero(subtractMoney(toDecimal(facts.qtyReopened), toDecimal(facts.qtyReplaced)))
}

/** What has landed, leaving out the replacements: each original unit once. */
export function purchaseOrderLineOrdinaryLandedQty(facts: Pick<PoLineQuantityFacts, 'qtyReplaced'>, landedQty: PoLineQty): Decimal {
  return maxZero(subtractMoney(toDecimal(landedQty), toDecimal(facts.qtyReplaced)))
}

/**
 * What the supplier keeps being paid for: received less returned, plus the returned units it is to replace (it was
 * paid, or may bill, for those and owes the goods, not the money), plus the billed units closed as never arriving
 * (the closing settles their money, so no return credit may pay them again).
 */
export function purchaseOrderLineKeptQty(line: {
  qtyReceived: PoLineQty
  qtyReturned: PoLineQty
  qtyReopened: PoLineQty
  qtyReplaced: PoLineQty
  qtyClosedBilled: PoLineQty
}): Decimal {
  return maxZero(addMoney(
    addMoney(
      subtractMoney(toDecimal(line.qtyReceived), toDecimal(line.qtyReturned)),
      purchaseOrderLineAwaitingReplacementQty(line),
    ),
    toDecimal(line.qtyClosedBilled),
  ))
}

/** What the line still stands for as goods: the ordered quantity less the units closed as never arriving. */
export function purchaseOrderLineExpectedQty(line: Pick<PoLineQuantityFacts, 'qty' | 'qtyClosedShort'>): Decimal {
  return maxZero(subtractMoney(toDecimal(line.qty), toDecimal(line.qtyClosedShort)))
}

/** The most that may ever be billed: the ordered quantity less the closed units that were not billed. */
export function purchaseOrderLineBillableOrderedQty(line: Pick<PoLineQuantityFacts, 'qty' | 'qtyClosedShort' | 'qtyClosedBilled'>): Decimal {
  return maxZero(subtractMoney(toDecimal(line.qty), subtractMoney(toDecimal(line.qtyClosedShort), toDecimal(line.qtyClosedBilled))))
}

/**
 * Of `closingQty` units about to be closed, how many the supplier has billed. The unbilled ones go first: only what was
 * billed beyond what the order will still stand for has money to settle. All figures are those BEFORE the closing.
 */
export function resolvePoLineShortClosingBilledQty(input: {
  billed: PoLineQty
  qty: PoLineQty
  qtyClosedShort: PoLineQty
  qtyClosedBilled: PoLineQty
  closingQty: PoLineQty
}): Decimal {
  const expectedAfter = subtractMoney(purchaseOrderLineExpectedQty(input), toDecimal(input.closingQty))
  const beyond = subtractMoney(subtractMoney(toDecimal(input.billed), toDecimal(input.qtyClosedBilled)), expectedAfter)
  const closingQty = toDecimal(input.closingQty)
  return maxZero(beyond.gt(closingQty) ? closingQty : beyond)
}

/** Returned units the supplier is to credit: everything returned but what it was asked to send again. */
export function purchaseOrderLineCreditableReturnedQty(line: { qtyReturned: PoLineQty; qtyReopened: PoLineQty }): Decimal {
  return maxZero(subtractMoney(toDecimal(line.qtyReturned), toDecimal(line.qtyReopened)))
}

// ---------------------------------------------------------------------------
// OUTSTANDING: "HOW MUCH IS STILL COMING?"
// ---------------------------------------------------------------------------

declare const PO_LINE_OUTSTANDING_QTY_BRAND: unique symbol

/**
 * LINE SCOPE: how much of a PO line has not landed yet, gated to ZERO when the order's status expects nothing
 * more (CANCELLED, CLOSED). Three figures and no default one: see the head of this file.
 */
export type PurchaseOrderLineOutstandingQty = {
  readonly [PO_LINE_OUTSTANDING_QTY_BRAND]: 'purchase-order-line-outstanding-qty'
  readonly poLineId: string
  /** Ordered units still to come, and still to be paid for. The MONEY figure, and what a 3PL is told to expect. */
  readonly ordinary: Decimal
  /** Replacements still to come. Gated by the status like the others. */
  readonly awaitingReplacement: Decimal
  /** `ordinary + awaitingReplacement`. The GOODS figure. */
  readonly total: Decimal
  /** The landed quantity this was derived from, so a diagnostic can name both arms. */
  readonly landed: PurchaseOrderLineLandedQty
  /** Landed less replacements: a physical fact, NOT gated by the status. */
  readonly ordinaryLanded: Decimal
}

/** THE ONLY constructor of `PurchaseOrderLineOutstandingQty`. */
export function resolvePurchaseOrderLineOutstandingQty(input: PoLineQuantityFacts & {
  landed: PurchaseOrderLineLandedQty
  poStatus: string
}): PurchaseOrderLineOutstandingQty {
  const open = isPurchaseOrderUsableForWmsReceipt(input.poStatus)
  const remainder = purchaseOrderLineRemainder(input, input.landed.qty)
  const ordinary = open ? roundQuantity(maxZero(remainder.ordinarySigned), 6) : toDecimal(0)
  const awaitingReplacement = open ? roundQuantity(remainder.awaitingReplacement, 6) : toDecimal(0)
  return {
    poLineId: input.landed.poLineId,
    ordinary,
    awaitingReplacement,
    total: addMoney(ordinary, awaitingReplacement),
    landed: input.landed,
    ordinaryLanded: purchaseOrderLineOrdinaryLandedQty(input, input.landed.qty),
  } as PurchaseOrderLineOutstandingQty
}

/** Outstanding for a set of lines in ONE extra query. Each line carries its own order's status. */
export async function loadPurchaseOrderLineOutstandingQty(
  client: PurchaseOrderLandedQtyClient,
  lines: ReadonlyArray<PoLineQuantityFacts & { id: string; qtyReceived: DecimalInput; poStatus: string }>,
): Promise<Map<string, PurchaseOrderLineOutstandingQty>> {
  const landedByLineId = await loadPurchaseOrderLineLandedQty(client, lines)
  const result = new Map<string, PurchaseOrderLineOutstandingQty>()
  for (const line of lines) {
    result.set(line.id, resolvePurchaseOrderLineOutstandingQty({
      qty: line.qty,
      qtyReopened: line.qtyReopened,
      qtyReplaced: line.qtyReplaced,
      qtyClosedShort: line.qtyClosedShort,
      qtyClosedBilled: line.qtyClosedBilled,
      landed: requirePoLineLandedQty(landedByLineId, line.id),
      poStatus: line.poStatus,
    }))
  }
  return result
}

/** As `requirePoLineLandedQty`, for the outstanding map. Throws rather than defaulting. */
export function requirePoLineOutstandingQty(
  outstandingByLineId: ReadonlyMap<string, PurchaseOrderLineOutstandingQty>,
  poLineId: string,
): PurchaseOrderLineOutstandingQty {
  const outstanding = outstandingByLineId.get(poLineId)
  if (!outstanding) {
    throw new Error(
      `requirePoLineOutstandingQty: no outstanding quantity was loaded for purchase-order line ${poLineId}. ` +
      'Load it with loadPurchaseOrderLineOutstandingQty over the SAME set of lines being iterated (o3d-papk).',
    )
  }
  return outstanding
}

/** Is any part of this line still to come, replacements included? The gate and badge predicate of the GOODS readers. */
export function hasPoOutstandingQty(outstanding: PurchaseOrderLineOutstandingQty): boolean {
  return outstanding.total.gt(PO_LANDED_QTY_EPSILON)
}

/** Is any ORDERED unit still to come? For the readers that leave replacements out (the 3PL notices). */
export function hasPoOrdinaryOutstandingQty(outstanding: PurchaseOrderLineOutstandingQty): boolean {
  return outstanding.ordinary.gt(PO_LANDED_QTY_EPSILON)
}

/** Are two readings of the SAME line's ORDINARY outstanding quantity (what goes to a 3PL) the same reading? */
export function poOrdinaryOutstandingQtyEquals(
  left: PurchaseOrderLineOutstandingQty,
  right: PurchaseOrderLineOutstandingQty,
): boolean {
  return left.poLineId === right.poLineId && left.ordinary.equals(right.ordinary)
}

/** TOTAL outstanding (a goods figure) over a set of lines. Takes the branded values and nothing else. */
export function sumPurchaseOrderLineOutstandingQty(values: Iterable<PurchaseOrderLineOutstandingQty>): Decimal {
  let total = toDecimal(0)
  for (const value of values) total = addMoney(total, value.total)
  return roundQuantity(total, 6)
}

// ---------------------------------------------------------------------------
// THE REMAINDER: WHAT THE LINE STILL EXPECTS, WHATEVER THE ORDER'S STATUS
// ---------------------------------------------------------------------------

declare const PO_LINE_REMAINDER_BRAND: unique symbol

/**
 * NOT gated by the order's status. For callers that already decide which orders count, that judge a proposed
 * quantity (close-short, the edit plan, the status after a return, pegging), and for the alignment's line cap: a
 * CANCELLED or CLOSED order is refused there by its own predicate (`isPurchaseOrderUsableForWmsReceipt`, reported
 * as `unusable`), and folding the status in here would let either mechanism hide the other's failure. A screen or
 * report asking "how much is still coming?" wants `PurchaseOrderLineOutstandingQty` instead.
 *
 * A SEPARATE type from the per-ASN residue (`WmsAsnLineResidualQty`, one row's own room) so the two cannot be
 * swapped: applying either cap alone is a defect, exactly as for transfers (6oyu.19 rounds 6 and 7).
 *
 * Any new part of a line that stops or restarts it expecting goods belongs HERE and in the functions above, not in
 * a caller: tests/domain/purchasing/po-outstanding-arithmetic-census.test.ts fails on arithmetic of this kind
 * written elsewhere.
 */
export type PurchaseOrderLineRemainder = {
  readonly [PO_LINE_REMAINDER_BRAND]: 'purchase-order-line-remainder'
  /** `qty - closed - ordinary landed`, SIGNED (negative when over-received). */
  readonly ordinarySigned: Decimal
  readonly awaitingReplacement: Decimal
  /** `max(0, ordinarySigned) + awaitingReplacement`. */
  readonly total: Decimal
}

/**
 * THE ONLY constructor of `PurchaseOrderLineRemainder`. `landedQty` is the line's landed quantity, replacements
 * included (`PurchaseOrderLineLandedQty.qty`, or for a deliberate superset `qtyReceived`).
 */
export function purchaseOrderLineRemainder(facts: PoLineQuantityFacts, landedQty: PoLineQty): PurchaseOrderLineRemainder {
  const ordinarySigned = subtractMoney(
    subtractMoney(toDecimal(facts.qty), toDecimal(facts.qtyClosedShort)),
    subtractMoney(toDecimal(landedQty), toDecimal(facts.qtyReplaced)),
  )
  const awaitingReplacement = purchaseOrderLineAwaitingReplacementQty(facts)
  return {
    ordinarySigned,
    awaitingReplacement,
    total: addMoney(maxZero(ordinarySigned), awaitingReplacement),
  } as PurchaseOrderLineRemainder
}

/**
 * As `purchaseOrderLineRemainder`, for the callers that compare in plain numbers (close-short, the edit plan, the
 * status after a return). Kept so their floating-point comparisons stay exactly as they were.
 */
export function purchaseOrderLineRemainderNumber(
  facts: { qty: number; qtyReopened: number; qtyReplaced: number; qtyClosedShort: number },
  landedQty: number,
): { ordinarySigned: number; awaitingReplacement: number; total: number } {
  const ordinarySigned = facts.qty - facts.qtyClosedShort - (landedQty - facts.qtyReplaced)
  const awaitingReplacement = Math.max(0, facts.qtyReopened - facts.qtyReplaced)
  return { ordinarySigned, awaitingReplacement, total: Math.max(0, ordinarySigned) + awaitingReplacement }
}

/** The line's remainder out of a map keyed by PO-line id. Throws rather than defaulting to "no cap". */
export function requirePurchaseOrderLineRemainder(
  remainderByLineId: ReadonlyMap<string, PurchaseOrderLineRemainder>,
  poLineId: string,
): PurchaseOrderLineRemainder {
  const remainder = remainderByLineId.get(poLineId)
  if (!remainder) {
    throw new Error(
      `requirePurchaseOrderLineRemainder: no line-scope remainder was loaded for purchase-order line ${poLineId}. ` +
      'Build it with purchaseOrderLineRemainder over the SAME set of lines being allocated against (o3d-papk).',
    )
  }
  return remainder
}

// ---------------------------------------------------------------------------
// AGGREGATION THAT KEEPS THE BRAND
// ---------------------------------------------------------------------------

declare const PO_OUTSTANDING_TOTALS_BRAND: unique symbol

/**
 * Outstanding quantity totalled per key (per product for the incoming badges, per destination warehouse for
 * the per-warehouse block). Only `aggregatePurchaseOrderLineOutstandingQty` builds one, from branded
 * per-line values, so `qty − qtyReceived` cannot enter the pipeline through an accumulator.
 */
export type PurchaseOrderOutstandingTotals<K> = {
  readonly [PO_OUTSTANDING_TOTALS_BRAND]: 'purchase-order-outstanding-totals'
  readonly totals: ReadonlyMap<K, Decimal>
  /** How many lines went into each key's total, so a test can assert it saw them. */
  readonly lineCounts: ReadonlyMap<K, number>
}

/** THE ONLY constructor of `PurchaseOrderOutstandingTotals`. Adds up `total`: these are goods figures. */
export function aggregatePurchaseOrderLineOutstandingQty<K>(
  entries: Iterable<readonly [K, PurchaseOrderLineOutstandingQty]>,
): PurchaseOrderOutstandingTotals<K> {
  const totals = new Map<K, Decimal>()
  const lineCounts = new Map<K, number>()
  for (const [key, outstanding] of entries) {
    totals.set(key, roundQuantity(addMoney(totals.get(key) ?? toDecimal(0), outstanding.total), 6))
    lineCounts.set(key, (lineCounts.get(key) ?? 0) + 1)
  }
  return { totals, lineCounts } as unknown as PurchaseOrderOutstandingTotals<K>
}

/** OUTPUT BOUNDARY: the keys with something still to come, and how much. */
export function purchaseOrderOutstandingTotalEntries<K>(
  totals: PurchaseOrderOutstandingTotals<K>,
): Array<[K, number]> {
  const entries: Array<[K, number]> = []
  for (const [key, total] of totals.totals) {
    if (total.gt(PO_LANDED_QTY_EPSILON)) entries.push([key, total.toNumber()])
  }
  return entries
}

/** OUTPUT BOUNDARY: one key's total, zero when the key contributed nothing. */
export function readPurchaseOrderOutstandingTotal<K>(totals: PurchaseOrderOutstandingTotals<K>, key: K): number {
  const total = totals.totals.get(key)
  return total && total.gt(PO_LANDED_QTY_EPSILON) ? total.toNumber() : 0
}
