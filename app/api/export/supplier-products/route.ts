import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { buildTemplateCsv, toCsv, csvResponse } from '@/lib/csv'
import { requireApiAuth } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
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
  const rows = await db.supplierProduct.findMany({
    orderBy: [{ supplier: { name: 'asc' } }, { product: { sku: 'asc' } }],
    include: { supplier: { select: { name: true } }, product: { select: { sku: true } } },
  })
  const data = rows.map((r) => ({
    supplierName: r.supplier.name, sku: r.product.sku, lastUnitCost: r.lastUnitCost.toString(), currency: r.currency,
    supplierSku: r.supplierSku, leadTimeDays: r.leadTimeDays,
  }))
  return csvResponse(toCsv(data, HEADERS), `supplier-products-${new Date().toISOString().slice(0, 10)}.csv`)
}
