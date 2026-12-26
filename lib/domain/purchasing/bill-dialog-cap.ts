/**
 * THE ONE rule for how much of an order line may be billed, shared by the server (validatePurchaseInvoiceLineLimits, on create and
 * edit) and by the new-bill and edit-bill dialogs. No imports: the dialogs are client components.
 *
 * "Ordered" here leaves out the units closed as never arriving that were never billed (purchaseOrderLineBillableOrderedQty; written out
 * again below because this module takes no imports, and held equal by a test).
 *
 * A prepaid supplier may bill up to the ordered quantity. Any other supplier may bill what is kept (computed on the server, see
 * purchaseOrderLineKeptQty) plus the billed units the supplier has since credited in a POSTED credit note for returned goods: those
 * were billed once and taken back, so they no longer count against what is kept. Never more than ordered. A draft credit, a manual
 * (money only) credit and a credit that records no units free nothing.
 */
export function purchaseBillOrderedQty(line: { qty: number; qtyClosedShort: number; qtyClosedBilled: number }): number {
  const unbilledClosed = line.qtyClosedShort - line.qtyClosedBilled
  return unbilledClosed > 0 ? Math.max(0, round4(line.qty - unbilledClosed)) : line.qty
}

export function purchaseBillQtyCap(
  line: { qty: number; qtyKept: number; qtyClosedShort: number; qtyClosedBilled: number; qtyCredited?: number },
  billed: number,
  supplierPrepaid: boolean,
): number {
  const ordered = purchaseBillOrderedQty(line)
  if (supplierPrepaid) return ordered
  const credited = Math.max(0, Math.min(line.qtyCredited ?? 0, billed))
  return Math.min(ordered, round4(line.qtyKept + credited))
}

/** The most the new-bill dialog offers for one order line. */
export function purchaseBillDialogCap(
  line: { qty: number; qtyKept: number; qtyBilled: number; qtyClosedShort: number; qtyClosedBilled: number; qtyCredited?: number },
  supplierPrepaid: boolean,
): number {
  if (supplierPrepaid) return purchaseBillOrderedQty(line) - line.qtyBilled
  return Math.max(0, round4(purchaseBillQtyCap(line, line.qtyBilled, supplierPrepaid) - line.qtyBilled))
}

/**
 * The most the edit-bill dialog allows on one row of an existing bill: the rule over the line's TOTAL billed (every bill, this one
 * included), less what the other rows take. The quantity already on the row stays editable, and never above ordered.
 */
export function purchaseBillEditMaxQty(
  line: { qty: number; qtyKept: number; qtyBilled: number; qtyClosedShort: number; qtyClosedBilled: number; qtyCredited?: number },
  rowQty: number,
  supplierPrepaid: boolean,
): number {
  const billedElsewhere = line.qtyBilled - rowQty
  const allowed = Math.max(0, round4(purchaseBillQtyCap(line, line.qtyBilled, supplierPrepaid) - billedElsewhere))
  return Math.min(round4(purchaseBillOrderedQty(line) - billedElsewhere), Math.max(allowed, rowQty))
}

/** Quantities are kept at 4 decimal places. */
function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}
