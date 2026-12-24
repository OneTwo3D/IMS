import { createHash } from 'node:crypto'

import { uniqueViolationTargetsField } from '@/lib/db/prisma-unique-violation'

const MAX_KEY_PART_LENGTH = 200
const KEY_PART_RE = /^[A-Za-z0-9._-]+$/

function requireKeyPart(label: string, value: string): string {
  const normalized = value.trim()
  if (!normalized) throw new Error(`Stock movement idempotency key ${label} must not be blank`)
  if (normalized.length > MAX_KEY_PART_LENGTH) {
    throw new Error(`Stock movement idempotency key ${label} must be ${MAX_KEY_PART_LENGTH} characters or fewer`)
  }
  if (!KEY_PART_RE.test(normalized)) {
    throw new Error(`Stock movement idempotency key ${label} contains invalid characters`)
  }
  return normalized
}

const SALE_DISPATCH_KEY_PREFIX = 'SALE_DISPATCH:shipmentLine:'

export function saleDispatchMovementKey(shipmentLineId: string): string {
  return `${SALE_DISPATCH_KEY_PREFIX}${requireKeyPart('shipmentLineId', shipmentLineId)}`
}

/// Inverse of saleDispatchMovementKey: extract the shipmentLineId encoded in a
/// SALE_DISPATCH idempotency key, or null when the key is absent or not a
/// sale-dispatch key. The backfill migration that populates
/// stock_movements.shipmentLineId relies on this same prefix; keep them in sync.
export function parseSaleDispatchMovementKey(idempotencyKey: string | null | undefined): string | null {
  if (!idempotencyKey || !idempotencyKey.startsWith(SALE_DISPATCH_KEY_PREFIX)) return null
  const shipmentLineId = idempotencyKey.slice(SALE_DISPATCH_KEY_PREFIX.length)
  return shipmentLineId.length > 0 ? shipmentLineId : null
}

export function wmsPurchaseReceiptMovementKey(params: {
  asnLineMapId: string
  receiptEventId: string
}): string {
  return wmsReceiptMovementKey('PURCHASE_RECEIPT', params)
}

export function wmsTransferInMovementKey(params: {
  asnLineMapId: string
  receiptEventId: string
}): string {
  return wmsReceiptMovementKey('TRANSFER_IN', params)
}

/**
 * The two legs of an APPROVED transfer over-receipt's excess (units the warehouse booked beyond the ASN's expected
 * quantity): the units leave the SOURCE warehouse's FIFO layers and arrive at the destination at that cost. Distinct
 * kinds, so the excess legs never collide with the ordinary `TRANSFER_IN` of the same ASN line and event.
 */
export function wmsTransferOverReceiptOutMovementKey(params: {
  asnLineMapId: string
  receiptEventId: string
}): string {
  return wmsReceiptMovementKey('TRANSFER_OVER_RECEIPT_OUT', params)
}

export function wmsTransferOverReceiptInMovementKey(params: {
  asnLineMapId: string
  receiptEventId: string
}): string {
  return wmsReceiptMovementKey('TRANSFER_OVER_RECEIPT_IN', params)
}

function wmsReceiptMovementKey(
  kind: 'PURCHASE_RECEIPT' | 'TRANSFER_IN' | 'TRANSFER_OVER_RECEIPT_OUT' | 'TRANSFER_OVER_RECEIPT_IN',
  params: {
    asnLineMapId: string
    receiptEventId: string
  },
): string {
  return [
    kind,
    'wmsAsnLine',
    requireKeyPart('asnLineMapId', params.asnLineMapId),
    'receipt',
    requireKeyPart('receiptEventId', params.receiptEventId),
  ].join(':')
}

export function refundInboundMovementKey(params: {
  refundId: string
  refundLineId: string
  warehouseId: string
  productId: string
}): string {
  // One refund line of a kit returns several component products, so the product is part of what makes a
  // movement unique. refundId and warehouseId make grouped DB inspection straightforward and keep split
  // returns to different warehouses from colliding.
  return [
    'RETURN_INBOUND',
    'refund',
    requireKeyPart('refundId', params.refundId),
    'line',
    requireKeyPart('refundLineId', params.refundLineId),
    'warehouse',
    requireKeyPart('warehouseId', params.warehouseId),
    'product',
    requireKeyPart('productId', params.productId),
  ].join(':')
}

/**
 * Stock-adjustment key for one request that may book at most once whatever it says (the Goods in scrap): the token alone, so a retry with
 * changed content finds the first movement and is refused instead of booking again.
 */
export function requestOnceStockAdjustmentMovementKey(token: string): string {
  return `STOCK_ADJUSTMENT_ONCE:${requireKeyPart('token', token)}`
}

/**
 * The same for a change of one product's stock level (the scanner's POST /adjustments). A prefix of its own, so one request id
 * cannot be read as both a write-off and a change.
 */
export function requestOnceStockChangeMovementKey(token: string): string {
  return `STOCK_CHANGE_ONCE:${requireKeyPart('token', token)}`
}

/**
 * Manual stock-adjustment idempotency key: a per-submission token combined with a
 * content fingerprint of the adjustment's meaningful payload.
 *
 * The token (stable across retries of one submission — double-click / network retry)
 * dedups a genuine re-submit, while the fingerprint makes the key CONTENT-ADDRESSED:
 *  - pyf5 r9y2: an edit-and-resubmit under the same token produces a different key,
 *    so the changed adjustment is applied instead of being silently deduped to the
 *    prior movement.
 *  - pyf5 tllm: bulk lines are keyed by content, not by filtered-array index, so
 *    removing/reordering a line on retry can no longer shift keys onto the wrong line.
 *  - pyf5 snns: the fingerprint includes productId + warehouseId, so two requests can
 *    only share a key when they target the same stock row — where the FOR UPDATE lock
 *    already serialises them — eliminating the same-key/different-row P2002 race.
 */
export function manualStockAdjustmentMovementKey(params: {
  token: string
  productId: string
  warehouseId: string
  qty: number
  reasonId?: string | null
  note?: string | null
  unitCostBase?: number | null
  referenceType?: string | null
  referenceId?: string | null
}): string {
  const token = requireKeyPart('token', params.token)
  // Numbers reach the fingerprint as-entered for a given submission (the same form
  // input parses to the same value on every retry), so a retry always re-derives the
  // same key. Reject non-finite values defensively — NaN/Infinity would otherwise
  // stringify to null and silently merge distinct adjustments.
  if (!Number.isFinite(params.qty)) {
    throw new Error('Stock movement idempotency key qty must be a finite number')
  }
  if (params.unitCostBase != null && !Number.isFinite(params.unitCostBase)) {
    throw new Error('Stock movement idempotency key unitCostBase must be a finite number')
  }
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        productId: params.productId,
        warehouseId: params.warehouseId,
        qty: params.qty,
        reasonId: params.reasonId ?? null,
        // Canonicalize the note: a blank/whitespace note is stored identically to an
        // absent one (applyStockAdjustment treats '' as falsy), so they must hash to
        // the same key — otherwise a caller sending '' vs null for the same logical
        // adjustment could slip a duplicate movement past the dedupe.
        note: params.note?.trim() || null,
        unitCostBase: params.unitCostBase ?? null,
        referenceType: params.referenceType ?? null,
        referenceId: params.referenceId ?? null,
      }),
    )
    .digest('hex')
  return `STOCK_ADJUSTMENT:${token}:${fingerprint}`
}

/**
 * Is this the `stock_movements.idempotencyKey` unique violation — i.e. this exact movement
 * was already booked by an earlier delivery of the same request?
 *
 * o3d-5od: this used to read `error.meta.target` only, which the pg driver adapter never
 * populates, so it returned false for every real replay. See lib/db/prisma-unique-violation.ts.
 */
export function isStockMovementIdempotencyConflict(error: unknown): boolean {
  return uniqueViolationTargetsField(error, 'idempotencyKey')
}
