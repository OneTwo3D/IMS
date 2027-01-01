/**
 * The units of one order line the refund dialog may still refund: ordered, less the units of earlier refunds of that line
 * and the returned units a return case has already paid back (`paidUnits`). The server refuses an excess under the order
 * lock (`createRefund`); this is the dialog saying so first. Import-free: a client component uses it.
 */
export function refundedUnitsOfLine(
  lineId: string,
  refunds: ReadonlyArray<{ lines: ReadonlyArray<{ salesOrderLineId?: string | null; qty: number; paidUnits?: number }> }>,
): number {
  let units = 0
  for (const refund of refunds) {
    for (const line of refund.lines) {
      if (line.salesOrderLineId === lineId) units += Math.max(0, line.qty) + (line.paidUnits ?? 0)
    }
  }
  return units
}

export function refundableUnits(orderedQty: number, refundedUnits: number): number {
  return Math.max(0, Number((orderedQty - refundedUnits).toFixed(4)))
}

/** The server's own wording for an excess quantity (refund-service.ts), or null when the quantity is allowed. */
export function refundQtyProblem(qty: number, refundable: number, description: string): string | null {
  if (qty < 0) return `Refund qty for "${description}" cannot be negative.`
  if (qty <= refundable + 1e-9) return null
  return `Refund qty ${qty} for "${description}" exceeds the ${refundable} still refundable on that line.`
}

/**
 * The dialog's quantity errors by order line. None once the refund is recorded and the dialog stays open on a warning: the
 * quantities still in the fields are the ones just refunded, and the refreshed order would flag them.
 */
export function refundQtyProblems(input: {
  recorded: boolean
  lines: ReadonlyArray<{ id: string; qty: number; qtyRefund: number; description: string }>
  refunds: Parameters<typeof refundedUnitsOfLine>[1]
}): Map<string, string> {
  if (input.recorded) return new Map()
  return new Map(input.lines.flatMap((line) => {
    const problem = refundQtyProblem(line.qtyRefund, refundableUnits(line.qty, refundedUnitsOfLine(line.id, input.refunds)), line.description)
    return problem ? [[line.id, problem] as const] : []
  }))
}
