'use server'

import { CLEARED_APPROVAL } from '@/lib/domain/purchasing/po-approval'
import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { auth } from '@/lib/auth'
import { logActivity } from '@/lib/activity-log'
import { checkRateLimit } from '@/lib/rate-limit'
import { roundQuantity, toDecimal } from '@/lib/domain/math/decimal'
import type { ProductLifecycleStatus } from '@/app/generated/prisma/client'
import { assertSupplierOwnsResource, SupplierPortalAccessError, type SupplierPortalContext } from '@/lib/security/supplier-portal-boundary'
import { sessionAccessDenial } from '@/lib/auth/session-state'
import { applyHeaderOrderDiscount, resolveHeaderOrderDiscountForeign } from '@/lib/domain/purchasing/order-discount'
import { calcRequotedLineAmounts } from '@/lib/domain/purchasing/quote-line-amounts'
import { supplierQuoteLinesRefusal } from '@/lib/domain/purchasing/supplier-quote-lines'
import { SUPPLIER_QUOTABLE_STATUSES, SUPPLIER_RFQ_STAGE_STATUSES, SUPPLIER_RFQ_VIEWABLE_STATUSES, supplierPurchaseOrderWhere, supplierQuoteWithheld } from '@/lib/domain/purchasing/supplier-portal-visibility'
import { packsForStockQty } from '@/lib/domain/purchasing/purchase-unit-packs'
import { planQuotedShipping, SUPPLIER_QUOTE_SHIPPING_SETTING_KEY, SUPPLIER_QUOTED_SHIPPING_DESCRIPTION, type RefusedShippingReplace } from '@/lib/domain/purchasing/quote-shipping'
import { readPoEditFacts } from '@/lib/domain/purchasing/po-edit-plan'
import { formatCountryDisplay } from '@/lib/countries'
import { z } from 'zod'

// ---------------------------------------------------------------------------
// Auth helper — the supplier portal's session gate
// ---------------------------------------------------------------------------

/**
 * The gate every endpoint in this module sits behind (o3d-512h round 4).
 *
 * Codex round 4, finding 1: this used to read `auth()` and check only that the
 * role was SUPPLIER and a supplierId was bound. That is the same function round
 * 3 deleted from app/actions/allocation.ts for shadowing `requireAuth` — it
 * accepted any session-shaped object with the right role, including:
 *
 *   * a REVOKED login (`sessionInvalidReason`): an admin deactivating the
 *     supplier user, or "sign out all sessions", bumps sessionVersion /
 *     forceLogoutAt, and the jwt callback stamps the reason on the very next
 *     request — but nothing here read it, so the revoked token kept working
 *     until it expired 30 days later;
 *   * a REASSIGNED login: app/actions/users.ts bumps sessionVersion whenever
 *     role or supplierId changes, so the old token carries the OLD supplierId
 *     and, with the version mismatch ignored, kept reading the previous
 *     company's RFQs and prices;
 *   * a session with the password accepted and the SECOND FACTOR not yet
 *     presented, which requireAuth sends to /2fa and this let straight through.
 *
 * The decision is now the shared one — lib/auth/session-state.ts:
 * sessionAccessDenial — so this gate cannot drift from requireAuth again. What
 * stays local is what is specific to this surface: the principal must be a
 * SUPPLIER with a supplier bound, and every endpoint scopes its query to that
 * supplierId (a supplier_portal permission proves nothing, because every
 * supplier holds all of them).
 *
 * Returns null rather than throwing because that is this module's refusal shape:
 * every caller null-checks it and returns an empty result without reading
 * anything.
 */
async function requireSupplier(): Promise<SupplierPortalContext | null> {
  const session = await auth()
  if (sessionAccessDenial(session?.user)) return null
  const user = session?.user
  if (!user || user.role !== 'SUPPLIER' || !user.supplierId) return null
  return { userId: user.id, supplierId: user.supplierId }
}

function sanitizeSupplierRef(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, 120)
}

/** Free text a supplier typed: control characters out, line breaks kept. */
function sanitizeSupplierNote(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim()
}

/** The buyer's warehouse a supplier is asked to deliver to: name and address only. */
const SHIP_TO_SELECT = { name: true, addressLine1: true, addressLine2: true, city: true, postcode: true, country: true } as const

export type SupplierShipTo = { name: string; addressLines: string[] }

function toShipTo(w: { name: string; addressLine1: string | null; addressLine2: string | null; city: string | null; postcode: string | null; country: string | null } | null | undefined): SupplierShipTo | null {
  if (!w) return null
  const country = w.country ? formatCountryDisplay(w.country) : null
  return { name: w.name, addressLines: [w.addressLine1, w.addressLine2, w.city, w.postcode, country].filter((part): part is string => Boolean(part)) }
}

/**
 * An id as a supplier's browser sends it. The `string` type of an argument is not enforced on a server action, and an object
 * reaches Prisma as a FILTER (`{ not: '' }`), which would match other suppliers' rows wherever a query is keyed on the id alone.
 */
const portalIdSchema = z.string().min(1).max(100)

const supplierQuoteSchema = z.object({
  supplierRef: z.string().trim().max(120).optional().default(''),
  notes: z.string().max(2000).optional().default(''),
  expectedDelivery: z.string()
    .trim()
    .max(40)
    .refine((value) => value === '' || !Number.isNaN(Date.parse(value)), 'Expected delivery must be a valid date')
    .optional()
    .default(''),
  shippingCost: z.number().finite().min(0).max(1_000_000),
  shippingMethod: z.string()
    .trim()
    .max(160)
    .regex(/^[\p{L}\p{N}\s.,'’()/_+-]*$/u, 'Shipping method contains unsupported characters')
    .optional()
    .default(''),
  lines: z.array(z.object({
    lineId: z.string().min(1),
    unitPrice: z.number().finite().min(0).max(1_000_000),
    qty: z.number().finite().positive().max(1_000_000),
    freeOfCharge: z.boolean().optional().default(false),
    note: z.string().max(500).optional().default(''),
  })).max(500),
})

const supplierProductEditSchema = z.object({
  name: z.string().trim().max(160).optional(),
  description: z.string().trim().max(5000).optional(),
  supplierSku: z.string()
    .trim()
    .max(120)
    .regex(/^[A-Za-z0-9._:/#@+ -]*$/, 'Supplier SKU contains unsupported characters')
    .optional(),
})

/** A quote the order does not allow. Its text is for the supplier. */
class SupplierQuoteRefusal extends Error {}

function roundDecimalString(value: ReturnType<typeof toDecimal>, precision: number): string {
  return roundQuantity(value, precision).toString()
}

// ---------------------------------------------------------------------------
// Supplier's RFQs (requests the buyer has sent, whether or not the supplier has quoted yet).
// A DRAFT is the buyer's unsent work and is never shown to the supplier.
// ---------------------------------------------------------------------------

export type SupplierPoRow = {
  id: string
  reference: string
  status: string
  currency: string
  expectedDelivery: string | null
  supplierRef: string | null
  createdAt: string
  lineCount: number
}

/** A list row. Reference and date are left out where they may be another supplier's. */
function toSupplierPoRow(
  o: {
    id: string; reference: string; status: string; currency: string; expectedDelivery: Date | null; supplierRef: string | null
    createdAt: Date; supplierQuoteSupplierId: string | null; _count: { lines: number }
  },
  supplierId: string,
): SupplierPoRow {
  const withheld = supplierQuoteWithheld(o, supplierId)
  return {
    id: o.id,
    reference: o.reference,
    status: o.status,
    currency: o.currency,
    expectedDelivery: withheld ? null : o.expectedDelivery?.toISOString() ?? null,
    supplierRef: withheld ? null : o.supplierRef,
    createdAt: o.createdAt.toISOString(),
    lineCount: o._count.lines,
  }
}

export async function getSupplierRfqs(): Promise<SupplierPoRow[]> {
  const ctx = await requireSupplier()
  if (!ctx) return []

  const orders = await db.purchaseOrder.findMany({
    where: { supplierId: ctx.supplierId, status: { in: [...SUPPLIER_RFQ_STAGE_STATUSES] } },
    select: {
      id: true, reference: true, status: true, currency: true,
      expectedDelivery: true, supplierRef: true, createdAt: true, supplierQuoteSupplierId: true,
      _count: { select: { lines: true } },
    },
    orderBy: { createdAt: 'desc' },
  })

  return orders.map((o) => toSupplierPoRow(o, ctx.supplierId))
}

export async function getSupplierOrders(): Promise<SupplierPoRow[]> {
  const ctx = await requireSupplier()
  if (!ctx) return []

  const orders = await db.purchaseOrder.findMany({
    where: { supplierId: ctx.supplierId, ...supplierPurchaseOrderWhere() },
    select: {
      id: true, reference: true, status: true, currency: true,
      expectedDelivery: true, supplierRef: true, createdAt: true, supplierQuoteSupplierId: true,
      _count: { select: { lines: true } },
    },
    orderBy: { createdAt: 'desc' },
  })

  return orders.map((o) => toSupplierPoRow(o, ctx.supplierId))
}

// ---------------------------------------------------------------------------
// One purchase order, as the supplier needs it to supply it
// ---------------------------------------------------------------------------

export type SupplierOrderLine = {
  id: string
  productSku: string
  productName: string
  supplierSku: string | null
  qty: number
  purchaseUnitQty: number | null
  purchaseUnitName: string | null
  unitPrice: number
  discount: number
  total: number
  expectedDelivery: string | null
}

export type SupplierOrderDetail = {
  po: Omit<SupplierPoRow, 'lineCount'> & {
    buyerNotes: string | null
    shipTo: SupplierShipTo | null
    subtotal: number
    orderDiscount: number
    tax: number
    additionalCosts: number
    total: number
  }
  lines: SupplierOrderLine[]
}

/**
 * The agreed order: what the purchase order PDF the buyer sends already states, and nothing else. Never internal notes (on the
 * order or its lines), base-currency or landed costs, FX rates or approval facts. Scope and data come from one query.
 */
export async function getSupplierOrderDetail(poId: string): Promise<SupplierOrderDetail | null> {
  const ctx = await requireSupplier()
  if (!ctx) return null
  if (!portalIdSchema.safeParse(poId).success) return null

  const po = await db.purchaseOrder.findFirst({
    where: { id: poId, supplierId: ctx.supplierId, ...supplierPurchaseOrderWhere() },
    select: {
      id: true, reference: true, status: true, currency: true, expectedDelivery: true, supplierRef: true, createdAt: true, notes: true,
      supplierQuoteSupplierId: true,
      subtotalForeign: true, discountAmount: true, taxForeign: true, directFreightForeign: true, totalForeign: true,
      destinationWarehouse: { select: SHIP_TO_SELECT },
      lines: {
        select: {
          id: true, productId: true, description: true, qty: true, purchaseUnitQty: true, unitCostForeign: true, discountAmount: true,
          totalForeign: true, expectedDelivery: true,
          purchaseUnit: { select: { abbreviation: true } },
          product: { select: { sku: true, name: true } },
        },
        orderBy: { sortOrder: 'asc' },
      },
    },
  })
  if (!po) return null

  const supplierProducts = await db.supplierProduct.findMany({
    where: { supplierId: ctx.supplierId, productId: { in: po.lines.map((l) => l.productId) } },
    select: { productId: true, supplierSku: true },
  })
  const skus = new Map(supplierProducts.map((sp) => [sp.productId, sp.supplierSku]))
  const withheld = supplierQuoteWithheld(po, ctx.supplierId)

  return {
    po: {
      id: po.id,
      reference: po.reference,
      status: po.status,
      currency: po.currency,
      expectedDelivery: withheld ? null : po.expectedDelivery?.toISOString() ?? null,
      supplierRef: withheld ? null : po.supplierRef,
      createdAt: po.createdAt.toISOString(),
      buyerNotes: po.notes,
      shipTo: toShipTo(po.destinationWarehouse),
      subtotal: Number(po.subtotalForeign),
      orderDiscount: Number(po.discountAmount),
      tax: Number(po.taxForeign),
      additionalCosts: Number(po.directFreightForeign),
      total: Number(po.totalForeign),
    },
    lines: po.lines.map((l) => ({
      id: l.id,
      productSku: l.product.sku,
      productName: l.description?.trim() || l.product.name,
      supplierSku: skus.get(l.productId) ?? null,
      qty: Number(l.qty),
      purchaseUnitQty: l.purchaseUnitQty != null ? Number(l.purchaseUnitQty) : null,
      purchaseUnitName: l.purchaseUnit?.abbreviation ?? null,
      unitPrice: Number(l.unitCostForeign),
      discount: Number(l.discountAmount),
      total: Number(l.totalForeign),
      expectedDelivery: l.expectedDelivery?.toISOString() ?? null,
    })),
  }
}

// ---------------------------------------------------------------------------
// Supplier's products (via SupplierProduct)
// ---------------------------------------------------------------------------

export type SupplierProductRow = {
  id: string
  sku: string
  name: string
  description: string | null
  supplierSku: string | null
  imageUrl: string | null
  lifecycleStatus: ProductLifecycleStatus
}

export async function getSupplierProducts(): Promise<SupplierProductRow[]> {
  const ctx = await requireSupplier()
  if (!ctx) return []

  const links = await db.supplierProduct.findMany({
    where: { supplierId: ctx.supplierId },
    select: {
      supplierSku: true,
      product: {
        select: { id: true, sku: true, name: true, description: true, imageUrl: true, parent: { select: { imageUrl: true } }, lifecycleStatus: true },
      },
    },
    orderBy: { product: { name: 'asc' } },
  })

  return links.map((l) => ({
    id: l.product.id,
    sku: l.product.sku,
    name: l.product.name,
    description: l.product.description,
    supplierSku: l.supplierSku,
    imageUrl: l.product.imageUrl ?? l.product.parent?.imageUrl ?? null,
    lifecycleStatus: l.product.lifecycleStatus,
  }))
}

// ---------------------------------------------------------------------------
// Supplier RFQ detail (line items without prices)
// ---------------------------------------------------------------------------

export type SupplierRfqLine = {
  id: string
  productSku: string
  productName: string
  /** Null where the quantity asked of this supplier is not known (the order's figure is another quote's). */
  qty: number | null
  supplierSku: string | null
  /** The supplier's own quote of this line, once sent. */
  quotedQty: number | null
  quoteNote: string | null
}

export type SupplierRfqExtras = {
  buyerNotes: string | null
  requestedDelivery: string | null
  shipTo: SupplierShipTo | null
  /** What the supplier sent with its quote; null before one is in. */
  quote: { shippingMethod: string | null; notes: string | null; expectedDelivery: string | null } | null
}

export async function getSupplierRfqDetail(poId: string): Promise<{
  po: SupplierPoRow & SupplierRfqExtras
  lines: SupplierRfqLine[]
} | null> {
  const ctx = await requireSupplier()
  if (!ctx) return null
  if (!portalIdSchema.safeParse(poId).success) return null

  try {
    const po = await db.purchaseOrder.findUnique({
      where: { id: poId },
      select: {
        id: true, supplierId: true, reference: true, status: true, currency: true,
        expectedDelivery: true, supplierRef: true, createdAt: true, notes: true,
        supplierQuoteSupplierId: true, supplierQuotedAt: true, supplierRequestedDelivery: true,
        supplierQuoteShippingMethod: true, supplierQuoteNotes: true,
        destinationWarehouse: { select: SHIP_TO_SELECT },
        _count: { select: { lines: true } },
        lines: {
          select: {
            id: true, qty: true, productId: true, supplierRequestedQty: true, supplierQuotedQty: true, supplierQuoteNote: true,
            product: { select: { sku: true, name: true } },
          },
          orderBy: { sortOrder: 'asc' },
        },
      },
    })
    if (!po) return null
    assertSupplierOwnsResource(ctx, po)
    if (!(SUPPLIER_RFQ_VIEWABLE_STATUSES as readonly string[]).includes(po.status)) return null

    // Get supplier SKUs
    const supplierProducts = await db.supplierProduct.findMany({
      where: { supplierId: ctx.supplierId },
      select: { productId: true, supplierSku: true },
    })
    const spMap = new Map(supplierProducts.map((sp) => [sp.productId, sp.supplierSku]))

    // Once quoted, the order is the buyer's to work on: show the supplier what was asked and what it answered, as recorded then.
    const quoted = po.status === 'QUOTE_RECEIVED'
    const ownQuote = po.supplierQuotedAt != null && po.supplierQuoteSupplierId === ctx.supplierId
    // After a quote `expectedDelivery` holds the supplier's date, so the buyer's request is the recorded one (unknown for older quotes).
    const withheld = supplierQuoteWithheld(po, ctx.supplierId)
    const requestedDelivery = withheld ? null : !quoted ? po.expectedDelivery : ownQuote ? po.supplierRequestedDelivery : null

    return {
      po: {
        id: po.id,
        reference: po.reference,
        status: po.status,
        currency: po.currency,
        expectedDelivery: withheld ? null : po.expectedDelivery?.toISOString() ?? null,
        supplierRef: withheld ? null : po.supplierRef,
        createdAt: po.createdAt.toISOString(),
        lineCount: po._count.lines,
        buyerNotes: po.notes,
        requestedDelivery: requestedDelivery?.toISOString() ?? null,
        shipTo: toShipTo(po.destinationWarehouse),
        quote: quoted && ownQuote
          ? { shippingMethod: po.supplierQuoteShippingMethod, notes: po.supplierQuoteNotes, expectedDelivery: po.expectedDelivery?.toISOString() ?? null }
          : null,
      },
      lines: po.lines.map((l) => {
        const answered = quoted && ownQuote && l.supplierQuotedQty != null
        // Once a quote is in, `qty` holds the quoted figure: show what the buyer asked for. A withheld quote never falls back to it.
        const asked = withheld ? l.supplierRequestedQty : quoted ? l.supplierRequestedQty ?? l.qty : l.qty
        return {
          id: l.id,
          productSku: l.product.sku,
          productName: l.product.name,
          qty: asked == null ? null : Number(asked),
          supplierSku: spMap.get(l.productId) ?? null,
          quotedQty: answered ? Number(l.supplierQuotedQty) : null,
          quoteNote: answered ? l.supplierQuoteNote : null,
        }
      }),
    }
  } catch (e) {
    if (e instanceof SupplierPortalAccessError) return null
    throw e
  }
}

// ---------------------------------------------------------------------------
// Supplier submits a quote (draft PO from RFQ)
// ---------------------------------------------------------------------------

export type SupplierQuoteLine = {
  lineId: string
  unitPrice: number
  qty: number
  /** The supplier states this line is supplied at no cost: the only way a price of 0 is accepted. */
  freeOfCharge?: boolean
  note?: string
}

export async function submitSupplierQuote(
  poId: string,
  data: {
    lines: SupplierQuoteLine[]
    supplierRef: string
    expectedDelivery: string
    shippingCost: number
    shippingMethod: string
    notes?: string
  },
): Promise<{ success: boolean; error?: string }> {
  try {
    const ctx = await requireSupplier()
    if (!ctx) return { success: false, error: 'Unauthorized' }
    const rl = await checkRateLimit(`supplier-quote:${ctx.supplierId}`, 20, 5 * 60_000)
    if (!rl.allowed) return { success: false, error: `Too many quote updates. Try again in ${rl.retryAfterSec}s.` }

    if (!portalIdSchema.safeParse(poId).success) return { success: false, error: 'RFQ not found or not accessible' }
    const parsed = supplierQuoteSchema.safeParse(data)
    if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid quote data' }
    const safeData = parsed.data
    const supplierRef = sanitizeSupplierRef(safeData.supplierRef)

    // Set inside the transaction when a buyer's Shipping line could not be replaced; reported after it commits.
    const quoteOutcome: { refusedShippingReplace: RefusedShippingReplace | null } = { refusedShippingReplace: null }
    const po = await db.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id
        FROM purchase_orders
        WHERE id = ${poId}
          AND "supplierId" = ${ctx.supplierId}
        FOR UPDATE
      `
      const lockedPo = await tx.purchaseOrder.findFirst({
        where: { id: poId, supplierId: ctx.supplierId, status: { in: [...SUPPLIER_QUOTABLE_STATUSES] } },
        select: {
          id: true, supplierId: true, reference: true, currency: true, fxRateToBase: true,
          discountStr: true, discountAmount: true, pricesIncludeVat: true,
          // o3d-4rp: the order-level fallback rate for lines with no per-line taxRate override,
          // mirroring createPurchaseOrder's orderDefaultCtx.rate.
          taxRatePercent: true,
          expectedDelivery: true,
          supplierQuoteSupplierId: true, supplierRequestedDelivery: true,
        },
      })
      if (!lockedPo) throw new Error('RFQ not found or not accessible')
      assertSupplierOwnsResource(ctx, lockedPo)

      const fxRate = toDecimal(lockedPo.fxRateToBase)
      if (!fxRate.gt(0)) {
        throw new Error(`Purchase order ${lockedPo.reference} has no valid FX rate; ask finance to refresh the RFQ before submitting a quote.`)
      }
      const effectiveFxRate = fxRate
      // Read under the order lock: the quote must cover exactly the lines the order has now.
      const orderLines = await tx.purchaseOrderLine.findMany({
        where: { poId },
        // o3d-4rp: the line's own rate, falling back to the order rate — the same precedence
        // resolvePurchaseLineTaxRates gives createPurchaseOrder.
        select: {
          id: true, qty: true, supplierRequestedQty: true, purchaseUnitId: true, purchaseUnit: { select: { conversionFactor: true } },
          taxRate: { select: { rate: true } }, product: { select: { sku: true, name: true } },
        },
        orderBy: { sortOrder: 'asc' },
      })
      const refusal = supplierQuoteLinesRefusal(
        orderLines.map((l) => ({ id: l.id, label: `${l.product.name} (${l.product.sku})` })),
        safeData.lines,
      )
      if (refusal) throw new SupplierQuoteRefusal(refusal)
      const orderLineById = new Map(orderLines.map((l) => [l.id, l]))
      // The order was quoted by another supplier before: what the order holds from that quote must not become this one's.
      const takenOver = lockedPo.supplierQuoteSupplierId != null && lockedPo.supplierQuoteSupplierId !== ctx.supplierId
      for (const line of safeData.lines) {
        const poLine = orderLineById.get(line.lineId)!

        // o3d-4rp: RECOMPUTE THE LINE TAX ON THE REQUOTED PRICE. Previously qty/unitCost/total were
        // rewritten here and taxForeign/taxBase were left at the ORIGINAL RFQ prices, then summed
        // into the PO tax totals and consumed by the o3d-lx1 header-discount split. See
        // calcRequotedLineAmounts for the conventions.
        const amounts = calcRequotedLineAmounts({
          qty: line.qty,
          quotedUnitPriceForeign: line.unitPrice,
          taxRate: poLine.taxRate?.rate ?? lockedPo.taxRatePercent ?? 0,
          pricesIncludeVat: lockedPo.pricesIncludeVat,
          fxRateToBase: effectiveFxRate,
        })

        const quotedQty = roundDecimalString(toDecimal(line.qty), 4)
        // The pack count moves with the quantity; where it cannot, the line drops the unit too, so no screen or document counts it in packs.
        const packs = poLine.purchaseUnit ? packsForStockQty(quotedQty, poLine.purchaseUnit.conversionFactor) : null

        await tx.purchaseOrderLine.update({
          where: { id: line.lineId },
          data: {
            qty: quotedQty,
            ...(poLine.purchaseUnitId && (packs == null ? { purchaseUnitId: null, purchaseUnitQty: null } : { purchaseUnitQty: packs })),
            unitCostForeign: roundDecimalString(amounts.unitCostForeign, 6),
            unitCostBase: roundDecimalString(amounts.unitCostBase, 6),
            totalForeign: roundDecimalString(amounts.totalForeign, 4),
            totalBase: roundDecimalString(amounts.totalBase, 4),
            taxForeign: roundDecimalString(amounts.taxForeign, 4),
            taxBase: roundDecimalString(amounts.taxBase, 4),
            // What this supplier's request page showed as asked of it.
            supplierRequestedQty: takenOver ? poLine.supplierRequestedQty : poLine.qty,
            supplierQuotedQty: quotedQty,
            supplierQuoteNote: sanitizeSupplierNote(line.note) || null,
          },
        })
      }

      const updatedLines = await tx.purchaseOrderLine.findMany({
        where: { poId },
        select: { totalForeign: true, totalBase: true, taxForeign: true, taxBase: true },
      })
      const grossSubtotalForeign = updatedLines.reduce((sum, line) => sum.add(line.totalForeign), toDecimal(0))
      const grossSubtotalBase = updatedLines.reduce((sum, line) => sum.add(line.totalBase), toDecimal(0))
      const grossTaxForeign = updatedLines.reduce((sum, line) => sum.add(line.taxForeign), toDecimal(0))
      const grossTaxBase = updatedLines.reduce((sum, line) => sum.add(line.taxBase), toDecimal(0))
      let shippingForeign = toDecimal(safeData.shippingCost)
      let shippingBase = shippingForeign.div(effectiveFxRate)
      // Supplier-quoted shipping as a freight cost line (landed + billable), behind a setting that defaults OFF; see quote-shipping.ts.
      const landQuotedShipping = (await tx.setting.findUnique({ where: { key: SUPPLIER_QUOTE_SHIPPING_SETTING_KEY }, select: { value: true } }))?.value === 'true'
      let quotedShippingPlan: ReturnType<typeof planQuotedShipping> | null = null
      if (landQuotedShipping) {
        const costLines = await tx.freightCostLine.findMany({
          where: { poId },
          select: { id: true, description: true, amountForeign: true, vatable: true, kind: true, _count: { select: { invoiceLines: true } } },
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        })
        // Goods already landed against the order are only looked up when a buyer SHIPPING line could be replaced.
        const hasBuyerShipping = costLines.some((c) => c.kind === 'SHIPPING' && c.description !== SUPPLIER_QUOTED_SHIPPING_DESCRIPTION)
        const landed = hasBuyerShipping ? ((await readPoEditFacts(tx, poId))?.anyLanded ?? false) : false
        quotedShippingPlan = planQuotedShipping({
          shippingForeign,
          fxRateToBase: effectiveFxRate,
          vatRate: lockedPo.taxRatePercent ?? 0,
          costLines: costLines.map(({ _count, ...c }) => ({ ...c, billed: _count.invoiceLines > 0 })),
          landed,
        })
        quoteOutcome.refusedShippingReplace = quotedShippingPlan.refusedReplace
        if (quotedShippingPlan.deleteIds.length > 0) {
          await tx.freightCostLine.deleteMany({ where: { id: { in: quotedShippingPlan.deleteIds }, poId } })
        }
        if (quotedShippingPlan.create) {
          await tx.freightCostLine.create({
            data: { poId, ...quotedShippingPlan.create, distributionMethod: 'BY_VALUE' },
          })
        }
        // The order's freight aggregate is the sum of its cost lines (buyer lines stay beside the supplier's shipping).
        shippingForeign = quotedShippingPlan.directFreightForeign
        shippingBase = quotedShippingPlan.directFreightBase
      }

      // o3d-lx1: reapply the RFQ's header discount to the requoted subtotal instead of leaving
      // discountAmount orphaned (which overstated subtotalBase/totalBase). A percentage discount
      // (discountStr like "10%") scales with the new prices; a fixed amount is kept (capped). The same
      // net/VAT split as createPurchaseOrder is applied so subtotalBase/taxBase/totalBase stay consistent.
      // Reapply in the SAME VAT convention the PO was created in (persisted per o3d-lx1), so a FIXED
      // inclusive-VAT discount is treated as gross — not re-grossed-up as if it were net. Existing RFQs
      // predating the column default to false (net), the typical purchase-order convention.
      const inclVat = lockedPo.pricesIncludeVat
      const orderDiscountForeign = resolveHeaderOrderDiscountForeign({
        discountStr: lockedPo.discountStr,
        originalDiscountForeign: Number(lockedPo.discountAmount ?? 0),
        subtotalForeign: grossSubtotalForeign.toNumber(),
        taxForeign: grossTaxForeign.toNumber(),
        inclVat,
      })
      const netted = applyHeaderOrderDiscount({
        subtotalForeign: grossSubtotalForeign.toNumber(),
        subtotalBase: grossSubtotalBase.toNumber(),
        taxForeign: grossTaxForeign.toNumber(),
        taxBase: grossTaxBase.toNumber(),
        orderDiscountForeign,
        inclVat,
        fxRate: effectiveFxRate.toNumber(),
      })
      const subtotalForeign = toDecimal(netted.subtotalForeign)
      const subtotalBase = toDecimal(netted.subtotalBase)
      // The buyer's vatable cost lines keep their VAT (it is not part of the line tax the requote recomputes).
      const taxForeign = toDecimal(netted.taxForeign).add(quotedShippingPlan?.costLineVatForeign ?? 0)
      const taxBase = toDecimal(netted.taxBase).add(quotedShippingPlan?.costLineVatBase ?? 0)

      const updated = await tx.purchaseOrder.updateMany({
        where: { id: poId, supplierId: ctx.supplierId, status: { in: [...SUPPLIER_QUOTABLE_STATUSES] } },
        data: {
          subtotalForeign: roundDecimalString(subtotalForeign, 4),
          subtotalBase: roundDecimalString(subtotalBase, 4),
          taxForeign: roundDecimalString(taxForeign, 4),
          taxBase: roundDecimalString(taxBase, 4),
          totalForeign: roundDecimalString(subtotalForeign.add(taxForeign).add(shippingForeign), 4),
          totalBase: roundDecimalString(subtotalBase.add(taxBase).add(shippingBase), 4),
          directFreightForeign: roundDecimalString(shippingForeign, 4),
          directFreightBase: roundDecimalString(shippingBase, 4),
          discountAmount: roundDecimalString(toDecimal(orderDiscountForeign), 4),
          // A blank reference or date keeps what the order holds, unless that may be an earlier supplier's: then the reference is
          // cleared and the date goes back to the one the buyer asked for before that quote.
          // The order's `notes` are the buyer's and are never written here.
          supplierRef: supplierRef || (takenOver ? null : undefined),
          expectedDelivery: safeData.expectedDelivery ? new Date(safeData.expectedDelivery) : takenOver ? lockedPo.supplierRequestedDelivery : undefined,
          supplierQuoteSupplierId: ctx.supplierId,
          supplierQuotedAt: new Date(),
          supplierRequestedDelivery: takenOver ? lockedPo.supplierRequestedDelivery : lockedPo.expectedDelivery,
          supplierQuoteShippingMethod: safeData.shippingMethod || null,
          supplierQuoteNotes: sanitizeSupplierNote(safeData.notes) || null,
          // Admin review is still required before a binding PO is sent.
          status: 'QUOTE_RECEIVED',
          poSentAt: null,
          // A new quote is new money: any earlier purchase-order approval no longer covers it.
          ...CLEARED_APPROVAL,
        },
      })
      if (updated.count === 0) throw new Error('RFQ status changed while quote was being submitted')
      return lockedPo
    })

    revalidatePath('/supplier/rfqs')
    revalidatePath('/supplier/orders')
    await logActivity({
      entityType: 'PURCHASE_ORDER', entityId: poId, action: 'supplier_quoted', tag: 'purchase', level: 'INFO',
      description: `Supplier submitted quote for ${po.reference}${supplierRef ? ` — ref: ${supplierRef}` : ''}`,
      metadata: { supplierRef, shippingCost: safeData.shippingCost },
    })
    const refusedShippingReplace = quoteOutcome.refusedShippingReplace
    if (refusedShippingReplace) {
      // A visible, operator-facing refusal row: the buyer's Shipping line was kept beside the supplier's (it is billed or landed).
      await logActivity({
        entityType: 'PURCHASE_ORDER', entityId: poId, action: 'supplier_quote_shipping_replace_refused', tag: 'purchase', level: 'WARNING',
        description: `${po.reference}: ${refusedShippingReplace.message}`,
        metadata: { reason: refusedShippingReplace.reason, costLineIds: refusedShippingReplace.lineIds },
      })
    }
    return { success: true }
  } catch (e) {
    if (e instanceof SupplierPortalAccessError) return { success: false, error: 'RFQ not found or not accessible' }
    if (e instanceof SupplierQuoteRefusal) return { success: false, error: e.message }
    return { success: false, error: String(e) }
  }
}

// ---------------------------------------------------------------------------
// Supplier proposes product edits (draft, needs admin approval)
// ---------------------------------------------------------------------------

export async function submitProductEdit(
  productId: string,
  data: { name?: string; description?: string; supplierSku?: string },
): Promise<{ success: boolean; error?: string }> {
  try {
    const ctx = await requireSupplier()
    if (!ctx) return { success: false, error: 'Unauthorized' }

    if (!portalIdSchema.safeParse(productId).success) return { success: false, error: 'Product not accessible' }
    const parsed = supplierProductEditSchema.safeParse(data)
    if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid product edit data' }
    const safeData = parsed.data

    // Verify product belongs to this supplier
    const link = await db.supplierProduct.findUnique({
      where: { supplierId_productId: { supplierId: ctx.supplierId, productId } },
      include: { product: { select: { sku: true } } },
    })
    if (!link) return { success: false, error: 'Product not accessible' }
    assertSupplierOwnsResource(ctx, link)

    await logActivity({
      entityType: 'PRODUCT', entityId: productId, action: 'supplier_edit_proposed', tag: 'inventory', level: 'INFO',
      description: `Supplier proposed edits for SKU ${link.product.sku}`,
      metadata: { supplierId: ctx.supplierId, proposedChanges: safeData },
    })
    revalidatePath('/supplier/products')
    return { success: true }
  } catch (e) {
    if (e instanceof SupplierPortalAccessError) return { success: false, error: 'Product not accessible' }
    return { success: false, error: String(e) }
  }
}
