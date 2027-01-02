/**
 * Turns the (type, id) pairs an exception row stores into the number a person knows the record by, and a link to it. Read-only. A lookup that finds
 * nothing (a deleted record, or a type with no page) simply has no entry, and the screen shows the stored reference instead.
 */
export type RecordRef = { type: string; id: string }
export type RecordLink = { label: string; href: string | null }
export type RecordLinks = Record<string, RecordLink>

export const recordKey = (type: string, id: string): string => `${type}/${id}`

type Rows = Array<Record<string, unknown>>
type Finder = { findMany: (args: unknown) => Promise<Rows> }
export type RecordLinkClient = object

const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const child = (row: Record<string, unknown>, key: string): Record<string, unknown> => (row[key] ?? {}) as Record<string, unknown>

const orderLabel = (order: Record<string, unknown>) => {
  const number = str(order.orderNumber) || str(order.externalOrderNumber)
  return number ? `Order ${number}` : 'Order with no number'
}
const salesHref = (id: unknown) => `/sales/${str(id)}`
const poHref = (id: unknown) => `/purchase-orders/${str(id)}`
const ORDER_NUMBERS = { id: true, orderNumber: true, externalOrderNumber: true }
const PO = { select: { id: true, reference: true } }

type Lookup = { model: string; select: Record<string, unknown>; link: (row: Record<string, unknown>) => RecordLink }

const LOOKUPS: Record<string, Lookup> = {
  SalesOrder: { model: 'salesOrder', select: ORDER_NUMBERS, link: (row) => ({ label: orderLabel(row), href: salesHref(row.id) }) },
  SalesOrderRefund: {
    model: 'salesOrderRefund',
    select: { id: true, creditNoteNumber: true, order: { select: ORDER_NUMBERS } },
    link: (row) => ({
      label: `Refund${str(row.creditNoteNumber) ? ` ${str(row.creditNoteNumber)}` : ''} on ${orderLabel(child(row, 'order')).toLowerCase()}`,
      href: salesHref(child(row, 'order').id),
    }),
  },
  Shipment: {
    model: 'shipment',
    select: { id: true, reference: true, order: { select: ORDER_NUMBERS } },
    link: (row) => ({ label: `Shipment ${str(row.reference)} on ${orderLabel(child(row, 'order')).toLowerCase()}`.replace('  ', ' '), href: salesHref(child(row, 'order').id) }),
  },
  PurchaseOrder: { model: 'purchaseOrder', select: { id: true, reference: true }, link: (row) => ({ label: str(row.reference), href: poHref(row.id) }) },
  PurchaseInvoice: {
    model: 'purchaseInvoice',
    select: { id: true, invoiceNumber: true, po: PO },
    link: (row) => ({ label: `Bill ${str(row.invoiceNumber) || 'with no number'} on ${str(child(row, 'po').reference)}`, href: poHref(child(row, 'po').id) }),
  },
  SupplierCreditNote: {
    model: 'supplierCreditNote',
    select: { id: true, creditNoteNumber: true, reference: true, po: PO },
    link: (row) => ({ label: `Supplier credit ${str(row.creditNoteNumber) || str(row.reference)} on ${str(child(row, 'po').reference)}`.replace('  ', ' '), href: poHref(child(row, 'po').id) }),
  },
  PurchaseReturn: {
    model: 'purchaseReturn',
    select: { id: true, reference: true, po: PO },
    link: (row) => ({ label: `Supplier return ${str(row.reference)} on ${str(child(row, 'po').reference)}`.replace('  ', ' '), href: poHref(child(row, 'po').id) }),
  },
  ProductionOrder: { model: 'productionOrder', select: { id: true, reference: true }, link: (row) => ({ label: `Manufacturing ${str(row.reference)}`, href: `/manufacturing/${str(row.id)}` }) },
  StockTransfer: {
    model: 'stockTransfer',
    select: { id: true, reference: true },
    // The same address as lib/inventory/transfer-url.ts.
    link: (row) => ({ label: `Transfer ${str(row.reference)}`, href: `/stock-control/transfers?transfer=${encodeURIComponent(str(row.id))}#transfer-${str(row.id)}` }),
  },
  StockCount: { model: 'stockCount', select: { id: true, reference: true }, link: (row) => ({ label: `Stock count ${str(row.reference)}`, href: '/stock-control/stock-counts' }) },
  Product: { model: 'product', select: { id: true, sku: true }, link: (row) => ({ label: `Product ${str(row.sku)}`, href: `/inventory/${str(row.id)}` }) },
}

async function findByIds(client: RecordLinkClient, model: string, ids: string[], select: Record<string, unknown>): Promise<Rows> {
  try {
    return await (client as Record<string, Finder>)[model]!.findMany({ where: { id: { in: ids } }, select })
  } catch (error) {
    // A name that cannot be looked up must not take the exception inbox down with it: the row shows its stored reference.
    console.error(`[exception-inbox] record names could not be read (${model})`, error instanceof Error ? error.message : String(error))
    return []
  }
}

/** One query per record type present. `AccountingSyncLog` is followed to the record it posts. */
export async function loadRecordLinks(client: RecordLinkClient, refs: ReadonlyArray<RecordRef | null | undefined>): Promise<RecordLinks> {
  const byType = new Map<string, Set<string>>()
  for (const ref of refs) {
    if (!ref?.type || !ref.id) continue
    byType.set(ref.type, (byType.get(ref.type) ?? new Set()).add(ref.id))
  }
  const links: RecordLinks = {}
  const syncLogIds = [...(byType.get('AccountingSyncLog') ?? [])]
  const logs = syncLogIds.length > 0
    ? await findByIds(client, 'accountingSyncLog', syncLogIds, { id: true, type: true, referenceType: true, referenceId: true })
    : []
  for (const log of logs) {
    const type = str(log.referenceType)
    byType.set(type, (byType.get(type) ?? new Set()).add(str(log.referenceId)))
  }
  await Promise.all([...byType].map(async ([type, ids]) => {
    const lookup = LOOKUPS[type]
    if (!lookup) return
    for (const row of await findByIds(client, lookup.model, [...ids], lookup.select)) links[recordKey(type, str(row.id))] = lookup.link(row)
  }))
  for (const log of logs) {
    const target = links[recordKey(str(log.referenceType), str(log.referenceId))]
    if (target) links[recordKey('AccountingSyncLog', str(log.id))] = target
  }
  return links
}

/** The record a queued message is about, read from its payload. Null when the payload names none. */
export function outboxPayloadRef(payload: unknown): RecordRef | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const data = payload as Record<string, unknown>
  const key = child(data, 'key')
  if (str(key.referenceType) && str(key.referenceId)) return { type: str(key.referenceType), id: str(key.referenceId) }
  if (str(data.referenceType) && str(data.referenceId)) return { type: str(data.referenceType), id: str(data.referenceId) }
  if (str(data.accountingSyncLogId)) return { type: 'AccountingSyncLog', id: str(data.accountingSyncLogId) }
  if (str(data.orderId)) return { type: 'SalesOrder', id: str(data.orderId) }
  if (str(data.productId)) return { type: 'Product', id: str(data.productId) }
  return null
}
