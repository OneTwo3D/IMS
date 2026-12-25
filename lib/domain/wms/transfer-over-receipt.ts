// decimal-boundary-ok: report-only (refusal message text; the comparisons use the shared decimal-safe helpers)
/**
 * An APPROVED over-receipt on a stock-transfer ASN line.
 *
 * The warehouse booked in more units than the ASN expected and an operator approved the review. The excess units were
 * never dispatched, so the dispatch snapshot has no cost layer for them. They are costed as ADDITIONAL units moved from
 * the SOURCE warehouse: consumed from the source's FIFO layers (oldest first, the same strict consume an ordinary
 * dispatch uses) and received at the destination at that cost. Nothing is invented: when the source cannot cover the
 * excess the approval is refused and the event stays in Sync > Exceptions for the operator.
 *
 * Pure helpers only; the writes live in booked-in-service.ts under the transfer and stock-level locks it already holds.
 */
import { canDispatchTransferQty, isCostLayerCoverageSufficient } from '@/lib/domain/inventory/transfer-availability'
import { decimalToNumber, type DecimalLike } from '@/lib/decimal'

const EXCESS_EPSILON = 0.0001

/**
 * The part of a line's stock increment that lies beyond the ASN's expected quantity.
 *
 * `currentReceivedQty` is the warehouse's booked quantity, `lastProcessedReceivedQty` what earlier events already
 * accounted. Units up to `expectedQty` are the ordinary receipt (they absorb manual receipts / snapshot credit
 * first), so the excess is what is booked above `max(expectedQty, lastProcessed)`, never more than the stock that is
 * actually being added.
 */
export function transferOverReceiptExcessQty(input: {
  expectedQty: number
  currentReceivedQty: number
  lastProcessedReceivedQty: number
  stockQtyToAdd: number
}): number {
  const above = input.currentReceivedQty - Math.max(input.expectedQty, input.lastProcessedReceivedQty)
  const excess = Math.min(input.stockQtyToAdd, above)
  return excess > EXCESS_EPSILON ? excess : 0
}

export type TransferExcessSourceCheck = {
  sku: string
  sourceWarehouseCode: string
  requestedQty: number
  quantity: DecimalLike | null | undefined
  reservedQty: DecimalLike | null | undefined
  layerCoveredQty: DecimalLike | null | undefined
}

/** Null when the source can cover the excess, otherwise the operator-readable reason it cannot. */
export function transferExcessSourceShortfall(check: TransferExcessSourceCheck): string | null {
  if (!canDispatchTransferQty(check.quantity, check.reservedQty, check.requestedQty)) {
    const available = decimalToNumber(check.quantity ?? 0) - decimalToNumber(check.reservedQty ?? 0)
    return `${check.sku}: ${check.requestedQty} unit(s) over the expected quantity, but ${check.sourceWarehouseCode} has only ${available} available`
  }
  if (!isCostLayerCoverageSufficient(check.layerCoveredQty, check.requestedQty)) {
    return `${check.sku}: ${check.requestedQty} unit(s) over the expected quantity, but ${check.sourceWarehouseCode} has only ${decimalToNumber(check.layerCoveredQty ?? 0)} covered by cost layers`
  }
  return null
}

/**
 * The excess the operator was shown: read from the persisted review (`reviewDetails.lines`), by ASN line, the same way the
 * dry run measures it (the raw remote figure above max(expected, already processed)). A line the review does not mention
 * counts as 0, so an approval can never exceed what was put in front of the operator.
 */
export function reviewedTransferOverReceiptExcessQty(reviewedLines: unknown, asnLineMapId: string): number {
  if (!Array.isArray(reviewedLines)) return 0
  for (const entry of reviewedLines) {
    if (!entry || typeof entry !== 'object') continue
    const line = entry as Record<string, unknown>
    if (line.asnLineMapId !== asnLineMapId) continue
    const remote = Number(line.currentRemoteReceivedQty)
    const expected = Number(line.expectedQty)
    const processed = Number(line.lastProcessedReceivedQty)
    if (![remote, expected, processed].every(Number.isFinite)) return 0
    const above = remote - Math.max(expected, processed)
    return above > EXCESS_EPSILON ? above : 0
  }
  return 0
}

/**
 * Units of the transfer LINE not yet landed once this event's ordinary (dispatched) bookings have landed. `landedQty` is the
 * line's landed figure (received plus unabsorbed snapshot credit), and a booking moves it by exactly its `stockQtyToAdd`
 * less the excess (NOT by `qtyReceived`, which also counts units a snapshot credit had already landed). Anything above zero
 * would still land from the dispatch snapshot: costing a booking's excess from the source as well would charge the source
 * twice for units that already left it.
 */
export function transferLineInTransitAfterBooking(input: { lineQty: number; landedQty: number; ordinaryStockQtyAdded: number }): number {
  const outstanding = input.lineQty - input.landedQty - input.ordinaryStockQtyAdded
  return outstanding > EXCESS_EPSILON ? outstanding : 0
}

export function transferExcessDriftReason(input: { sku: string; approvalExcessQty: number; reviewedExcessQty: number }): string {
  return `${input.sku}: the warehouse now shows ${input.approvalExcessQty} unit(s) over the expected quantity, more than the ${input.reviewedExcessQty} that was reviewed; review the new figure and approve again`
}

export function transferExcessInTransitReason(input: { sku: string; excessQty: number; inTransitQty: number }): string {
  return `${input.sku}: ${input.excessQty} unit(s) over the expected quantity, but ${input.inTransitQty} unit(s) of this transfer line are not yet landed once this booking is in, so the excess cannot be told apart from them; land those first (book them in at the warehouse) or correct the transfer's ASN rows`
}

export function transferOverReceiptRefusalMessage(externalAsnId: string, reasons: string[]): string {
  return `Warehouse booked-in over-receipt for ASN ${externalAsnId} cannot be approved, nothing was booked: ${reasons.join('; ')}. The excess units are costed from the source warehouse's stock; fix the cause (source stock, or the warehouse's booked quantity), then approve again.`
}

export function transferOverReceiptStaleReviewReason(reason: 'missing' | 'changed'): string {
  return reason === 'missing'
    ? 'the approval did not name the review it was given (reviewedGeneratedAt); read the review again and approve that version'
    : 'the review changed since the approval was prepared (the warehouse figures or the review were refreshed); read the review again and approve the new version'
}
