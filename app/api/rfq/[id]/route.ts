import { NextResponse } from 'next/server'
import { requireApiAuth, type AuthSession } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { db } from '@/lib/db'
import { packsForStockQty } from '@/lib/domain/purchasing/purchase-unit-packs'
import { supplierQuoteWithheld, supplierSentPurchaseOrderWhere } from '@/lib/domain/purchasing/supplier-portal-visibility'
import { renderRfqPdfBuffer, loadRfqDocumentTemplate, RFQ_PO_SELECT, type RfqPurchaseOrder, type RfqDocumentTemplate } from '@/lib/purchase-rfq-pdf'

type RfqSession = AuthSession | NextResponse
type RfqRouteDependencies = {
  authorize: () => Promise<RfqSession>
  hasPermission: typeof hasPermission
  /**
   * One read. With `supplierId` (a SUPPLIER session) the row must also belong to that supplier and be
   * one the buyer has sent; ownership, visibility and the data rendered all come from this query, so
   * a reassignment or status change cannot slip in between a check and a reload.
   */
  findPurchaseOrder: (id: string, supplierId?: string) => Promise<RfqPurchaseOrder | null>
  findDocumentTemplate: () => Promise<RfqDocumentTemplate | null>
  renderPdf: (po: RfqPurchaseOrder, tpl: RfqDocumentTemplate | null) => Promise<Response>
}

const defaultRfqRouteDependencies: RfqRouteDependencies = {
  authorize: requireApiAuth,
  hasPermission,
  findPurchaseOrder(id, supplierId) {
    return db.purchaseOrder.findFirst({
      where: supplierId === undefined ? { id } : { id, supplierId, ...supplierSentPurchaseOrderWhere() },
      select: RFQ_PO_SELECT,
    })
  },
  findDocumentTemplate() {
    return loadRfqDocumentTemplate()
  },
  renderPdf: renderRfqPdf,
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return handleRfqGetRequest({ params })
}

/** @internal Route adapter seam for tests that need to exercise promised params. */
export async function handleRfqGetRequest(
  { params }: { params: Promise<{ id: string }> },
  overrides: Partial<RfqRouteDependencies> = {},
) {
  return handleRfqGet(await params, overrides)
}

/** @internal Exported for tests; production callers should use the route GET handler. */
export async function handleRfqGet(
  params: { id: string },
  overrides: Partial<RfqRouteDependencies> = {},
) {
  const dependencies = { ...defaultRfqRouteDependencies, ...overrides }
  const session = await dependencies.authorize()
  if (session instanceof NextResponse) return session

  const isSupplier = session.user.role === 'SUPPLIER'
  if (!isSupplier && !dependencies.hasPermission(session.user.role, 'purchasing')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const { id } = params

  // Suppliers get 403 for anything they cannot see (not theirs, not sent, or absent) to avoid ID
  // existence leaks. The scope is part of the single data query, never a separate pre-check.
  if (isSupplier && !session.user.supplierId) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const po = await dependencies.findPurchaseOrder(id, isSupplier ? session.user.supplierId! : undefined)

  if (!po) {
    return isSupplier
      ? NextResponse.json({ error: 'Forbidden' }, { status: 403 })
      : NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  const tpl = await dependencies.findDocumentTemplate()
  return dependencies.renderPdf(isSupplier ? withoutOtherSuppliersQuote(po, session.user.supplierId!) : po, tpl)
}

/** A supplier's copy of a reassigned order: no date from the earlier supplier's quote, and the quantities the buyer asked for. */
function withoutOtherSuppliersQuote(po: RfqPurchaseOrder, supplierId: string): RfqPurchaseOrder {
  if (!supplierQuoteWithheld({ status: po.status ?? '', supplierQuoteSupplierId: po.supplierQuoteSupplierId }, supplierId)) return po
  return {
    ...po,
    expectedDelivery: null,
    // The stored pack count belongs to the earlier quote too: count the requested quantity, or print it without packs.
    lines: po.lines.map((l) => {
      const qty = l.supplierRequestedQty ?? null
      const packs = qty != null && l.purchaseUnit?.conversionFactor != null ? packsForStockQty(qty, l.purchaseUnit.conversionFactor) : null
      const purchaseUnit = packs == null && l.purchaseUnit ? { ...l.purchaseUnit, abbreviation: l.purchaseUnit.stockUnitName } : l.purchaseUnit
      return { ...l, qty, purchaseUnitQty: packs, purchaseUnit }
    }),
  }
}

async function renderRfqPdf(po: RfqPurchaseOrder, tpl: RfqDocumentTemplate | null) {
  const buffer = await renderRfqPdfBuffer(po, tpl)
  return new NextResponse(new Uint8Array(buffer), {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="RFQ-${po.reference}.pdf"`,
    },
  })
}
