import { receiveCompletedFreightForGoodsOrders } from '@/lib/domain/purchasing/linked-freight-receipt'
import type { Prisma, PurchaseOrderStatus } from '@/app/generated/prisma/client'
import { loadPurchaseOrderLineLandedQty, PO_LANDED_QTY_EPSILON, purchaseOrderLineRemainderNumber, purchaseOrderLineOrdinaryLandedQty, purchaseOrderLineAwaitingReplacementQty } from '@/lib/domain/inventory/po-line-landed-quantity'
import { findLiveAsnBlocks, type LiveAsnBlock } from '@/lib/domain/wms/po-receipt-asn-guard'
import { validatePurchaseOrderStatusTransition } from '@/lib/domain/workflows/action-guards'
import { roundQuantity, toDecimal } from '@/lib/domain/math/decimal'
import { logActivity } from '@/lib/activity-log'
import {
  CONTRIBUTING_LANDED_COST_LINK_WHERE,
  logLandedCostCreditFloorActivities,
  queueLandedCostAdjustmentJournals,
  recalculateDirectLandedCosts,
  type LandedCostRecalcResult,
  type LandedCostChartRead,
  chartOrThrow,
} from '@/lib/domain/purchasing/landed-cost-service'

/**
 * CLOSING A PURCHASE ORDER, AND CANCELLING A PART-RECEIVED ONE, ARE ONE OPERATION: DROP WHAT HAS NOT ARRIVED, KEEP WHAT HAS.
 *
 * The owner's ruling: cancelling a part-received order behaves like close-short. The unreceived balance stops being expected;
 * the received stock, its quantities (`qtyReceived`), its cost layers and every journal already posted stay exactly as they
 * are. Taking received goods back out of stock is the supplier-return flow's job and nothing here does it.
 *
 * The order ends in CLOSED, not CANCELLED, when anything has landed: CANCELLED is read as "nothing happened" by committed-spend
 * analytics, the bill gate and the returns/billing guards, and an order that owns live stock must not look like that. The line
 * `qty` is left as ordered; "expects nothing more" is carried by the status (`PO_STATUSES_EXPECTING_NOTHING`).
 *
 * LOCKING. The caller holds the `purchase_orders` row FOR UPDATE (the global order is PO -> ASN header -> ASN lines, and every
 * writer of a line's received/landed state takes the PO row first), so the facts read here cannot move before the status write.
 * Nothing is written to a connector; nothing is posted to the ledger: an unreceived balance has no ledger footprint.
 */

/** The refusal's lead-in, so the UI can offer the reconcile action beside it. */
export const PO_UNRECONCILED_WMS_CREDIT_MARKER = 'not yet booked into this order'

export type PoRetireIntent = 'close' | 'cancel'

export class PoLiveAsnRefusedError extends Error {
  override readonly name = 'PoLiveAsnRefusedError'
  constructor(message: string, readonly blocks: LiveAsnBlock[]) {
    super(message)
  }
}

export function liveAsnRetireRefusalMessage(poReference: string, intent: PoRetireIntent, blocks: readonly LiveAsnBlock[]): string {
  const bySku = new Map<string, LiveAsnBlock[]>()
  for (const block of blocks) bySku.set(block.sku, [...(bySku.get(block.sku) ?? []), block])
  const parts = [...bySku.entries()].map(([sku, list]) => `${sku} (ASN ${list.map((b) => `${b.externalAsnId}, ${b.status}`).join('; ')})`)
  const verb = intent === 'cancel' ? 'cancel' : 'close'
  return `Cannot ${verb} ${poReference}: ${parts.join(', ')} ${parts.length === 1 ? 'has' : 'have'} an open warehouse ASN. `
    + `Book the goods in through the ASN (use Recheck booked-in once the warehouse has booked them) or retire the ASN first, then ${verb} the order. `
    + 'Closing now would leave the warehouse expecting goods this order no longer expects.'
}

export async function assertNoLiveAsnForRetirement(
  client: Pick<Prisma.TransactionClient, 'wmsAsnLineMap'>,
  poReference: string,
  intent: PoRetireIntent,
  poLineIds: readonly string[],
): Promise<void> {
  const blocks = await findLiveAsnBlocks(client, poLineIds)
  if (blocks.length > 0) throw new PoLiveAsnRefusedError(liveAsnRetireRefusalMessage(poReference, intent, blocks), blocks)
}

export type BilledAheadLine = {
  poLineId: string
  sku: string | null
  billedQty: number
  landedQty: number
  excessQty: number
  excessValueBase: number
}

/**
 * Bills for more than has landed (a prepaid supplier billed on the ordered quantity). Closing does not hide it: Transit keeps a
 * debit for goods that will not arrive until the supplier credits it. Returns the per-line excess so the caller can say so.
 * Value = excess x the line's average billed base price. Pure.
 */
export function computeBilledAheadOfReceipt(input: {
  /** `closedBilledQty`: billed units closed as never arriving. Their money is settled by that closing, so they are not ahead of anything. */
  lines: ReadonlyArray<{ id: string; sku: string | null; landedQty: number; closedBilledQty: number }>
  invoiceLines: ReadonlyArray<{ poLineId: string | null; qtyBilled: unknown; totalBase: unknown }>
}): BilledAheadLine[] {
  const billed = new Map<string, { qty: number; base: number }>()
  for (const il of input.invoiceLines) {
    if (!il.poLineId) continue
    const cur = billed.get(il.poLineId) ?? { qty: 0, base: 0 }
    cur.qty += Number(il.qtyBilled)
    cur.base += Number(il.totalBase)
    billed.set(il.poLineId, cur)
  }
  const out: BilledAheadLine[] = []
  for (const line of input.lines) {
    const b = billed.get(line.id)
    if (!b || b.qty <= 0) continue
    const excess = b.qty - line.landedQty - line.closedBilledQty
    if (excess <= PO_LANDED_QTY_EPSILON) continue
    out.push({
      poLineId: line.id,
      sku: line.sku,
      billedQty: roundQuantity(b.qty, 4).toNumber(),
      landedQty: roundQuantity(line.landedQty, 4).toNumber(),
      excessQty: roundQuantity(excess, 4).toNumber(),
      excessValueBase: roundQuantity(toDecimal(excess).mul(b.base).div(b.qty), 2).toNumber(),
    })
  }
  return out
}

export type RetireOutcome = {
  reference: string
  previousStatus: PurchaseOrderStatus
  newStatus: 'CLOSED' | 'CANCELLED'
  /** True when anything had landed: the order ends CLOSED and the received stock stayed. Closed SHORT only if something was also dropped: `isClosedShort`. */
  keptReceivedStock: boolean
  landedQty: number
  /** Ordered quantity that will now never be received (sum over lines of max(0, qty - landed)). */
  droppedQty: number
  billedAhead: BilledAheadLine[]
  /**
   * Set when the unreceived share of freight was reallocated onto the received units (the order carries contributing costs and
   * quantity was dropped). The caller posts its journals after commit with `settleCloseShortRevaluation`.
   */
  landedCostRecalc: LandedCostRecalcResult | null
}

/**
 * Close (or cancel a part-received) order. The caller already holds the `purchase_orders` row lock. Throws on a refused
 * transition or a live ASN; writes only the status. `beforeWrite` runs after the facts are read and before the status
 * write (the cancel service hangs its supplier-bill gate there: it applies only when nothing landed).
 */
export async function retirePurchaseOrderLocked(
  tx: Prisma.TransactionClient,
  id: string,
  intent: PoRetireIntent,
  beforeWrite?: (facts: { keptReceivedStock: boolean }) => void,
  /** o3d-d0gog: the chart the caller read BEFORE its transaction (see LandedCostRevaluationOptions.accountingSettings). */
  chartRead?: LandedCostChartRead,
): Promise<RetireOutcome> {
  const po = await tx.purchaseOrder.findUnique({
    where: { id },
    select: {
      status: true,
      reference: true,
      lines: { select: { id: true, qty: true, qtyReceived: true, qtyReopened: true, qtyReplaced: true, qtyClosedShort: true, qtyClosedBilled: true, product: { select: { sku: true } } } },
      freightCostLines: { select: { amountBase: true } },
      landedCostLinks: {
        where: { ...CONTRIBUTING_LANDED_COST_LINK_WHERE },
        select: { freightPO: { select: { freightCostLines: { select: { amountBase: true } } } } },
      },
      invoices: { select: { lines: { select: { poLineId: true, qtyBilled: true, totalBase: true } } } },
    },
  })
  if (!po) throw new Error('PO not found')

  // Units the supplier is to send again are still coming: once the order is shut nothing can clear their value (goods in transit and GR/IR).
  const awaited = po.lines.flatMap((l) => {
    const qty = purchaseOrderLineAwaitingReplacementQty({ qtyReopened: l.qtyReopened, qtyReplaced: l.qtyReplaced })
    return qty.gt(PO_LANDED_QTY_EPSILON) ? [{ name: l.product?.sku ?? l.id, qty: roundQuantity(qty, 4).toNumber() }] : []
  })
  if (awaited.length > 0) {
    const parts = awaited.map((a) => `${a.qty} ${a.qty === 1 ? 'unit' : 'units'} of ${a.name}`).join(', ')
    throw new Error(
      `Cannot ${intent === 'cancel' ? 'cancel' : 'close'} ${po.reference}: ${parts} ${awaited.length === 1 && awaited[0]!.qty === 1 ? 'is' : 'are'} awaiting replacement from the supplier. `
      + 'Receive them, or choose Supplier will credit instead.',
    )
  }

  await assertNoLiveAsnForRetirement(tx, po.reference, intent, po.lines.map((l) => l.id))

  const landedByLine = await loadPurchaseOrderLineLandedQty(tx, po.lines.map((l) => ({ id: l.id, qtyReceived: l.qtyReceived })))
  // Landed units the warehouse alignment brought into stock but that have not been folded into the line's received quantity
  // (`qtyReceived`) are real stock that the supplier-return flow cannot yet return: it validates `qtyReceived` only, and a closed
  // order refuses returns. Closing now would strand them (and would spread freight over units no return can reach), so the close
  // waits until the warehouse receipt has been reconciled into the order.
  const unreconciled = po.lines.filter((l) => (landedByLine.get(l.id)?.fromUnabsorbedWmsSnapshot.toNumber() ?? 0) > PO_LANDED_QTY_EPSILON)
  if (unreconciled.length > 0) {
    const names = unreconciled.map((l) => `${l.product?.sku ?? l.id} (${landedByLine.get(l.id)!.fromUnabsorbedWmsSnapshot.toNumber()})`).join(', ')
    throw new Error(
      `Cannot ${intent === 'cancel' ? 'cancel' : 'close'} ${po.reference}: ${names} ${unreconciled.length === 1 ? 'has' : 'have'} stock the warehouse sync brought in that is not yet booked into this order, `
      + 'so it cannot be returned to the supplier from here. Reconcile the warehouse receipt first (use Recheck booked-in on the order once the warehouse has booked the goods in; if the ASN was already retired, use Reconcile warehouse receipt in this dialog or on the order), then close the order.',
    )
  }

  let landedQty = 0
  let droppedQty = 0
  const lineLanded = po.lines.map((line) => {
    const landed = landedByLine.get(line.id)?.qtyNumber ?? 0
    landedQty += landed
    const facts = { qty: Number(line.qty), qtyReopened: Number(line.qtyReopened), qtyReplaced: Number(line.qtyReplaced), qtyClosedShort: Number(line.qtyClosedShort), qtyClosedBilled: Number(line.qtyClosedBilled) }
    // Ordered units only, on both figures: freight is spread over, and bills are compared with, each original unit once.
    droppedQty += Math.max(0, purchaseOrderLineRemainderNumber(facts, landed).ordinarySigned)
    const ordinaryLanded = purchaseOrderLineOrdinaryLandedQty(facts, landed).toNumber()
    // Billed units already closed as missing are settled by that closing, so they are not billed ahead of receipt.
    return { id: line.id, sku: line.product?.sku ?? null, landedQty: ordinaryLanded, closedBilledQty: Number(line.qtyClosedBilled) }
  })
  const keptReceivedStock = landedQty > PO_LANDED_QTY_EPSILON

  // Nothing landed: Close -> CLOSED, Cancel -> CANCELLED. Something landed: both end CLOSED (close-short).
  const newStatus: 'CLOSED' | 'CANCELLED' = keptReceivedStock || intent === 'close' ? 'CLOSED' : 'CANCELLED'
  const transition = validatePurchaseOrderStatusTransition(po.status, newStatus)
  if (!transition.success) throw new Error(transition.error)
  beforeWrite?.({ keptReceivedStock })

  // THE FREIGHT. The unreceived share of the order's freight (its own cost lines and its linked freight orders') is spread over the
  // units that landed: remaining layers revalued, sold units' share to COGS, in-transit residue capitalised, journals returned for
  // the caller to post. BEFORE the status write: the revaluation refuses a CLOSED order. The caller holds the revaluation scope
  // lock (lockLandedCostRevaluationScope), which this call requires.
  let landedCostRecalc: LandedCostRecalcResult | null = null
  const hasContributingCosts = po.freightCostLines.some((c) => !toDecimal(c.amountBase).isZero())
    || po.landedCostLinks.some((link) => link.freightPO.freightCostLines.some((c) => !toDecimal(c.amountBase).isZero()))
  if (keptReceivedStock && droppedQty > PO_LANDED_QTY_EPSILON && hasContributingCosts) {
    landedCostRecalc = await recalculateDirectLandedCosts(tx, id, undefined, {
      triggeredById: null,
      reason: 'purchase_order_closed_short',
      scheduleAdjustmentJournals: true, // durable backstop, as for every journaling revaluation
      landedQtyBasis: new Map(lineLanded.map((l) => [l.id, l.landedQty])),
      ...(chartRead !== undefined ? { accountingSettings: chartOrThrow(chartRead) } : {}),
    })
    // The links' cost now sits on the units that landed.
    await tx.landedCostLink.updateMany({ where: { primaryPoId: id, ...CONTRIBUTING_LANDED_COST_LINK_WHERE }, data: { allocated: true } })
  }

  await tx.purchaseOrder.update({ where: { id }, data: { status: newStatus } })
  // Nothing more comes for this order, so freight shared with it may have nothing left to wait for.
  await receiveCompletedFreightForGoodsOrders(tx, [id])

  const billedAhead = computeBilledAheadOfReceipt({
    lines: lineLanded,
    invoiceLines: po.invoices.flatMap((inv) => inv.lines),
  })
  return {
    reference: po.reference,
    previousStatus: po.status,
    newStatus,
    keptReceivedStock,
    landedQty: roundQuantity(landedQty, 4).toNumber(),
    droppedQty: roundQuantity(droppedQty, 4).toNumber(),
    billedAhead,
    landedCostRecalc,
  }
}

export type SettleCloseShortDeps = {
  logActivity: typeof logActivity
  queueLandedCostAdjustmentJournals: typeof queueLandedCostAdjustmentJournals
}

const defaultSettleDeps: SettleCloseShortDeps = { logActivity, queueLandedCostAdjustmentJournals }

/**
 * After the close-short transaction committed: post the freight reallocation's journals (DR Inventory / CR Transit for retained
 * units, DR COGS / CR Transit for sold units; the existing queue, behind the existing holds, keyed by the adjustment's event key so
 * the in-transaction outbox row and this call are one posting), write the credit-floor WARNING, and log each COGS correction.
 * Returns operator-facing warnings. Never throws: the close already committed.
 */
export async function settleCloseShortRevaluation(
  recalc: LandedCostRecalcResult | null,
  /** `undone`: the revaluation follows closed units being reopened, not an order or a line being closed. */
  outcome: Pick<RetireOutcome, 'reference'> & { undone?: boolean },
  poId: string,
  deps: SettleCloseShortDeps = defaultSettleDeps,
): Promise<string[]> {
  if (!recalc) return []
  const warnings: string[] = []
  try {
    await logLandedCostCreditFloorActivities(recalc)
  } catch (error) {
    console.error('Failed to log close-short credit-floor activity:', error)
  }
  for (const w of recalc.warnings) warnings.push(w.message)
  try {
    await deps.queueLandedCostAdjustmentJournals(recalc)
  } catch (error) {
    console.error('Failed to queue close-short freight reallocation journals:', error)
    warnings.push('The freight reallocation is saved, but its accounting journals could not be queued now; they are held in the retry outbox.')
  }
  for (const adj of recalc.cogsAdjustments) {
    try {
      await deps.logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: poId,
        action: 'cogs_adjusted',
        tag: 'purchase',
        level: 'INFO',
        description: `Retrospective COGS correction of ${adj.totalDelta.toFixed(2)} for ${outcome.reference} ${outcome.undone ? 'after reopening closed units on it (freight reallocated)' : 'after closing it short (freight reallocated onto the units received)'}`,
        metadata: { totalDelta: adj.totalDelta, reason: outcome.undone ? 'purchase_order_line_closed_short_undone' : 'purchase_order_closed_short' },
      })
    } catch (error) {
      console.error('Failed to log close-short COGS adjustment:', error)
    }
  }
  return warnings
}

/** Something arrived AND something never will. A fully received order that is closed is not "closed short". */
export function isClosedShort(outcome: Pick<RetireOutcome, 'keptReceivedStock' | 'droppedQty'>): boolean {
  return outcome.keptReceivedStock && outcome.droppedQty > PO_LANDED_QTY_EPSILON
}

export function describeRetireOutcome(outcome: RetireOutcome, intent: PoRetireIntent): string {
  const verb = intent === 'cancel' ? 'Cancelled' : 'Closed'
  if (isClosedShort(outcome)) {
    return `${verb} ${outcome.reference} as closed short: ${outcome.droppedQty} unit(s) still due were dropped; the ${outcome.landedQty} unit(s) received stay in stock at their cost.`
  }
  // Fully received: nothing is cancelled or dropped, so "Closed" whichever button was pressed.
  if (outcome.keptReceivedStock) return `Closed ${outcome.reference} with all ${outcome.landedQty} unit(s) received.`
  return `${verb} ${outcome.reference}. Nothing had been received, so stock and accounts are unchanged.`
}

export const BILLED_AHEAD_CLOSE_PER_LINE = 'To settle them, close the missing units per line before closing the order.'

export function describeBilledAhead(lines: readonly BilledAheadLine[], options: { wasPartReceived?: boolean } = {}): string | null {
  if (lines.length === 0) return null
  const parts = lines.map((l) => `${l.sku ?? l.poLineId}: billed ${l.billedQty}, received ${l.landedQty} (${l.excessQty} over, about ${l.excessValueBase.toFixed(2)} base)`)
  return `Billed ahead of receipt: ${parts.join('; ')}. Goods-in-transit keeps a debit for these until the supplier issues a credit note.`
    + (options.wasPartReceived ? ` ${BILLED_AHEAD_CLOSE_PER_LINE}` : '')
}
