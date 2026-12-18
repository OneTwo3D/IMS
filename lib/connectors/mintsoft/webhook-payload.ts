/**
 * Allowlisted projection of an inbound ASN booked-in callback body, for storage in
 * `wms_inbound_receipt_events.payload`.
 *
 * WHY: the callback is runtime input. An ASN / stock-transfer receipt carries no customer data by
 * design, but nothing stops a sender (or a misconfigured warehouse template) putting a name, email or
 * address in it — and a row holding that has no subject key, so no erasure path could find it.
 * Persisting the raw body made every such field permanent. Only identifiers, references, SKUs,
 * quantities, dates, statuses and warehouse ids are kept; everything else is dropped.
 *
 * NOTHING downstream reads the stored payload to process the receipt: the booked-in processor works
 * from `externalAsnId` and re-reads the ASN and its quantities from the warehouse. The projection is
 * therefore an audit / debug record, and the event identity (`externalEventId`, `externalAsnId`) is
 * derived from the RAW body by the route before projecting.
 */

const MAX_STRING_LENGTH = 200
const MAX_ITEMS = 500

/** Lower-cased names of the scalar fields kept at the top level of the callback. */
const TOP_LEVEL_KEYS = new Set([
  'eventid', 'id', 'asnid', 'externalasnid', 'externalid',
  'timestamp', 'eventtime', 'occurredat', 'createdat', 'updatedat', 'bookedinat', 'eta', 'expecteddate',
  'event', 'eventtype', 'type',
  'lastupdated', 'estimateddelivery', 'goodsintype', 'bookedindate',
  'reference', 'asnreference', 'externalreference', 'poreference', 'purchaseorderreference',
  'status', 'asnstatus', 'statusid', 'asnstatusid',
  'warehouseid', 'clientid',
  'quantitybooked', 'quantity', 'totalquantity', 'bookedinqty',
])

/** Lower-cased names of the arrays whose elements are projected per item. */
const ITEM_ARRAY_KEYS = new Set(['items', 'lines', 'asnitems', 'products', 'asnlines', 'orderitems'])

/** Lower-cased names of the scalar fields kept on each item. */
const ITEM_KEYS = new Set([
  'id', 'itemid', 'lineid', 'asnitemid', 'productid', 'sku', 'productsku', 'externalsku', 'barcode',
  'quantity', 'quantitybooked', 'quantityreceived', 'receivedquantity', 'expectedquantity', 'quantityexpected',
  'bookedinqty', 'quantityrejected', 'quantityreceieved',
  'sourcelineid', 'referencelineid', 'externalreference', 'asnlineid', 'externalasnlineid',
  'warehouseid', 'status', 'statusid',
  'bookedinat', 'updatedat', 'createdat',
])

type JsonScalar = string | number | boolean | null
type ProjectedItem = Record<string, JsonScalar>
export type ProjectedMintsoftBookedInPayload = Record<string, JsonScalar | ProjectedItem[]>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function scalarOf(value: unknown): JsonScalar | undefined {
  if (value === null) return null
  if (typeof value === 'string') return value.length > MAX_STRING_LENGTH ? value.slice(0, MAX_STRING_LENGTH) : value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'boolean') return value
  return undefined
}

function projectRecord(source: Record<string, unknown>, allowed: ReadonlySet<string>): ProjectedItem {
  const out: ProjectedItem = {}
  for (const [key, value] of Object.entries(source)) {
    if (!allowed.has(key.toLowerCase())) continue
    const scalar = scalarOf(value)
    if (scalar !== undefined) out[key] = scalar
  }
  return out
}

/** Returns the allowlisted projection; a non-object body projects to an empty object. */
export function projectMintsoftBookedInPayload(raw: unknown): ProjectedMintsoftBookedInPayload {
  if (!isRecord(raw)) return {}
  const out: ProjectedMintsoftBookedInPayload = projectRecord(raw, TOP_LEVEL_KEYS)
  for (const [key, value] of Object.entries(raw)) {
    if (!ITEM_ARRAY_KEYS.has(key.toLowerCase()) || !Array.isArray(value)) continue
    out[key] = value.slice(0, MAX_ITEMS).filter(isRecord).map((item) => projectRecord(item, ITEM_KEYS))
  }
  return out
}
