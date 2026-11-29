/**
 * COST VISIBILITY ON PURCHASE ORDERS.
 *
 * Owner ruling: supplier purchase prices are hidden from Warehouse and Read-only. Both hold `purchasing` (Warehouse to receive goods,
 * Read-only to read), so `purchasing` cannot be the gate. The gate is `inventory.prices` (ADMIN, MANAGER, FINANCE) - the permission that
 * already withholds stock value and product cost layers from the same two roles.
 *
 * These helpers run on the SERVER, on the already-mapped read models, so the figures never reach the browser. Quantities, SKUs, statuses,
 * dates, references and receiving state are untouched: Warehouse can still see and receive every line. Pure: no database, no session.
 */
import type { PoDetail, PoLineRow, PoRow } from '@/app/actions/purchase-orders'

/** A PO header with every money figure zeroed and `costsHidden` set. The tax rate and FX rate are rates, not amounts, and stay. */
export function withholdPoRowCosts<T extends PoRow>(row: T): T {
  return {
    ...row,
    subtotalForeign: 0,
    subtotalBase: 0,
    taxForeign: 0,
    taxBase: 0,
    totalForeign: 0,
    totalBase: 0,
    directFreightForeign: 0,
    directFreightBase: 0,
    orderDiscountStr: null,
    orderDiscountForeign: 0,
    costsHidden: true,
  }
}

export function withholdPoLineCosts(line: PoLineRow): PoLineRow {
  return {
    ...line,
    unitCostForeign: 0,
    unitCostBase: 0,
    discountStr: null,
    discountAmount: 0,
    totalForeign: 0,
    totalBase: 0,
    grossUnitCostBase: 0,
  }
}

/**
 * The full detail read model without any cost. Bills and supplier credit notes are withheld entirely (they are amounts owed), as are the
 * freight cost lines and the landed-cost figures; the count of bills (`invoiceCount`, `isInvoiced`) stays because it is a status, not a price.
 */
export function withholdPoDetailCosts(detail: PoDetail): PoDetail {
  return {
    ...withholdPoRowCosts(detail),
    lines: detail.lines.map(withholdPoLineCosts),
    invoices: [],
    supplierCreditNotes: [],
    freightCostLines: [],
    freightCostLinesFingerprint: '',
    linkedFreightPos: detail.linkedFreightPos.map((l) => ({
      ...l,
      freightPo: { ...l.freightPo, totalForeign: 0, totalBase: 0, costLines: [] },
    })),
    totalLandedCostBase: 0,
    landedCostFloors: [],
    linkedPrimaryPos: detail.linkedPrimaryPos.map((p) => ({ ...p, totalBase: 0 })),
  }
}
