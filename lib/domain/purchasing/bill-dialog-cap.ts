/**
 * The most the new-bill dialog offers for one order line. It mirrors the server's validatePurchaseInvoiceLineLimits:
 * a prepaid supplier may bill up to the ordered quantity; any other supplier up to what is kept (computed on the
 * server, see purchaseOrderLineKeptQty), never more than ordered. No imports: the dialog is a client component.
 */
export function purchaseBillDialogCap(
  line: { qty: number; qtyKept: number; qtyBilled: number },
  supplierPrepaid: boolean,
): number {
  if (supplierPrepaid) return line.qty - line.qtyBilled
  return Math.max(0, Math.min(line.qty, line.qtyKept) - line.qtyBilled)
}
