/**
 * Qoblex API records -> the four NATIVE Qoblex export files (stock on hand, bundles, incoming stock, contacts), cell for cell in the layout
 * `first-load:prepare` already reads through the maps in tests/first-load/fixtures/qoblex-native/maps/.
 *
 * WHY NATIVE FILES AND NOT CANONICAL DATASETS. Every closed-list rule and refusal of the CSV path lives in those maps and in the transforms behind them
 * (Product Type and State closed lists, Deleted skipped, the open-order status list, the non-zero line discount refusal, MISSING_CURRENCY, the pinned
 * purchase tax class map, a Retail contact refused, the warehouse label to code map, zero and blank cost, the wide-block total reconciliation). Rendering the API
 * into the SAME files means the API path and the CSV path cannot apply different rules: the rule is applied once, by the one reader, to both. This module
 * only translates what the API calls a fact into what the export called it; it decides nothing the export did not already decide, and where the API
 * does not carry a closed-list value the export did (or carries a value outside it) the value is passed through so the map refuses it, never defaulted.
 *
 * WHAT THE API SPELLS DIFFERENTLY (each is covered by a test and written up in docs/first-load-input-spec.md):
 *   - Which variants: every variant but the BUNDLES (a kit holds no stock of its own and the stock report does not list one); a bill of materials is listed.
 *   - Weight: at most 2 decimal places, like the export.
 *   - Product Type: the variant's `product_type` (`simple`, `variable`); an absent type is `Unknown`, which the map rejects for an owner decision. Bundles and
 *     bills of materials are `simple` here, exactly as the stock report has them: the bundles file carries their type.
 *   - State: `Archived` when the product is archived (`is_archived`, or status `archived`), `Active` for status `active`; any other status (`draft`) is
 *     passed through as written, which the map rejects. A `Deleted` product is not listed by the API at all, so there is nothing to skip.
 *   - Moving Average Cost: the API's float, rounded to 4 decimal places like the export (the export has never shown more). The API has no blank cost: a product
 *     with no cost reads 0, where the export left the cell blank, so a positive quantity at no cost is the ZERO_COST_OPENING_STOCK warning, not MISSING_UNIT_COST.
 *   - Warehouses: the account's locations of type `Warehouse`, one block each, in name order, labelled with the location's name (the export's own labels). The
 *     all-warehouses total is the variant's `quantity`, so stock held in a location that has no block (a billing location, a seventh warehouse) breaks the
 *     reconciliation exactly as it does in the export.
 *   - Dates: Qoblex stores instants; the export shows the calendar date in the account's zone, Europe/London (checked against real exports: every created and due
 *     date agrees), rendered `ddd, MMM D YYYY`.
 *   - Incoming stock: the lines of open (`Open`) regular purchase orders with a quantity still to receive, which is what the Incoming report lists. Status:
 *     receiving `Pending` is `Approved`, receiving `PartiallyReceived` is `PartiallyReceived`; any other combination is passed through as `Open/<receiving status>`
 *     for the map to refuse. Draft and drop-ship orders, Closed orders and fully received lines are not part of the report and are counted, not loaded.
 *   - Contacts: `business_type` `Wholesale` is `Wholesale`, `Retailer` is `Retail`; the purchase tax class is the class NAME of `purchase_tax_class_id`.
 */
import { serializeCsv } from '../csv'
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
}
export interface ApiPurchaseOrder {
  id: number
  number?: string | null
  status?: string | null
  receiving_status?: string | null
  type?: string | null
  created_at?: string | null
  due_date?: string | null
  supplier?: { name?: string | null } | null
  supplier_reference?: string | null
  line_items?: ApiPurchaseOrderLine[] | null
}

export interface QoblexPull {
  locations: ApiLocation[]
  taxClasses: ApiTaxClass[]
  products: ApiProduct[]
  variants: ApiVariant[]
  suppliers: ApiSupplier[]
  purchaseOrders: ApiPurchaseOrder[]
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

/** Moving average cost the way the export prints it: at most 4 decimal places (round half away from zero), no trailing zeros. Absent stays blank. */
/** A stock quantity the way the report prints it: six decimal places (`15.000000`). Absent stays blank. */
export function quantityText(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return ''
  const text = Number(value.toPrecision(15)).toFixed(6)
  return text.startsWith('-0.000000') ? '0.000000' : text
}

/** A weight the way the export prints it: at most 2 decimal places (checked against real exports: never more), no trailing zeros. Absent stays blank. */
export function weightText(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return ''
  const text = (Math.round(Number(value.toPrecision(15)) * 100) / 100).toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
  return text === '-0' ? '0' : text
}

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
  return type === '' ? 'Unknown' : type
}

export function warehouseLocations(locations: ApiLocation[]): ApiLocation[] {
  return locations.filter((l) => l.type === 'Warehouse').sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id))
}

export function buildStockOnHand(pull: QoblexPull): NativeFile {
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
      text(variant.last_updated_time), costText(variant.moving_average_cost), decimalText(variant.purchase_price), decimalText(variant.wholesale_price), decimalText(variant.retail_price),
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
  for (const variant of pull.variants) {
    const lineType = BUNDLE_LINE_TYPE[text(variant.type)]
    if (lineType === undefined) continue
    rows.push([text(variant.name), text(variant.sku), '', quantityText(variant.quantity), '', '', costText(variant.moving_average_cost), weightText(variant.weight), lineType])
    for (const component of variant.components ?? []) {
      rows.push([text(component.variant?.name), text(component.variant?.sku), decimalText(component.quantity), '', '', '', '', '', 'Part'])
    }
  }
  return { text: BOM_BYTE_ORDER_MARK + serializeCsv(header, rows), rows: rows.length, excluded: {} }
}

// ---- incoming stock ----

export function incomingStatusText(order: ApiPurchaseOrder): string {
  const receiving = text(order.receiving_status)
  if (order.status === 'Open' && receiving === 'Pending') return 'Approved'
  if (order.status === 'Open' && receiving === 'PartiallyReceived') return 'PartiallyReceived'
  return `${text(order.status)}/${receiving}`
}

export function buildIncomingStock(pull: QoblexPull): NativeFile {
  const header = ['Product variant', 'SKU', 'Created on', 'Received on', 'Due On', 'Purchase Order', 'Status', 'Ordered Quantity', 'Received Quantity', 'Price', 'Discount (%)', 'Supplier', 'Supplier Reference']
  const skuByVariant = new Map(pull.variants.map((v) => [v.id, text(v.sku)]))
  const rows: string[][] = []
  const excluded: Record<string, number> = {}
  const count = (reason: string) => { excluded[reason] = (excluded[reason] ?? 0) + 1 }
  for (const order of pull.purchaseOrders) {
    const lines = order.line_items ?? []
    if (order.status === 'Draft') { if (lines.length > 0) count('draftOrder'); continue }
    if (order.status === 'Closed') { if (lines.length > 0) count('closedOrder'); continue }
    if (order.type === 'FreightPO') { if (lines.length > 0) count('freightOrder'); continue }
    if (order.type === 'DropShipPo') { if (lines.length > 0) count('dropShipOrder'); continue }
    for (const line of lines) {
      const ordered = line.quantity ?? 0
      const received = line.received_quantity ?? 0
      if (!(ordered > received)) { count('fullyReceivedLine'); continue }
      const variantId = line.product_variant?.id ?? null
      const sku = text(line.product_variant?.sku) || (variantId === null ? '' : skuByVariant.get(variantId) ?? '')
      rows.push([
        text(line.name), sku, exportDateText(order.created_at), '', exportDateText(order.due_date), text(order.number), incomingStatusText(order),
        decimalText(ordered), decimalText(received), decimalText(line.price), decimalText(line.discount ?? 0), text(order.supplier?.name), text(order.supplier_reference),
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

export function renderNative(pull: QoblexPull): { 'stock-on-hand': NativeFile; bundles: NativeFile; 'incoming-stock': NativeFile; contacts: NativeFile } {
  return { 'stock-on-hand': buildStockOnHand(pull), bundles: buildBundles(pull), 'incoming-stock': buildIncomingStock(pull), contacts: buildContacts(pull) }
}
