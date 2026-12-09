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

export function transferOverReceiptRefusalMessage(externalAsnId: string, reasons: string[]): string {
  return `Warehouse booked-in over-receipt for ASN ${externalAsnId} cannot be approved: the source warehouse cannot cover the excess units, and they are costed from the source warehouse's stock (${reasons.join('; ')}). Correct the source stock (or the warehouse's booked quantity), then approve again.`
}
