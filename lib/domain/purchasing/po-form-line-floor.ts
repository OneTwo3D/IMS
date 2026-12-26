/**
 * The lowest quantity the purchase order form lets a saved line go to, and whether the line is locked (above zero). The twin of
 * lineQtyFloor (po-edit-plan.ts), which decides on save; written out here because the form is client code and that module is not.
 */
export function poFormLineFloorQty(line: {
  qtyOrdinaryReceived: number
  qtyBilled: number
  qtyCreditableReturned: number
  qtyClosedShort: number
  qtyClosedBilled: number
}): number {
  return Math.max(
    line.qtyOrdinaryReceived + line.qtyClosedShort,
    line.qtyBilled + (line.qtyClosedShort - line.qtyClosedBilled),
    line.qtyCreditableReturned,
    0,
  )
}
