import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { loadBundleAvailability } from '@/lib/products/bundle-availability'
import { effectiveLineEta } from '@/lib/domain/purchasing/line-eta'
import { loadPurchaseOrderLineOutstandingQty, requirePoLineOutstandingQty } from '@/lib/domain/inventory/po-line-landed-quantity'
import type { PurchaseOrderStatus } from '@/app/generated/prisma/client'
import type { AdjustmentReasonDirection } from '@/lib/domain/inventory/adjustment-reason-direction'
import type { StockCountKindValue } from '@/lib/domain/inventory/stock-count-plan'
import { labelCountryName } from '@/lib/products/label-origin'

/**
 * The scanner API's response shapes (docs/mobile-api.md). The app is built against these exact keys, and none of them carries
 * a cost, a price or customer data. Quantities are decimal strings.
 */

export type CatalogueItem = {
  id: string
  sku: string
  name: string
  barcode: string | null
  mpn: string | null
  imageUrl: string | null
  active: boolean
}

export type ProductCard = CatalogueItem & {
  hsCode: string | null
  /** For the printed product label. A variant takes each field it has none of from its parent. */
  label: ProductLabel
  stock: { warehouseId: string; code: string; name: string; qty: string; available: string }[]
  openPos: { id: string; reference: string; supplier: string; qtyOpen: string; expectedDelivery: string | null }[]
}

export type ProductLabel = { countryOfOrigin: string | null; manufacturer: string | null; manufacturerCity: string | null }

export type Meta = {
  apiVersion: 1
  serverVersion: string
  /** The newest scanner app on this server (GET /app downloads it); null when there is none. */
  app: { version: string; size: number } | null
  device: { id: string; name: string }
  operator: { name: string; role: string; expiresAt: string } | null
  pinRequired: boolean
  goodsInWarehouseId: string | null
  moveTargets: { id: string; code: string; name: string; type: 'STANDARD' | 'QUARANTINE' | 'RESTOCK' }[]
  scrapReasons: { id: string; name: string }[]
  stockCounts: true
  /** A parcel can be sent to the 3PL (the /parcel routes): from Restock to the 3PL warehouse; else null. */
  parcel: { from: CountWarehouse; to: CountWarehouse } | null
  /** Transfers can be received (the /transfers routes): false when the role may not transfer stock. */
  transfers: boolean
  /** What can be chosen for a short PO line (POST /pos/lines/:poLineId/short); [] when the role may not receive orders. */
  shortResolutions: ShortResolution[]
  /** Missing units can be closed on this scanner once the right person signs in with a PIN, whoever is signed in now. */
  shortClosing: boolean
  /** What can be asked of the supplier (POST /supplier-returns); [] = the scanner cannot return to a supplier. */
  supplierReturnOutcomes: SupplierReturnOutcomeName[]
  /** The active supplier return reasons, in their order. [] with no outcomes. */
  supplierReturnReasons: { id: string; name: string }[]
  /** Notifications are switched on and the sending key is configured (GET/PUT /push). */
  push: boolean
  /** The quarantine warehouse the IMS runs itself; null when there is none or more than one. */
  quarantine: CountWarehouse | null
  /** Returns can be booked (POST /returns). */
  returns: boolean
  /** The active return reasons, in their order. */
  returnReasons: { id: string; name: string }[]
  /** Both [] when the role may not adjust stock. */
  stockWarehouses: CountWarehouse[]
  adjustReasons: { id: string; name: string; effect: AdjustmentReasonDirection }[]
}

export type QuarantineHoldDto = { id: string; qty: string; reason: string; at: string; by: string }
export type QuarantineItem = {
  productId: string
  sku: string
  name: string
  barcode: string | null
  imageUrl: string | null
  qty: string
  available: string
  since: string | null
  holds: QuarantineHoldDto[]
}
export type QuarantineList = { warehouse: CountWarehouse | null; items: QuarantineItem[] }

/** MISSING means "not confirmed by the 3PL", not that the 3PL does not have it. */
export type ParcelNotice = 'SENT' | 'MISSING'
export type ParcelItem = { productId: string; sku: string; name: string; barcode: string | null; imageUrl: string | null; qty: string }
export type ParcelSent = { id: string; reference: string; dispatchedAt: string; units: string; notice: ParcelNotice; message: string | null }
export type ParcelView = {
  parcel: { id: string; reference: string; lines: ParcelItem[] } | null
  stock: (ParcelItem & { available: string })[]
  sent: ParcelSent[]
}

/** Stock counts are BLIND: no expected quantity, variance, cost or value is in any of these shapes. */
export type CountWarehouse = { id: string; code: string; name: string }
export type CountSummary = {
  id: string
  reference: string
  warehouse: CountWarehouse
  kind: StockCountKindValue
  createdAt: string
  lines: number
  counted: number
}
export type CountItem = { productId: string; sku: string; name: string; barcode: string | null; imageUrl: string | null; countedQty: string | null }
export type CountDetail = CountSummary & { open: boolean; items: CountItem[] }

export type ExpectedPo = {
  id: string
  reference: string
  supplier: string
  status: string
  expectedDelivery: string | null
  trackingNumber: string | null
  linesOpen: number
}

export type ExpectedTransfer = {
  id: string
  reference: string
  from: CountWarehouse
  to: CountWarehouse
  dispatchedAt: string | null
  courier: string | null
  trackingNumber: string | null
  linesOpen: number
}

export type TransferForReceipt = ExpectedTransfer & {
  lines: { id: string; productId: string; sku: string; name: string; barcode: string | null; imageUrl: string | null; qtySent: string; qtyOutstanding: string }[]
}

export type PoForReceipt = ExpectedPo & {
  destinationWarehouseId: string
  lines: { id: string; productId: string; sku: string; name: string; barcode: string | null; qtyOrdered: string; qtyOutstanding: string; qtyAwaitingReplacement: string }[]
}

export const SHORT_RESOLUTIONS = ['COMING_LATER', 'SUPPLIER_REFUND', 'WRITTEN_OFF'] as const
export type ShortResolution = (typeof SHORT_RESOLUTIONS)[number]

/**
 * The answer of POST /pos/lines/:poLineId/short. `closing` is there when the units were closed (supplier refund or written off), not for
 * "coming later".
 */
export type ShortAnswer = {
  requestId: string
  closing?: {
    id: string
    resolution: Exclude<ShortResolution, 'COMING_LATER'>
    qty: string
    billedQty: string
    creditNoteDrafted: boolean
    undone: boolean
  }
}

/** One line of a partly received order with something still outstanding. */
export type ShortLine = {
  poId: string
  poLineId: string
  reference: string
  supplier: string
  productId: string
  sku: string
  name: string
  barcode: string | null
  imageUrl: string | null
  qtyOrdered: string
  qtyReceived: string
  qtyShort: string
  /** Of `qtyShort`, the replacements the supplier still has to send. */
  qtyAwaitingReplacement: string
  since: string | null
  comingLater: { qty: string; note: string | null; at: string } | null
}

export type SupplierReturnOutcomeName = 'CREDIT' | 'REPLACEMENT'

/** A purchase order line goods can be returned from, and how much now. No cost or price. */
export type SupplierReturnSource = {
  poId: string
  poLineId: string
  reference: string
  supplier: string
  receivedAt: string | null
  returnable: string
}

/** The order behind an RMA. No name, address or price. */
export type ReturnOrder = {
  orderId: string
  orderNumber: string
  orderedAt: string
  status: string
  lines: ReturnOrderLine[]
  refunded: boolean
}
export type ReturnOrderLine = {
  productId: string
  sku: string
  name: string
  barcode: string | null
  imageUrl: string | null
  shipped: string
  returned: string
  restockedByRefund: string
}

/** The statuses a purchase order can be received in (receivePurchaseOrder). */
const RECEIVABLE_PO_STATUSES: PurchaseOrderStatus[] = ['PO_SENT', 'SHIPPED', 'PARTIALLY_RECEIVED']

export const CATALOGUE_SELECT = { id: true, sku: true, name: true, barcode: true, mpn: true, imageUrl: true, lifecycleStatus: true } as const

export function toCatalogueItem(p: { id: string; sku: string; name: string; barcode: string | null; mpn: string | null; imageUrl: string | null; lifecycleStatus: string }): CatalogueItem {
  return { id: p.id, sku: p.sku, name: p.name, barcode: p.barcode, mpn: p.mpn, imageUrl: p.imageUrl, active: p.lifecycleStatus !== 'ARCHIVED' }
}

type LineForOutstanding = {
  id: string
  qty: Prisma.Decimal
  qtyReceived: Prisma.Decimal
  qtyReopened: Prisma.Decimal
  qtyReplaced: Prisma.Decimal
  qtyClosedShort: Prisma.Decimal
  qtyClosedBilled: Prisma.Decimal
  po: { status: PurchaseOrderStatus }
}

/** Ordered minus landed, from the shared loader, so units a warehouse alignment already brought in are not offered again. */
async function outstandingFor<T extends LineForOutstanding>(lines: T[]) {
  const byLine = await loadPurchaseOrderLineOutstandingQty(
    db,
    lines.map((line) => ({ id: line.id, qty: line.qty, qtyReopened: line.qtyReopened, qtyReplaced: line.qtyReplaced, qtyClosedShort: line.qtyClosedShort, qtyClosedBilled: line.qtyClosedBilled, qtyReceived: line.qtyReceived, poStatus: line.po.status })),
  )
  const of = (lineId: string) => requirePoLineOutstandingQty(byLine, lineId)
  // `total` is what is still to arrive, replacements included; `awaiting` is the replacements in it.
  return Object.assign((lineId: string) => of(lineId).total, { awaiting: (lineId: string) => of(lineId).awaitingReplacement })
}

const LABEL_SELECT = { countryOfOrigin: true, countryOfOriginStandIn: true, manufacturer: true, manufacturerCity: true } as const

type LabelSource = { countryOfOrigin: string | null; countryOfOriginStandIn: boolean | null; manufacturer: string | null; manufacturerCity: string | null }

function toLabel(product: LabelSource, parent: LabelSource | null): ProductLabel {
  const own = (p: LabelSource) => ({
    countryOfOrigin: labelCountryName(p.countryOfOrigin, p.countryOfOriginStandIn),
    manufacturer: p.manufacturer?.trim() || null,
    manufacturerCity: p.manufacturerCity?.trim() || null,
  })
  const mine = own(product)
  const theirs = parent ? own(parent) : null
  return {
    countryOfOrigin: mine.countryOfOrigin ?? theirs?.countryOfOrigin ?? null,
    manufacturer: mine.manufacturer ?? theirs?.manufacturer ?? null,
    manufacturerCity: mine.manufacturerCity ?? theirs?.manufacturerCity ?? null,
  }
}

/** Product cards in the order of `ids`; ids that do not exist are left out. */
export async function loadProductCards(ids: string[]): Promise<ProductCard[]> {
  if (ids.length === 0) return []
  const [products, poLines] = await Promise.all([
    db.product.findMany({
      where: { id: { in: ids } },
      select: {
        ...CATALOGUE_SELECT,
        type: true,
        hsCode: true,
        ...LABEL_SELECT,
        parent: { select: LABEL_SELECT },
        stockLevels: {
          select: { quantity: true, reservedQty: true, warehouse: { select: { id: true, code: true, name: true, active: true } } },
          orderBy: { warehouse: { code: 'asc' } },
        },
      },
    }),
    db.purchaseOrderLine.findMany({
      where: { productId: { in: ids }, po: { type: 'GOODS', status: { in: RECEIVABLE_PO_STATUSES } } },
      select: {
        id: true,
        productId: true,
        qty: true,
        qtyReceived: true,
        qtyReopened: true,
        qtyReplaced: true,
        qtyClosedShort: true,
        qtyClosedBilled: true,
        expectedDelivery: true,
        po: { select: { id: true, reference: true, status: true, expectedDelivery: true, supplier: { select: { name: true } } } },
      },
    }),
  ])
  const outstanding = await outstandingFor(poLines)
  const byId = new Map(products.map((p) => [p.id, p]))
  const bundleStock = await loadBundleAvailability(db, products.filter((p) => p.type === 'KIT').map((p) => p.id))

  return ids.flatMap((id) => {
    const product = byId.get(id)
    if (!product) return []
    const openPos = new Map<string, { po: (typeof poLines)[number]['po']; qty: ReturnType<typeof outstanding>; eta: Date | null }>()
    for (const line of poLines) {
      if (line.productId !== id) continue
      const qty = outstanding(line.id)
      if (!qty.greaterThan(0)) continue
      const eta = effectiveLineEta(line.expectedDelivery, line.po.expectedDelivery)
      const entry = openPos.get(line.po.id)
      if (!entry) openPos.set(line.po.id, { po: line.po, qty, eta })
      else {
        entry.qty = entry.qty.plus(qty)
        if (eta && (!entry.eta || eta < entry.eta)) entry.eta = eta
      }
    }
    return [{
      ...toCatalogueItem(product),
      hsCode: product.hsCode,
      label: toLabel(product, product.parent),
      // A bundle (KIT) holds no stock: `qty` (on hand, which the scanner's stock change starts from) stays "0", and only
      // `available` carries the whole bundles that warehouse's parts allow.
      stock: product.type === 'KIT'
        ? (bundleStock.get(id)?.warehouses ?? [])
          .filter((row) => row.counted && row.calculatedQty > 0)
          .map((row) => ({ warehouseId: row.warehouseId, code: row.warehouseCode, name: row.warehouseName, qty: '0', available: String(row.calculatedQty) }))
        : product.stockLevels
          .filter((level) => level.warehouse.active && (!level.quantity.isZero() || !level.reservedQty.isZero()))
          .map((level) => ({
            warehouseId: level.warehouse.id,
            code: level.warehouse.code,
            name: level.warehouse.name,
            qty: level.quantity.toString(),
            available: level.quantity.minus(level.reservedQty).toString(),
          })),
      openPos: [...openPos.values()]
        .sort((a, b) => (a.po.reference < b.po.reference ? -1 : 1))
        .map(({ po, qty, eta }) => ({
          id: po.id,
          reference: po.reference,
          supplier: po.supplier.name,
          qtyOpen: qty.toString(),
          expectedDelivery: eta?.toISOString() ?? null,
        })),
    }]
  })
}

const PO_SELECT = {
  id: true,
  reference: true,
  status: true,
  expectedDelivery: true,
  trackingNumber: true,
  destinationWarehouseId: true,
  supplier: { select: { name: true } },
  lines: {
    select: {
      id: true,
      productId: true,
      qty: true,
      qtyReceived: true,
      qtyReopened: true,
      qtyReplaced: true,
      qtyClosedShort: true,
      qtyClosedBilled: true,
      description: true,
      product: { select: { sku: true, name: true, barcode: true } },
    },
    orderBy: [{ sortOrder: 'asc' as const }, { id: 'asc' as const }],
  },
}

async function loadPos(where: NonNullable<Parameters<typeof db.purchaseOrder.findMany>[0]>['where']) {
  const orders = await db.purchaseOrder.findMany({ where, select: PO_SELECT })
  const outstanding = await outstandingFor(orders.flatMap((po) => po.lines.map((line) => ({ ...line, po: { status: po.status } }))))
  return orders.map((po) => {
    const summary: ExpectedPo = {
      id: po.id,
      reference: po.reference,
      supplier: po.supplier.name,
      status: po.status,
      expectedDelivery: po.expectedDelivery?.toISOString() ?? null,
      trackingNumber: po.trackingNumber,
      linesOpen: po.lines.filter((line) => outstanding(line.id).greaterThan(0)).length,
    }
    return { po, summary, outstanding }
  })
}

/** Warehouses run by an external WMS (an active binding, its returns warehouse too). The scanner does not receive into them. */
export async function externalWmsWarehouseIds(client: Pick<typeof db, 'externalWmsBinding'> = db): Promise<string[]> {
  const bindings = await client.externalWmsBinding.findMany({ where: { active: true }, select: { warehouseId: true, returnsWarehouseId: true } })
  return bindings.flatMap((b) => [b.warehouseId, ...(b.returnsWarehouseId ? [b.returnsWarehouseId] : [])])
}

export const EXTERNAL_WMS_PO_REFUSAL =
  'This purchase order goes to a warehouse run by an external warehouse system, so it cannot be received with a scanner.'

/** Goods orders waiting to be received into a warehouse the IMS runs itself: earliest expected first, undated last. */
export async function loadExpectedPos(): Promise<ExpectedPo[]> {
  const bound = await externalWmsWarehouseIds()
  const rows = await loadPos({
    type: 'GOODS',
    status: { in: RECEIVABLE_PO_STATUSES },
    destinationWarehouseId: { not: null, notIn: bound },
  })
  const time = (value: string | null) => (value ? Date.parse(value) : Number.POSITIVE_INFINITY)
  return rows
    .map((row) => row.summary)
    .sort((a, b) => (time(a.expectedDelivery) - time(b.expectedDelivery)) || (a.reference < b.reference ? -1 : 1))
}

export async function loadPoForReceipt(id: string): Promise<{ destinationWarehouseId: string | null; po: PoForReceipt | null } | null> {
  const [row] = await loadPos({ id, type: 'GOODS' })
  if (!row) return null
  const { po, summary, outstanding } = row
  if (!po.destinationWarehouseId) return { destinationWarehouseId: null, po: null }
  return {
    destinationWarehouseId: po.destinationWarehouseId,
    po: {
      ...summary,
      destinationWarehouseId: po.destinationWarehouseId,
      lines: po.lines.map((line) => ({
        id: line.id,
        productId: line.productId,
        sku: line.product.sku,
        name: line.description?.trim() || line.product.name,
        barcode: line.product.barcode,
        qtyOrdered: line.qty.toString(),
        qtyOutstanding: outstanding(line.id).toString(),
        qtyAwaitingReplacement: outstanding.awaiting(line.id).toString(),
      })),
    },
  }
}
