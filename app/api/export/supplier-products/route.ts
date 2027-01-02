import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { buildTemplateCsv, toCsv, csvResponse } from '@/lib/csv'
import { requireApiAuth } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { supplierSearchWhere } from '@/lib/domain/lists/supplier-search'
import { SUPPLIER_PRODUCTS_IMPORT_HEADERS, SUPPLIER_PRODUCTS_REQUIRED_HEADERS } from '@/lib/suppliers/supplier-product-csv'

const HEADERS = [...SUPPLIER_PRODUCTS_IMPORT_HEADERS]
const REQUIRED_HEADERS = [...SUPPLIER_PRODUCTS_REQUIRED_HEADERS]

export async function GET(req: NextRequest) {
  const session = await requireApiAuth()
  if (session instanceof NextResponse) return session
  if (!hasPermission(session.user.role, 'purchasing')) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  if (req.nextUrl.searchParams.get('template')) {
    return csvResponse(buildTemplateCsv(HEADERS, REQUIRED_HEADERS), 'supplier-products-template.csv')
  }
  // The last unit cost is a cost figure: without inventory.prices (Warehouse, Read-only) the column stays in the file (so the layout lines up) but is blank, and is not read.
  const canSeeCosts = hasPermission(session.user.role, 'inventory.prices')
  // The suppliers list's search box: the costs of the suppliers it shows.
  const search = req.nextUrl.searchParams.get('search')?.trim()
  const rows = await db.supplierProduct.findMany({
    ...(search ? { where: { supplier: supplierSearchWhere(search) } } : {}),
    orderBy: [{ supplier: { name: 'asc' } }, { product: { sku: 'asc' } }],
    select: {
      ...(canSeeCosts ? { lastUnitCost: true } : {}),
      currency: true, supplierSku: true, leadTimeDays: true,
      supplier: { select: { name: true } }, product: { select: { sku: true } },
    },
  })
  const data = rows.map((r) => ({
    supplierName: r.supplier.name, sku: r.product.sku, lastUnitCost: canSeeCosts && 'lastUnitCost' in r ? String(r.lastUnitCost) : '', currency: r.currency,
    supplierSku: r.supplierSku, leadTimeDays: r.leadTimeDays,
  }))
  return csvResponse(toCsv(data, HEADERS), `supplier-products-${new Date().toISOString().slice(0, 10)}.csv`)
}
