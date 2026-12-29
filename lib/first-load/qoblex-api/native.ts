/**
 * Qoblex API records -> the four NATIVE Qoblex export files (stock on hand, bundles, incoming stock, contacts), cell for cell in the layout
 * `first-load:prepare` already reads through the maps in tests/first-load/fixtures/qoblex-native/maps/.
 *
 * WHY NATIVE FILES AND NOT CANONICAL DATASETS. Every closed-list rule and refusal of the CSV path lives in those maps and in the transforms behind them
 * (Product Type and State closed lists, Deleted skipped, the open-order status list, MISSING_CURRENCY, the pinned
 * purchase tax class map, a Retail contact refused, the warehouse label to code map, zero and blank cost, the wide-block total reconciliation). Rendering the API
 * into the SAME files means the API path and the CSV path cannot apply different rules: the rule is applied once, by the one reader, to both. This module
 * only translates what the API calls a fact into what the export called it; it decides nothing the export did not already decide, and where the API
 * does not carry a closed-list value the export did (or carries a value outside it) the value is passed through so the map refuses it, never defaulted.
 *
 * WHAT THE API SPELLS DIFFERENTLY (each is covered by a test and written up in docs/first-load-input-spec.md):
 *   - Which variants: every variant but the BUNDLES (a kit holds no stock of its own and the stock report does not list one); a bill of materials is listed.
 *   - Weight: in kilograms (grams, pounds and ounces are converted; any other unit is passed through as text the map refuses), to 4 decimal places (the importer's limit; the export printed 2).
 *   - Cost: a variant with no cost (0 or absent) and stock on hand has a BLANK cost cell, so the reader refuses it (MISSING_UNIT_COST) exactly as it does a blank in the export; only a SKU the owner
 *     confirmed in the zero-cost list is written 0.
 *   - Untracked variants (`is_tracked` false) are written `non-inventory`: they hold no stock of their own.
 *   - Name: the variant's `name` (checked against a real export: it equals the Product column for simple and variant rows alike; `product_name` is only the parent's).
 *   - Product Type: the variant's `product_type` (`simple`, `variable`); an absent type is `Unknown`, which the map rejects for an owner decision. A bill
 *     of materials is `simple` here, exactly as the stock report has it (bundles are not in the stock report): the bundles file carries the type of both.
 *   - State: `Archived` when the product is archived (`is_archived`, or status `archived`), `Active` for status `active`; any other status (`draft`) is
 *     passed through as written, which the map rejects. A `Deleted` product or variant is not listed by the API at all, so there is nothing to skip.
 *   - Moving Average Cost: the API's float, rounded to 4 decimal places like the export (the export has never shown more). The API has no blank cost (a product with
 *     no cost reads 0, and the export's blank and its explicit 0 cannot be told apart), so see `Cost` above: stock with no cost is a blank cell.
 *   - Warehouses: the account's locations of type `Warehouse`, one block each, in name order, labelled with the location's name (the export's own labels). The
 *     all-warehouses total is the variant's `quantity`, so stock held in a location that has no block (a billing location, a seventh warehouse) breaks the
 *     reconciliation exactly as it does in the export.
 *   - Dates: Qoblex stores instants; the export shows the calendar date in the account's zone, Europe/London (checked against real exports: every created and due
 *     date agrees), rendered `ddd, MMM D YYYY`.
 *   - Incoming stock: every line of open (`Open`) regular purchase orders (the reader sets aside a fully received one). Status:
 *     receiving `Pending` is `Approved`, `PartiallyReceived` and `FullyReceived` are `PartiallyReceived`; any other combination is passed through as `Open/<receiving status>`
 *     for the map to refuse. Draft, Closed, Cancelled, Deleted, freight and drop-ship orders are not part of the report and are counted, not loaded. A quantity the API
 *     leaves null is written as a BLANK cell (the reader refuses it, BAD_QTY), never as 0.
 *   - Pack units: a line whose `quantity_unit` is a pack (`20pcs`) states its quantities and price per pack. They are written in PIECES (quantity x size, price / size to
 *     6 places), with the unit and its size in `Purchase Unit` and `Pieces per Unit`. A unit that cannot be turned into pieces exactly refuses the order (see units.ts).
 *   - Contacts: `business_type` `Wholesale` is `Wholesale`, `Retailer` is `Retail`; the purchase tax class is the class NAME of `purchase_tax_class_id`.
 */
import { serializeCsv } from '../csv'
import { orderCost, orderTotalCheck, type ApiCustomLine } from './custom-lines'
import { lineUnit, piecesOf, type QxUnit } from './units'
import { D } from '../money'
import { QOBLEX_STOCK_ON_HAND_MAP } from './native-maps'

export const ACCOUNT_TIME_ZONE = 'Europe/London'
export const BOM_BYTE_ORDER_MARK = '﻿'

// ---- the API shapes that are read (everything else is ignored: the API adds fields over time) ----

export interface ApiLocation { id: number; name: string; type: string }
export interface ApiTaxClass { id: number; name: string }
export interface ApiProduct { id: number; status?: string | null; is_archived?: boolean | null }
export interface ApiVariantLocation { location_id: number; quantity?: number | null }
export interface ApiVariantComponent { variant?: { sku?: string | null; name?: string | null } | null; quantity?: number | null }
export interface ApiVariant {
  id: number
  sku?: string | null
  name?: string | null
  product_name?: string | null
  barcode?: string | null
  product_id?: number | null
  product_type?: string | null
  type?: string | null
  brand?: string | null
  last_updated_time?: string | null
  moving_average_cost?: number | null
  purchase_price?: number | null
  wholesale_price?: number | null
  retail_price?: number | null
  retail_compare_at_price?: number | null
  wholesale_compare_at_price?: number | null
  quantity?: number | null
  allocated_quantity?: number | null
  incoming_quantity?: number | null
  buffer_quantity?: number | null
  weight?: number | null
  weight_unit?: string | null
  is_tracked?: boolean | null
  stock_changed_at?: string | null
  locations?: ApiVariantLocation[] | null
  components?: ApiVariantComponent[] | null
}
export interface ApiAddress { address_type?: string | null; line_one?: string | null; line_two?: string | null; city?: string | null; state?: string | null; zip_post_code?: string | null; country?: string | null; landline_phone?: string | null; mobile_phone?: string | null }
export interface ApiSupplier {
  id: number
  name?: string | null
  is_deleted?: boolean | null
  primary_contact?: string | null
  default_email?: string | null
  land_line_phone?: string | null
  currency?: string | null
  minimum_order_value?: number | null
  purchase_tax_class_id?: number | null
  payment_term?: { name?: string | null } | null
  business_type?: string | null
  tax_number?: string | null
  eori?: string | null
  notes?: string | null
  website?: string | null
  fax?: string | null
  discount?: number | null
  addresses?: ApiAddress[] | null
}
export interface ApiPurchaseOrderLine {
  name?: string | null
  product_variant?: { id?: number | null; sku?: string | null } | null
  quantity?: number | null
  received_quantity?: number | null
  price?: number | null
  discount?: number | null
  /** The unit `quantity`, `received_quantity` and `price` are per: "Each" (or blank) for pieces, else a pack such as "20pcs". */
  quantity_unit?: string | null
}
export interface ApiPurchaseOrder {
  id: number
  last_updated_at?: string | null
  is_tax_inclusive?: boolean | null
  currency?: string | null
  total_discount?: number | null
  shipping_location_id?: number | null
  number?: string | null
  status?: string | null
  receiving_status?: string | null
  type?: string | null
  created_at?: string | null
  due_date?: string | null
  supplier?: { id?: number | null; name?: string | null } | null
  supplier_reference?: string | null
  line_items?: ApiPurchaseOrderLine[] | null
  /** Shipping, discount and the like: part of the order total, not product lines. */
  custom_lines?: ApiCustomLine[] | null
  tax_total?: number | null
  /** In the base currency: see custom-lines.ts. */
  total?: number | null
  currency_exchange_rate?: number | null
}

export interface QoblexPull {
  locations: ApiLocation[]
  taxClasses: ApiTaxClass[]
  products: ApiProduct[]
  variants: ApiVariant[]
  suppliers: ApiSupplier[]
  purchaseOrders: ApiPurchaseOrder[]
  /** GET /v1/account/units_of_measure: the size of each pack unit. */
  units?: QxUnit[]
}

export interface NativeFile {
  /** The file's bytes as text, with the byte-order mark the exports carry. */
  text: string
  /** Data rows (not counting the label or header rows). */
  rows: number
  /** What was left out of the file on purpose, by reason. Reported in the run manifest. */
  excluded: Record<string, number>
}

// ---- cell formatting ----

/** A float as plain decimal text without binary noise: 54.89999999999999 is `54.9`. No exponent, no trailing zeros. */
export function decimalText(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return ''
  const rounded = Number(value.toPrecision(12))
  let text = String(rounded)
  if (/e/i.test(text)) text = rounded.toFixed(10).replace(/0+$/, '').replace(/\.$/, '')
  return text === '-0' ? '0' : text
}

/** A stock quantity the way the report prints it: six decimal places (`15.000000`). Absent stays blank. */
export function quantityText(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return ''
  const text = Number(value.toPrecision(15)).toFixed(6)
  return text.startsWith('-0.000000') ? '0.000000' : text
}

const KG_PER_UNIT: Record<string, number> = { kg: 1, g: 0.001, lb: 0.45359237, oz: 0.028349523125 }

/** A weight in kilograms to at most 4 decimal places (the importer's limit), no trailing zeros. A unit that is not known is passed through as text for the map to refuse; never guessed. */
export function weightText(value: number | null | undefined, unit: string | null | undefined = 'kg'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return ''
  if (value === 0) return '0'
  const factor = KG_PER_UNIT[text(unit).trim().toLowerCase()]
  if (factor === undefined) return `${decimalText(value)} ${text(unit) === '' ? '(no unit)' : text(unit)}`
  const kg = Math.round(Number((value * factor).toPrecision(15)) * 10000) / 10000
  const out = kg.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')
  return out === '-0' ? '0' : out
}

/** Moving average cost the way the export prints it: at most 4 decimal places (round half away from zero), no trailing zeros. Absent stays blank. */
export function costText(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return ''
  const scaled = Math.round(Math.abs(Number(value.toPrecision(15))) * 10000) / 10000
  const text = (value < 0 ? -scaled : scaled).toFixed(4).replace(/0+$/, '').replace(/\.$/, '')
  return text === '-0' ? '0' : text
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** `Thu, Sep 24 2026`: the calendar date of an ISO instant in the account's zone. A value that is not a date is passed through for the map to refuse. */
export function exportDateText(iso: string | null | undefined): string {
  if (iso === null || iso === undefined || iso.trim() === '') return ''
  const instant = new Date(iso)
  if (Number.isNaN(instant.getTime())) return iso
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: ACCOUNT_TIME_ZONE, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(instant)
  const pick = (type: string) => Number(parts.find((part) => part.type === type)?.value)
  const year = pick('year')
  const month = pick('month')
  const day = pick('day')
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  return `${WEEKDAYS[weekday]}, ${MONTHS[month - 1]} ${day} ${year}`
}

const text = (value: string | null | undefined): string => (value === null || value === undefined ? '' : value)

// ---- stock on hand ----

/** The report's header, taken from the pinned map so a layout change in one place cannot drift from the other. */
function stockHeaderBase(): string[] {
  const map = JSON.parse(QOBLEX_STOCK_ON_HAND_MAP) as { datasets: { products: { expectedHeaders: string[] } } }
  return map.datasets.products.expectedHeaders.slice(0, 21)
}
const BLOCK_HEADER = ['Location Is Deleted', 'Quantity', 'Allocated Quantity', 'Available Quantity', 'Incoming Quantity', 'Buffer Quantity', 'Alert Level']

export function productStateText(product: ApiProduct | undefined): string {
  if (!product) return 'Unknown'
  if (product.is_archived === true || product.status === 'archived') return 'Archived'
  if (product.status === 'active') return 'Active'
  return text(product.status) === '' ? 'Unknown' : text(product.status).charAt(0).toUpperCase() + text(product.status).slice(1)
}

export function productTypeText(variant: ApiVariant): string {
  const type = text(variant.product_type).trim()
  if (type === '') return 'Unknown'
  return variant.is_tracked === false ? 'non-inventory' : type
}

/** The cost cell: the API's number to 4 dp; no cost (0 or absent) with stock on hand is BLANK unless the owner listed the SKU. */
export function costCell(variant: ApiVariant, zeroCostSkus: ReadonlySet<string>): string {
  const cost = variant.moving_average_cost
  const noCost = cost === null || cost === undefined || cost === 0
  if (!noCost) return costText(cost)
  const onHand = variant.quantity !== null && variant.quantity !== undefined && variant.quantity !== 0
  if (!onHand) return cost === 0 ? '0' : ''
  return zeroCostSkus.has(text(variant.sku)) ? '0' : ''
}

export interface RenderOptions {
  /** SKUs the owner confirmed may load at a cost of zero. Only these get a 0 where the API has no cost and stock is on hand. */
  zeroCostSkus?: ReadonlySet<string>
}

export function warehouseLocations(locations: ApiLocation[]): ApiLocation[] {
  return locations.filter((l) => l.type === 'Warehouse').sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id))
}

export function buildStockOnHand(pull: QoblexPull, options: RenderOptions = {}): NativeFile {
  const zeroCostSkus = options.zeroCostSkus ?? new Set<string>()
  const warehouses = warehouseLocations(pull.locations)
  const productsById = new Map(pull.products.map((p) => [p.id, p]))
  const base = stockHeaderBase()
  const header = [...base, ...warehouses.flatMap(() => BLOCK_HEADER)]
  const labelRow = header.map(() => '')
  warehouses.forEach((warehouse, index) => { labelRow[base.length + index * BLOCK_HEADER.length] = warehouse.name })
  const excluded: Record<string, number> = {}
  const rows = pull.variants.filter((variant) => {
    // A bundle (kit) holds no stock of its own and is not in the stock report (checked against a real export: none of its bundles is). Its stock figure in the API is computed from its components.
    if (variant.type === 'bundle') { excluded.bundleVariant = (excluded.bundleVariant ?? 0) + 1; return false }
    return true
  }).map((variant) => {
    const total = [variant.quantity, variant.allocated_quantity, undefined, variant.incoming_quantity, variant.buffer_quantity]
    const available = variant.quantity === null || variant.quantity === undefined ? undefined : variant.quantity - (variant.allocated_quantity ?? 0) - (variant.buffer_quantity ?? 0)
    const cells = [
      text(variant.name), text(variant.sku), text(variant.barcode), productStateText(productsById.get(variant.product_id ?? -1)), text(variant.brand), productTypeText(variant), '',
      text(variant.last_updated_time), costCell(variant, zeroCostSkus), decimalText(variant.purchase_price), decimalText(variant.wholesale_price), decimalText(variant.retail_price),
      decimalText(variant.retail_compare_at_price), decimalText(variant.wholesale_compare_at_price), '',
      quantityText(total[0]), quantityText(total[1] ?? 0), quantityText(available), quantityText(total[3] ?? 0), quantityText(total[4] ?? 0), '0',
    ]
    for (const warehouse of warehouses) {
      const held = (variant.locations ?? []).find((l) => l.location_id === warehouse.id)
      // A warehouse the variant has no record in is a BLANK cell, not a zero: the reader's blank-stock rule then decides, as it does for the export.
      cells.push('False', held ? quantityText(held.quantity) : '', '', '', '', '', '')
    }
    return cells
  })
  return { text: BOM_BYTE_ORDER_MARK + serializeCsv(labelRow, [header, ...rows]), rows: rows.length, excluded }
}

// ---- bundles ----

export const BUNDLE_LINE_TYPE: Record<string, string> = { bundle: 'Bundle', bill_of_material: 'BillOfMaterial' }

export function buildBundles(pull: QoblexPull): NativeFile {
  const header = ['Product Name', 'SKU', 'Bundled Quantity', 'Total in Stock', 'Allocated', 'Available', 'Cost', 'Weight', 'Line Type']
  const rows: string[][] = []
  const productsById = new Map(pull.products.map((p) => [p.id, p]))
  const excluded: Record<string, number> = {}
  for (const variant of pull.variants) {
    const lineType = BUNDLE_LINE_TYPE[text(variant.type)]
    if (lineType === undefined) continue
    // A bundle (kit) whose product is archived or not listed is not loaded as a KIT. A bill of materials is kept whatever its product's state (the stock report lists it, and the
    // reader keeps its Archived state when the bundles file supersedes its row), unless its product is not listed at all: counted, for the owner to see.
    const product = productsById.get(variant.product_id ?? -1)
    if (!product) { excluded.bundleWithoutProduct = (excluded.bundleWithoutProduct ?? 0) + 1; continue }
    if (lineType === 'Bundle' && productStateText(product) !== 'Active') { excluded.bundleNotActive = (excluded.bundleNotActive ?? 0) + 1; continue }
    rows.push([text(variant.name), text(variant.sku), '', quantityText(variant.quantity), '', '', costText(variant.moving_average_cost), weightText(variant.weight, variant.weight_unit), lineType])
    for (const component of variant.components ?? []) {
      rows.push([text(component.variant?.name), text(component.variant?.sku), decimalText(component.quantity), '', '', '', '', '', 'Part'])
    }
  }
  return { text: BOM_BYTE_ORDER_MARK + serializeCsv(header, rows), rows: rows.length, excluded }
}

// ---- incoming stock ----

export function incomingStatusText(order: ApiPurchaseOrder): string {
  const receiving = text(order.receiving_status)
  if (order.status === 'Open' && receiving === 'Pending') return 'Approved'
  // Whether a LINE is still open is its quantities' business (the reader sets aside a fully or over received line), so a fully received order reads like a part received one.
  if (order.status === 'Open' && (receiving === 'PartiallyReceived' || receiving === 'FullyReceived')) return 'PartiallyReceived'
  return `${text(order.status)}/${receiving}`
}

/** Facts of an order the Incoming report (and so the reader) cannot see and that would load it wrongly. Each becomes a status the status list refuses. */
/** The warehouses an open order may be received into, by Qoblex location name (the destination is set when the order is entered): the label is what the map turns into the IMS code. */
export const INCOMING_SHIP_TO_LABELS = ['1 MIL1', '3 Restock'] as const

export function incomingRefusals(order: ApiPurchaseOrder, pull: QoblexPull, milLocationId: number | null, restockLocationId: number | null = null): string[] {
  const reasons: string[] = []
  if (order.is_tax_inclusive === true) reasons.push('TaxInclusive')
  const supplier = pull.suppliers.find((s) => s.id === order.supplier?.id)
  if (!supplier || text(order.currency) === '' || text(order.currency) !== text(supplier.currency)) reasons.push('CurrencyNotSupplierCurrency')
  const lineDiscount = (order.line_items ?? []).reduce((sum, l) => sum + (l.quantity ?? 0) * (l.price ?? 0) * ((l.discount ?? 0) / 100), 0)
  // each line's discount may be rounded by Qoblex to the cent: the tolerance is a cent plus half a cent per line
  if (order.total_discount !== null && order.total_discount !== undefined && Math.abs(order.total_discount - lineDiscount) > 0.01 + 0.005 * (order.line_items ?? []).length) reasons.push('OrderDiscount')
  // an order is received into MIL1 or RES (Restock), whichever was set when it was entered; any other (or no) destination is a refusal
  const shipTo = order.shipping_location_id
  if (shipTo === null || shipTo === undefined || (shipTo !== milLocationId && shipTo !== restockLocationId)) reasons.push('ShipToNotMilOrRestock')
  const cost = orderCost(order)
  if (cost.kind === 'refused') reasons.push(cost.code)
  if (orderTotalCheck(order).kind === 'differs') reasons.push('OrderTotalDiffers')
  return reasons
}

/** Order statuses that are not an open order, and the counter each is booked under. Anything else is passed through for the status list to refuse. */
export const NON_OPEN_ORDER_STATUSES: Record<string, string> = { Draft: 'draftOrder', Closed: 'closedOrder', Cancelled: 'cancelledOrder', Canceled: 'cancelledOrder', Deleted: 'deletedOrder' }

/** A line has a quantity still to receive, or its quantities are not both numbers (then it is not set aside: the reader refuses it). */
export function lineStillOpen(line: ApiPurchaseOrderLine): boolean {
  if (typeof line.quantity !== 'number' || typeof line.received_quantity !== 'number') return true
  return line.quantity > line.received_quantity
}

/** A line's cells in pieces, and the pack it was stated in. */
export function incomingLineCells(line: ApiPurchaseOrderLine, units: readonly QxUnit[] | undefined): { quantity: string; received: string; price: string; unit: string; factor: string; refusal: string | null } {
  const unit = lineUnit(line.quantity_unit, units)
  const asStated = { quantity: decimalText(line.quantity), received: decimalText(line.received_quantity), price: decimalText(line.price), unit: '', factor: '' }
  if (unit.kind === 'pieces') return { ...asStated, refusal: null }
  if (unit.kind === 'refused') return { ...asStated, refusal: unit.code }
  const pieces = (value: number | null | undefined) => (typeof value === 'number' && Number.isFinite(value) ? decimalText(piecesOf(value, unit.factor)) : '')
  const priced = typeof line.price === 'number' && Number.isFinite(line.price)
  // The file states the price of one piece at the 6 places IMS stores. Where price / size does not end there, the rounded figure must still give the line's amount.
  const perPiece = priced ? new D(line.price as number).div(new D(unit.factor)).toDecimalPlaces(6, D.ROUND_HALF_UP) : null
  let refusal: string | null = null
  if (perPiece && typeof line.quantity === 'number' && typeof line.received_quantity === 'number') {
    for (const packs of [new D(line.quantity), new D(line.quantity).sub(new D(line.received_quantity))]) {
      const exact = packs.mul(new D(line.price as number)).toDecimalPlaces(4, D.ROUND_HALF_UP)
      if (!packs.mul(new D(unit.factor)).mul(perPiece).toDecimalPlaces(4, D.ROUND_HALF_UP).equals(exact)) refusal = 'PackPriceNotExact'
    }
  }
  return { quantity: pieces(line.quantity), received: pieces(line.received_quantity), price: perPiece ? decimalText(perPiece.toNumber()) : '', unit: unit.name, factor: decimalText(unit.factor), refusal }
}

export function buildIncomingStock(pull: QoblexPull): NativeFile {
  const header = ['Product variant', 'SKU', 'Created on', 'Received on', 'Due On', 'Purchase Order', 'Status', 'Ordered Quantity', 'Received Quantity', 'Price', 'Discount (%)', 'Supplier', 'Supplier Reference', 'Ship To', 'Order Cost', 'Order Cost Description', 'Order Cost Kind', 'Purchase Unit', 'Pieces per Unit']
  const skuByVariant = new Map(pull.variants.map((v) => [v.id, text(v.sku)]))
  const mil = pull.locations.find((l) => l.type === 'Warehouse' && l.name.trim() === '1 MIL1')
  const restock = pull.locations.find((l) => l.type === 'Warehouse' && l.name.trim() === '3 Restock')
  const locationName = new Map(pull.locations.map((l) => [l.id, l.name.trim()]))
  const rows: string[][] = []
  const excluded: Record<string, number> = {}
  const count = (reason: string) => { excluded[reason] = (excluded[reason] ?? 0) + 1 }
  for (const order of pull.purchaseOrders) {
    const lines = order.line_items ?? []
    const nonOpen = NON_OPEN_ORDER_STATUSES[text(order.status)]
    if (nonOpen !== undefined) { if (lines.length > 0) count(nonOpen); continue }
    if (order.type === 'FreightPO') { if (lines.length > 0) count('freightOrder'); continue }
    if (order.type === 'DropShipPo') { if (lines.length > 0) count('dropShipOrder'); continue }
    if (order.status === 'Open' && lines.length === 0) count('openOrderWithoutLines')
    // A line whose quantity is unknown (null) is judged as still open, so the order is checked and the reader refuses the line (BAD_QTY).
    const outstanding = lines.some((l) => lineStillOpen(l))
    const refusals = outstanding ? incomingRefusals(order, pull, mil?.id ?? null, restock?.id ?? null) : []
    const cells = lines.map((line) => incomingLineCells(line, pull.units))
    // A unit that cannot be turned into pieces refuses the order: its packs are never loaded as pieces.
    if (outstanding) refusals.push(...new Set(cells.flatMap((c, i) => (c.refusal && lineStillOpen(lines[i]) ? [c.refusal] : []))))
    const status = refusals.length > 0 ? `Open/Refused:${refusals.join('+')}` : incomingStatusText(order)
    // the Ship To cell is the location's name when it is one the map knows; an order that is refused for its destination keeps the real name (so the map refuses it too), one with nothing outstanding is set aside by the reader and needs none
    const shipToName = order.shipping_location_id === null || order.shipping_location_id === undefined ? '' : locationName.get(order.shipping_location_id) ?? ''
    const shipTo = (INCOMING_SHIP_TO_LABELS as readonly string[]).includes(shipToName) || outstanding ? shipToName : ''
    // The order's own shipping and discount, net: repeated on every line, like the supplier. A refused order carries none (its status refuses it).
    const cost = orderCost(order)
    const costCells = cost.kind === 'cost' && refusals.length === 0 ? [cost.amount, cost.description, cost.shipping ? 'SHIPPING' : ''] : ['', '', '']
    for (const [index, line] of lines.entries()) {
      const variantId = line.product_variant?.id ?? null
      const sku = text(line.product_variant?.sku) || (variantId === null ? '' : skuByVariant.get(variantId) ?? '')
      // Every line of an open order is written, fully received ones too: the reader sets those aside and reports them.
      rows.push([
        text(line.name), sku, exportDateText(order.created_at), '', exportDateText(order.due_date), text(order.number), status,
        cells[index].quantity, cells[index].received, cells[index].price, decimalText(line.discount ?? 0), text(order.supplier?.name), text(order.supplier_reference), shipTo, ...costCells, cells[index].unit, cells[index].factor,
      ])
    }
  }
  return { text: BOM_BYTE_ORDER_MARK + serializeCsv(header, rows), rows: rows.length, excluded }
}

// ---- contacts ----

export function businessTypeText(value: string | null | undefined): string {
  if (value === 'Wholesale') return 'Wholesale'
  if (value === 'Retailer') return 'Retail'
  return text(value)
}

export function buildContacts(pull: QoblexPull): NativeFile {
  const header = [
    'Purchase Tax Class Name', 'Currency', 'Minimum Order Value', 'Company name', 'Contact person', 'Phone number', 'Email', 'Wholesale or Retail', 'Tax Number', 'EOIR', 'Price List Name',
    'Account Manager Name', 'Payment Term Name', 'Discount', 'Notes', 'Website', 'Fax Number', 'Shipping Address Line1', 'Shipping Address Line2', 'Shipping Address City', 'Shipping Address State',
    'Shipping Address ZipCode', 'Shipping Address Phone Number', 'Shipping Address Mobile Number', 'Shipping Address Country', 'Billing Address Line1', 'Billing Address Line2', 'Billing Address City',
    'Billing Address State', 'Billing Address ZipCode', 'Billing Address Phone Number', 'Billing Address Mobile Number', 'Billing Address Country',
  ]
  const classNames = new Map(pull.taxClasses.map((c) => [c.id, c.name]))
  const excluded: Record<string, number> = {}
  const rows: string[][] = []
  for (const supplier of pull.suppliers) {
    if (supplier.is_deleted === true) { excluded.deletedSupplier = (excluded.deletedSupplier ?? 0) + 1; continue }
    const classId = supplier.purchase_tax_class_id ?? null
    const className = classId === null ? '' : classNames.get(classId) ?? `Unknown tax class ${classId}`
    const ship = (supplier.addresses ?? []).find((a) => a.address_type === 'ShippingAddress')
    const bill = (supplier.addresses ?? []).find((a) => a.address_type === 'BillingAddress')
    rows.push([
      className, text(supplier.currency), decimalText(supplier.minimum_order_value), text(supplier.name), text(supplier.primary_contact), text(supplier.land_line_phone), text(supplier.default_email),
      businessTypeText(supplier.business_type), text(supplier.tax_number), text(supplier.eori), '', '', text(supplier.payment_term?.name), decimalText(supplier.discount), text(supplier.notes), text(supplier.website), text(supplier.fax),
      text(ship?.line_one), text(ship?.line_two), text(ship?.city), text(ship?.state), text(ship?.zip_post_code), text(ship?.landline_phone), text(ship?.mobile_phone), text(ship?.country),
      text(bill?.line_one), text(bill?.line_two), text(bill?.city), text(bill?.state), text(bill?.zip_post_code), text(bill?.landline_phone), text(bill?.mobile_phone), text(bill?.country),
    ])
  }
  return { text: BOM_BYTE_ORDER_MARK + serializeCsv(header, rows), rows: rows.length, excluded }
}

export function renderNative(pull: QoblexPull, options: RenderOptions = {}): { 'stock-on-hand': NativeFile; bundles: NativeFile; 'incoming-stock': NativeFile; contacts: NativeFile } {
  return { 'stock-on-hand': buildStockOnHand(pull, options), bundles: buildBundles(pull), 'incoming-stock': buildIncomingStock(pull), contacts: buildContacts(pull) }
}
