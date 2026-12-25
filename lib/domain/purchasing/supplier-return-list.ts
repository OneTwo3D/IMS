import { db } from '@/lib/db'

/**
 * The returns to suppliers for the Supplier Returns page: everything waiting to be shipped, and what was shipped lately.
 * Returns booked before shipping was recorded have no state and appear in neither. No cost or price is read.
 */

export const RECENTLY_SHIPPED_DAYS = 90
export const RECENTLY_SHIPPED_CAP = 200

export type SupplierReturnListLine = { id: string; sku: string; name: string; qty: number; warehouse: string | null; asked: string | null }

export type SupplierReturnListItem = {
  id: string
  reference: string
  poId: string
  poReference: string
  returnedAt: string
  /** What was asked of the supplier; null when the return did not record it. */
  outcome: 'CREDIT' | 'REPLACEMENT' | null
  reason: string | null
  notes: string | null
  shippedAt: string | null
  shippedBy: string | null
  carrier: string | null
  trackingNumber: string | null
  lines: SupplierReturnListLine[]
  /** What the supplier is asked for, in words; null when the return did not record it. */
  asked: string | null
}

export type SupplierReturnGroup = { supplierId: string; supplierName: string; returns: SupplierReturnListItem[] }

export type SupplierReturnList = { waiting: SupplierReturnGroup[]; shipped: SupplierReturnGroup[]; shippedCapped: boolean }

/**
 * What the supplier is being asked for now. A return that asked for a replacement and was then changed to a credit
 * ("Supplier will credit instead") asks for a credit: nothing of it is awaited any more.
 */
export function supplierReturnAsks(row: {
  outcome: SupplierReturnListItem['outcome']
  lines: ReadonlyArray<{ replacementValues: ReadonlyArray<{ qtyCancelled: unknown }> }>
}): SupplierReturnListItem['outcome'] {
  const credited = row.lines.some((line) => line.replacementValues.some((value) => Number(value.qtyCancelled) > 0))
  return credited ? 'CREDIT' : row.outcome
}

/**
 * The same in words, for the list and the returns note. A return changed to a credit after part of it had been replaced
 * must not ask for credit on the whole of it, so it says both numbers, and on each line when there is more than one.
 */
export function supplierReturnWording(row: {
  outcome: SupplierReturnListItem['outcome']
  lines: ReadonlyArray<{ replacementValues: ReadonlyArray<{ qtyCancelled: unknown; qtyReplaced: unknown }> }>
}): { asked: string | null; lines: Array<string | null> } {
  const outcome = supplierReturnAsks(row)
  const perLine = row.lines.map((line) => ({
    credit: line.replacementValues.reduce((sum, value) => sum + Number(value.qtyCancelled), 0),
    replaced: line.replacementValues.reduce((sum, value) => sum + Number(value.qtyReplaced), 0),
  }))
  const round = (value: number) => Math.round(value * 1e4) / 1e4
  const credit = round(perLine.reduce((sum, line) => sum + line.credit, 0))
  const replaced = round(perLine.reduce((sum, line) => sum + line.replaced, 0))
  const split = credit > 0 && replaced > 0
  return {
    asked: split ? `Credit requested for ${credit}; ${replaced} already replaced`
      : outcome === 'REPLACEMENT' ? 'Replacement requested' : outcome === 'CREDIT' ? 'Credit requested' : null,
    lines: perLine.map((line) => split && perLine.length > 1
      ? [line.credit > 0 && `credit for ${round(line.credit)}`, line.replaced > 0 && `${round(line.replaced)} already replaced`].filter(Boolean).join(', ') || null
      : null),
  }
}

const SELECT = {
  id: true, reference: true, poId: true, returnedAt: true, reason: true, notes: true, state: true, outcome: true,
  shippedAt: true, shippedById: true, carrier: true, trackingNumber: true,
  po: { select: { reference: true, supplierId: true, supplier: { select: { name: true } } } },
  lines: {
    select: {
      id: true, qtyReturned: true, warehouseId: true, poLine: { select: { description: true, product: { select: { sku: true, name: true } } } },
      replacementValues: { select: { qtyCancelled: true, qtyReplaced: true } },
    },
    orderBy: { id: 'asc' },
  },
} as const

export async function loadSupplierReturnList(now: Date = new Date()): Promise<SupplierReturnList> {
  const since = new Date(now.getTime() - RECENTLY_SHIPPED_DAYS * 86_400_000)
  const [waiting, shipped] = await Promise.all([
    db.purchaseReturn.findMany({ where: { state: 'AWAITING_SHIPMENT' }, select: SELECT, orderBy: [{ returnedAt: 'asc' }, { id: 'asc' }] }),
    db.purchaseReturn.findMany({
      where: { state: 'SHIPPED', shippedAt: { gte: since } },
      select: SELECT,
      orderBy: [{ shippedAt: 'desc' }, { id: 'asc' }],
      take: RECENTLY_SHIPPED_CAP + 1,
    }),
  ])
  const rows = [...waiting, ...shipped]
  const [warehouses, users] = await Promise.all([
    db.warehouse.findMany({ where: { id: { in: [...new Set(rows.flatMap((r) => r.lines.flatMap((l) => l.warehouseId ? [l.warehouseId] : [])))] } }, select: { id: true, name: true } }),
    db.user.findMany({ where: { id: { in: [...new Set(rows.flatMap((r) => r.shippedById ? [r.shippedById] : []))] } }, select: { id: true, name: true, email: true } }),
  ])
  const warehouseNames = new Map(warehouses.map((w) => [w.id, w.name]))
  const userNames = new Map(users.map((u) => [u.id, u.name || u.email]))

  const group = (list: typeof rows): SupplierReturnGroup[] => {
    const groups = new Map<string, SupplierReturnGroup>()
    for (const row of list) {
      let entry = groups.get(row.po.supplierId)
      if (!entry) groups.set(row.po.supplierId, entry = { supplierId: row.po.supplierId, supplierName: row.po.supplier.name, returns: [] })
      const wording = supplierReturnWording(row)
      entry.returns.push({
        id: row.id,
        reference: row.reference ?? row.id,
        poId: row.poId,
        poReference: row.po.reference,
        returnedAt: row.returnedAt.toISOString(),
        outcome: supplierReturnAsks(row),
        asked: wording.asked,
        reason: row.reason,
        notes: row.notes,
        shippedAt: row.shippedAt?.toISOString() ?? null,
        shippedBy: row.shippedById ? userNames.get(row.shippedById) ?? 'a former user' : null,
        carrier: row.carrier,
        trackingNumber: row.trackingNumber,
        lines: row.lines.map((line, index) => ({
          asked: wording.lines[index] ?? null,
          id: line.id,
          sku: line.poLine.product.sku,
          name: line.poLine.description || line.poLine.product.name,
          qty: Number(line.qtyReturned),
          warehouse: line.warehouseId ? warehouseNames.get(line.warehouseId) ?? line.warehouseId : null,
        })),
      })
    }
    return [...groups.values()].sort((a, b) => a.supplierName.localeCompare(b.supplierName))
  }

  return {
    waiting: group(waiting),
    shipped: group(shipped.slice(0, RECENTLY_SHIPPED_CAP)),
    shippedCapped: shipped.length > RECENTLY_SHIPPED_CAP,
  }
}
