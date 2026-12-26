/**
 * AN ORDER EDIT UNDER A RETURN CASE. A case points at order lines, so an edit must not remove such a line, change what it
 * is, or leave it with fewer units than the cases hold. The caller holds the order lock (opening and approving take it too)
 * and asks BEFORE it writes anything.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { readCaseClaims, readOrderLineUnits } from '@/lib/domain/returns/availability'
import { matchContinuedOrderLines } from '@/lib/domain/sales/order-edit-lines'

export type OrderLineEdit = {
  removedLineIds: readonly string[]
  /** Lines that stay, with the product and quantity they would get. */
  kept: ReadonlyArray<{ lineId: string; productId: string | null; qty: DecimalInput }>
}

/**
 * A DRAFT is saved by replacing every line. A line that a return case points at cannot be replaced, so when every case on
 * the order was rejected or withdrawn, such a line is continued instead (same product), and the case keeps its line.
 * With a case still standing nothing is continued, and the refusal below answers as before.
 */
export async function draftLinesKeptForEndedCases(
  tx: Prisma.TransactionClient,
  orderId: string,
  existing: ReadonlyArray<{ id: string; productId: string | null }>,
  edited: ReadonlyArray<{ productId: string; orderLineId?: string }>,
): Promise<(string | null)[]> {
  const cases = await tx.returnCase.findMany({
    where: { orderId },
    select: { rejectedAt: true, withdrawnAt: true, lines: { select: { salesOrderLineId: true } }, amounts: { select: { salesOrderLineId: true } } },
  })
  if (cases.length === 0 || cases.some((row) => !row.rejectedAt && !row.withdrawnAt)) return edited.map(() => null)
  const named = new Set(cases.flatMap((row) => [...row.lines, ...row.amounts].map((line) => line.salesOrderLineId)))
  return matchContinuedOrderLines(existing.filter((line) => named.has(line.id)), edited)
}

/** A sentence that names the case when the edit must be refused, else null. */
export async function returnCaseOrderEditRefusal(tx: Prisma.TransactionClient, orderId: string, edit: OrderLineEdit): Promise<string | null> {
  const select = { salesOrderLineId: true, returnCase: { select: { number: true } } } as const
  const items = await tx.returnCaseLine.findMany({ where: { returnCase: { orderId } }, select })
  const fees = await tx.returnCaseAmount.findMany({ where: { returnCase: { orderId }, salesOrderLineId: { not: null } }, select })
  if (items.length === 0 && fees.length === 0) return null

  const refusal = (rows: ReadonlyArray<{ returnCase: { number: string } }>, what: string) => {
    const numbers = [...new Set(rows.map((row) => row.returnCase.number))].sort()
    return `Return case ${numbers.join(', ')} is on an order line this change would ${what}. Nothing was changed.`
  }
  const removed = new Set(edit.removedLineIds)
  const onRemoved = [...items, ...fees].filter((row) => removed.has(row.salesOrderLineId!))
  if (onRemoved.length > 0) return refusal(onRemoved, 'remove or replace')

  const lines = await tx.salesOrderLine.findMany({ where: { id: { in: edit.kept.map((line) => line.lineId) } }, select: { id: true, productId: true, qty: true } })
  const stored = new Map(lines.map((line) => [line.id, line]))
  const reduced = new Map<string, Decimal>()
  for (const next of edit.kept) {
    const line = stored.get(next.lineId)
    if (!line) continue
    const onLine = items.filter((row) => row.salesOrderLineId === next.lineId)
    if (onLine.length > 0 && line.productId !== next.productId) return refusal(onLine, 'give another product')
    const qty = toDecimal(next.qty)
    if (onLine.length > 0 && qty.lt(toDecimal(line.qty))) reduced.set(next.lineId, qty)
  }
  if (reduced.size === 0) return null

  // What the open and approved cases hold of each reduced line, kit units broken into by single parts included.
  const units = await readOrderLineUnits(tx, orderId)
  const claims = await readCaseClaims(tx, orderId)
  for (const [lineId, qty] of reduced) {
    const mine = claims.filter((claim) => claim.salesOrderLineId === lineId)
    let held = mine.filter((claim) => claim.componentProductId === null).reduce((sum, claim) => sum.add(claim.qty), toDecimal(0))
    let broken = toDecimal(0)
    for (const requirement of units.get(lineId)?.requirements ?? []) {
      if (!requirement.factor.gt(0)) continue
      const parts = mine.filter((claim) => claim.componentProductId === requirement.productId).reduce((sum, claim) => sum.add(claim.qty), toDecimal(0))
      const kits = parts.div(requirement.factor).ceil()
      if (kits.gt(broken)) broken = kits
    }
    held = held.add(broken)
    // Overlapping cases (a withdrawal is recorded whatever is free) can ask for more than the line has: never name more.
    const onLine = toDecimal(stored.get(lineId)!.qty)
    if (held.gt(onLine)) held = onLine
    if (qty.lt(held)) return refusal(items.filter((row) => row.salesOrderLineId === lineId), `reduce below the ${held.toFixed()} unit(s) it holds`)
  }
  return null
}
