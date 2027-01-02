import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { buildTemplateCsv, toCsv, csvResponse } from '@/lib/csv'
import { requireApiAuth } from '@/lib/auth/server'
import { personalDataExportDenied, recordPersonalDataExport } from '@/lib/security/personal-data-export-guard'
import { hasPermission } from '@/lib/permissions'
import { buildSalesOrderListWhere } from '@/lib/domain/lists/order-list-query'
import { ORDER_EXPORT_ORDER_LIMIT, orderExportTooLargeMessage, salesExportFilter, salesFilterIsActive } from '@/lib/domain/lists/list-export'
import { resolveCustomFieldListFilter } from '@/lib/custom-fields/filter'
import { loadActiveDefinitions } from '@/lib/custom-fields/values-service'

const HEADERS = [
  'orderKey',
  'customerName',
  'customerEmail',
  'currency',
  'fxRateToBase',
  'shipFromWarehouseCode',
  'sku',
  'qty',
  'unitPriceForeign',
  'lineDiscountForeign',
  'lineDiscountStr',
  'taxRateName',
  'taxRateValue',
  'orderTaxRateName',
  'orderTaxRateValue',
  'pricesIncludeVat',
  'shippingService',
  'shippingForeign',
  'orderDiscountForeign',
  'expectedDelivery',
  'salesRep',
  'notes',
]
// The export adds the order's invoicing state as the LAST column (no existing column moves). The import template does not carry it: the import
// ignores it (it reads columns by name), because invoicing state is derived from the order's invoices, never imported.
const EXPORT_HEADERS = [...HEADERS, 'invoicingState']
const REQUIRED_HEADERS = ['customerName', 'sku', 'qty', 'unitPriceForeign']

export async function GET(req: NextRequest) {
  const session = await requireApiAuth()
  if (session instanceof NextResponse) return session
  if (!hasPermission(session.user.role, 'sales')) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  if (req.nextUrl.searchParams.get('template')) {
    return csvResponse(buildTemplateCsv(HEADERS, REQUIRED_HEADERS), 'sales-orders-template.csv')
  }
  const denied = personalDataExportDenied(session, req.url)
  if (denied) return denied

  // The list's filters, read and applied as the list does. None set: every order, as before.
  const params = req.nextUrl.searchParams
  const filter = salesExportFilter(params)
  if (params.get('cf') && params.get('cfv')) {
    const customField = resolveCustomFieldListFilter(await loadActiveDefinitions(db, 'SALES_ORDER'), params.get('cf')!, params.get('cfv')!)
    if (customField) filter.customField = customField
  }
  const filtered = salesFilterIsActive(filter)

  const rows = await db.salesOrder.findMany({
    ...(filtered ? { where: buildSalesOrderListWhere(filter) } : {}),
    orderBy: { createdAt: 'desc' },
    include: {
      shipFromWarehouse: { select: { code: true } },
      lines: {
        select: {
          sku: true,
          qty: true,
          unitPriceForeign: true,
          discountAmount: true,
          discountStr: true,
          taxRate: { select: { name: true, rate: true } },
        },
      },
    },
    // One more than the cap when filtered, so that a file cut short is never sent as the filtered list.
    take: filtered ? ORDER_EXPORT_ORDER_LIMIT + 1 : ORDER_EXPORT_ORDER_LIMIT,
  })
  if (rows.length > ORDER_EXPORT_ORDER_LIMIT) {
    return NextResponse.json({ error: orderExportTooLargeMessage('sales') }, { status: 413 })
  }
  const data: Record<string, unknown>[] = []
  for (const order of rows) {
    const orderKey = order.orderNumber ?? order.externalOrderNumber ?? order.id
    for (const line of order.lines) {
      data.push({
        orderKey,
        customerName: order.customerName,
        customerEmail: order.customerEmail,
        currency: order.currency,
        fxRateToBase: Number(order.fxRateToBase).toFixed(8),
        shipFromWarehouseCode: order.shipFromWarehouse?.code ?? '',
        sku: line.sku,
        qty: Number(line.qty),
        unitPriceForeign: Number(line.unitPriceForeign).toFixed(6),
        lineDiscountForeign: Number(line.discountAmount ?? 0).toFixed(4),
        lineDiscountStr: line.discountStr ?? '',
        taxRateName: line.taxRate?.name ?? '',
        taxRateValue: line.taxRate ? Number(line.taxRate.rate).toFixed(4) : '',
        orderTaxRateName: order.taxRateName ?? '',
        orderTaxRateValue: order.taxRatePercent != null ? Number(order.taxRatePercent).toFixed(4) : '',
        pricesIncludeVat: order.pricesIncludeVat ? 'TRUE' : 'FALSE',
        shippingService: order.shippingService ?? '',
        shippingForeign: Number(order.shippingForeign).toFixed(4),
        orderDiscountForeign: Number(order.discountAmount ?? 0).toFixed(4),
        expectedDelivery: order.expectedDelivery?.toISOString().slice(0, 10),
        salesRep: order.salesRep ?? '',
        notes: order.notes ?? '',
        invoicingState: order.invoicingState,
      })
    }
  }
  const unrecorded = await recordPersonalDataExport(session, req.url, data.length)
  if (unrecorded) return unrecorded
  return csvResponse(toCsv(data, EXPORT_HEADERS), `sales-orders-${new Date().toISOString().slice(0, 10)}.csv`)
}
