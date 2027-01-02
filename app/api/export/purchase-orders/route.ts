import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { buildTemplateCsv, toCsv, csvResponse } from '@/lib/csv'
import { requireApiAuth } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { buildPurchaseOrderListWhere } from '@/lib/domain/lists/order-list-query'
import { ORDER_EXPORT_ORDER_LIMIT, orderExportTooLargeMessage, purchaseExportFilter, purchaseFilterIsActive } from '@/lib/domain/lists/list-export'

const HEADERS = [
  'orderKey',
  'supplierName',
  'currency',
  'fxRateToBase',
  'destinationWarehouseCode',
  'sku',
  'qty',
  'unitCostForeign',
  'lineDiscountForeign',
  'lineDiscountStr',
  'taxRateName',
  'taxRateValue',
  'orderTaxRateName',
  'orderTaxRateValue',
  'pricesIncludeVat',
  'supplierRef',
  'expectedDelivery',
  // The line's own date (blank = follows expectedDelivery). Read back by the importer (importPurchaseOrdersCsv).
  'lineExpectedDelivery',
  'orderDiscountForeign',
  'notes',
  // The order's created day (UTC). A SYSTEM import (the first load) prices a foreign order at the end of this day; any other import prices it now.
  'createdOn',
  // The order's additional costs as one net amount (read back by the importer); exported as their sum, with the descriptions joined.
  'orderCostForeign',
  'orderCostDescription',
  'orderCostKind',
  // The pack the line was ordered in (blank for pieces); qty and unitCostForeign are always per piece.
  'purchaseUnit',
  'purchaseUnitFactor',
]
const REQUIRED_HEADERS = ['supplierName', 'sku', 'qty', 'unitCostForeign']

export async function GET(req: NextRequest) {
  const session = await requireApiAuth()
  if (session instanceof NextResponse) return session
  if (!hasPermission(session.user.role, 'purchasing')) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  // Supplier prices are cost figures: without inventory.prices (Warehouse, Read-only) the price and discount columns stay in the file
  // (so a template or an import mapping still lines up) but are blank. The line price and discount columns are not selected from the database; the order-level discount is read with the order row and blanked on output.
  const canSeeCosts = hasPermission(session.user.role, 'inventory.prices')

  if (req.nextUrl.searchParams.get('template')) {
    return csvResponse(buildTemplateCsv(HEADERS, REQUIRED_HEADERS), 'purchase-orders-template.csv')
  }
  // The list's filters, applied as the list does. None set: every order, as before.
  const filter = purchaseExportFilter(req.nextUrl.searchParams)
  const filtered = purchaseFilterIsActive(filter)
  const rows = await db.purchaseOrder.findMany({
    ...(filtered ? { where: buildPurchaseOrderListWhere(filter) } : {}),
    orderBy: { createdAt: 'desc' },
    include: {
      supplier: { select: { name: true } },
      freightCostLines: { orderBy: { sortOrder: 'asc' }, select: { description: true, vatable: true, distributionMethod: true, kind: true } },
      destinationWarehouse: { select: { code: true } },
      lines: {
        // Stable line order (form order), so an export round-trips and is reproducible.
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        select: {
          qty: true,
          ...(canSeeCosts ? { unitCostForeign: true, discountAmount: true, discountStr: true } : {}),
          expectedDelivery: true,
          purchaseUnit: { select: { name: true, conversionFactor: true, active: true } },
          taxRate: { select: { name: true, rate: true } },
          product: { select: { sku: true } },
        },
      },
    },
    take: filtered ? ORDER_EXPORT_ORDER_LIMIT + 1 : ORDER_EXPORT_ORDER_LIMIT,
  })
  if (rows.length > ORDER_EXPORT_ORDER_LIMIT) {
    return NextResponse.json({ error: orderExportTooLargeMessage('purchase') }, { status: 413 })
  }
  const data: Record<string, unknown>[] = []
  for (const po of rows) {
    // The importer writes one non-vatable, BY_VALUE cost: only additional costs that are exactly that are exported (blank otherwise, and for a user who may not see costs).
    const costs = po.freightCostLines ?? []
    const orderCost = canSeeCosts && Number(po.directFreightForeign ?? 0) > 0 && costs.length > 0 && costs.every((c) => !c.vatable && c.distributionMethod === 'BY_VALUE')
      ? {
          orderCostForeign: Number(po.directFreightForeign).toFixed(4),
          orderCostDescription: costs.map((c) => c.description).join(' + '),
          orderCostKind: costs.every((c) => c.kind === 'SHIPPING') ? 'SHIPPING' : '',
        }
      : { orderCostForeign: '', orderCostDescription: '', orderCostKind: '' }
    for (const l of po.lines) {
      data.push({
        orderKey: po.reference,
        supplierName: po.supplier.name,
        currency: po.currency,
        fxRateToBase: Number(po.fxRateToBase).toFixed(8),
        destinationWarehouseCode: po.destinationWarehouse?.code ?? '',
        sku: l.product.sku,
        qty: Number(l.qty),
        unitCostForeign: canSeeCosts && 'unitCostForeign' in l ? Number(l.unitCostForeign).toFixed(6) : '',
        lineDiscountForeign: canSeeCosts && 'discountAmount' in l ? Number(l.discountAmount ?? 0).toFixed(4) : '',
        lineDiscountStr: canSeeCosts && 'discountStr' in l ? (l.discountStr ?? '') : '',
        taxRateName: l.taxRate?.name ?? '',
        taxRateValue: l.taxRate ? Number(l.taxRate.rate).toFixed(4) : '',
        orderTaxRateName: po.taxRateName ?? '',
        orderTaxRateValue: po.taxRatePercent != null ? Number(po.taxRatePercent).toFixed(4) : '',
        // Purchase orders do not persist the original entry convention, only
        // the effective net unit cost. Export the round-trip value in net form.
        pricesIncludeVat: 'FALSE',
        supplierRef: po.supplierRef ?? '',
        expectedDelivery: po.expectedDelivery?.toISOString().slice(0, 10),
        lineExpectedDelivery: l.expectedDelivery?.toISOString().slice(0, 10) ?? '',
        orderDiscountForeign: canSeeCosts ? Number(po.discountAmount ?? 0).toFixed(4) : '',
        notes: po.notes ?? '',
        createdOn: po.createdAt.toISOString().slice(0, 10),
        ...orderCost,
        // An inactive unit is left out: the importer matches active units only.
        purchaseUnit: l.purchaseUnit?.active ? l.purchaseUnit.name : '',
        purchaseUnitFactor: l.purchaseUnit?.active ? Number(l.purchaseUnit.conversionFactor) : '',
      })
    }
  }
  return csvResponse(toCsv(data, HEADERS), `purchase-orders-${new Date().toISOString().slice(0, 10)}.csv`)
}
