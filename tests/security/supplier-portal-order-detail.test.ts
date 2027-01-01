import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { Prisma } from '@/app/generated/prisma/client'

/**
 * The supplier portal is an external trust boundary. These run the order detail, the RFQ detail and the quote against a fake
 * database that applies the `where` clause, over an order that carries every kind of internal text and cost, and check what
 * comes back to the supplier and what the quote writes.
 */
const D = (n: string | number) => new Prisma.Decimal(n)
const BUYER_NOTE = 'Please deliver before noon'
const SECRETS = ['INTERNAL-ORDER-NOTE', 'INTERNAL-LINE-NOTE', 'OTHER-SUPPLIER-QUOTE']
const REQUESTED = new Date('2027-02-01T00:00:00.000Z')

function order(over: Record<string, unknown> = {}) {
  return {
    id: 'po-sent', supplierId: 'sup-A', reference: 'PO-1', status: 'PO_SENT', currency: 'EUR',
    rfqSentAt: null as Date | null, poSentAt: new Date('2027-01-02T00:00:00.000Z') as Date | null,
    expectedDelivery: REQUESTED as Date | null, supplierRef: null, createdAt: new Date('2027-01-01T00:00:00.000Z'),
    notes: BUYER_NOTE, internalNotes: 'INTERNAL-ORDER-NOTE',
    subtotalForeign: D(20), subtotalBase: D(17), discountAmount: D(0), taxForeign: D(0), directFreightForeign: D(3), totalForeign: D(23),
    totalBase: D(19), fxRateToBase: D('1.17'), discountStr: null, pricesIncludeVat: false, taxRatePercent: D(0),
    destinationWarehouse: { name: 'Main', addressLine1: '1 Dock Road', addressLine2: null, city: 'Cambridge', postcode: 'CB1', country: 'GB' },
    supplierQuoteSupplierId: null as string | null, supplierQuotedAt: null as Date | null, supplierRequestedDelivery: null as Date | null,
    supplierQuoteShippingMethod: null as string | null, supplierQuoteNotes: null as string | null,
    _count: { lines: 1 },
    lines: [{
      id: 'line-1', productId: 'p1', description: null, qty: D(10), purchaseUnitQty: null, purchaseUnit: null,
      unitCostForeign: D(2), unitCostBase: D('1.7'), landedUnitCostBase: D('1.9'), discountAmount: D(0), totalForeign: D(20),
      expectedDelivery: null, notes: 'INTERNAL-LINE-NOTE', product: { sku: 'SKU-1', name: 'Widget' },
      supplierRequestedQty: null as Prisma.Decimal | null, supplierQuotedQty: null as Prisma.Decimal | null, supplierQuoteNote: null as string | null,
    }],
    ...over,
  }
}

let rows: ReturnType<typeof order>[] = []
type Where = Record<string, unknown>
function matches(row: Record<string, unknown>, where: Where): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'AND') return (cond as Where[]).every((w) => matches(row, w))
    if (key === 'NOT') return !matches(row, cond as Where)
    if (key === 'receipts') return ((row.receipts as unknown[] | undefined) ?? []).length === 0
    if (cond && typeof cond === 'object') {
      const c = cond as { in?: unknown[]; notIn?: unknown[]; not?: unknown }
      if (c.in) return c.in.includes(row[key])
      if (c.notIn) return !c.notIn.includes(row[key])
      return row[key] !== c.not
    }
    return row[key] === cond
  })
}

/** Apply a Prisma `select`, so a column that is not asked for cannot be returned by the code under test. */
function pick(value: unknown, select: Where): unknown {
  if (Array.isArray(value)) return value.map((v) => pick(v, select))
  if (value == null) return value
  return Object.fromEntries(Object.entries(select).map(([key, sel]) => {
    const field = (value as Where)[key]
    return [key, sel === true ? field : pick(field, (sel as { select: Where }).select)]
  }))
}

let poData: Record<string, unknown> | null = null
let lineData: Record<string, unknown>[] = []
const find = async ({ where, select }: { where: Where; select: Where }) => {
  const row = rows.find((r) => matches(r, where))
  return row ? pick(row, select) : null
}
const tx = {
  $queryRaw: async () => [],
  purchaseOrder: {
    findFirst: find,
    updateMany: async ({ data }: { data: Record<string, unknown> }) => { poData = data; return { count: 1 } },
  },
  purchaseOrderLine: {
    update: async ({ data }: { data: Record<string, unknown> }) => { lineData.push(data); return {} },
    findMany: async () => rows[0]!.lines.map((l) => ({ ...l, taxRate: null, totalBase: D(0), taxForeign: D(0), taxBase: D(0) })),
  },
  setting: { findUnique: async () => null },
}

mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })
mock.module('@/lib/auth', { namedExports: { auth: async () => ({ user: { id: 'u1', role: 'SUPPLIER', supplierId: 'sup-A' } }) } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('@/lib/rate-limit', { namedExports: { checkRateLimit: async () => ({ allowed: true }) } })
mock.module('@/lib/db', {
  namedExports: {
    db: {
      $transaction: async (fn: (client: typeof tx) => unknown) => fn(tx),
      purchaseOrder: {
        findFirst: find,
        findUnique: find,
        findMany: async ({ where, select }: { where: Where; select: Where }) => rows.filter((r) => matches(r, where)).map((r) => pick(r, select)),
      },
      supplierProduct: { findMany: async () => [] },
    },
  },
})

const portal = () => import('@/app/actions/supplier-portal')

test('the order detail shows the agreed order and nothing internal', async () => {
  const { getSupplierOrderDetail } = await portal()
  rows = [order()]
  const detail = await getSupplierOrderDetail('po-sent')
  assert.ok(detail)
  assert.equal(detail.po.buyerNotes, BUYER_NOTE)
  assert.equal(detail.po.total, 23)
  assert.deepEqual(detail.po.shipTo, { name: 'Main', addressLines: ['1 Dock Road', 'Cambridge', 'CB1', 'United Kingdom'] })
  assert.equal(detail.lines[0]!.unitPrice, 2)
  const text = JSON.stringify(detail)
  for (const secret of SECRETS) assert.ok(!text.includes(secret), secret)
  assert.ok(!/Base|landed|fxRate|internal/i.test(text), 'no base-currency, landed cost, FX or internal field')
})

test('the order detail refuses another supplier, a draft and a quotation by id', async () => {
  const { getSupplierOrderDetail } = await portal()
  rows = [
    order({ id: 'po-other', supplierId: 'sup-B' }),
    order({ id: 'po-draft', status: 'DRAFT', poSentAt: null }),
    order({ id: 'po-rfq', status: 'RFQ_SENT', poSentAt: null }),
    order({ id: 'po-quoted', status: 'QUOTE_RECEIVED', poSentAt: null }),
    order({ id: 'po-dead-rfq', status: 'CANCELLED', poSentAt: null, rfqSentAt: new Date() }),
  ]
  for (const row of rows) assert.equal(await getSupplierOrderDetail(row.id), null, row.id)
  assert.equal(await getSupplierOrderDetail({ not: '' } as never), null, 'a filter object is not an id')
})

test('a quote writes to its own fields: the buyer\'s notes and requested date survive', async () => {
  const { submitSupplierQuote } = await portal()
  rows = [order({ status: 'RFQ_SENT' })]
  poData = null
  lineData = []
  const result = await submitSupplierQuote('po-sent', {
    lines: [{ lineId: 'line-1', unitPrice: 5, qty: 8, note: 'ships in 2 weeks' }],
    supplierRef: '', expectedDelivery: '', shippingCost: 0, shippingMethod: 'DHL Express', notes: 'valid 30 days',
  })
  assert.equal(result.success, true, result.error)
  const data = poData as unknown as Record<string, unknown>
  assert.ok(!('notes' in data), 'the buyer\'s notes are not written')
  assert.ok(!('internalNotes' in data))
  assert.equal(data.expectedDelivery, undefined, 'a blank date keeps the buyer\'s')
  assert.equal(data.supplierRef, undefined, 'a blank reference keeps the stored one')
  assert.equal(data.supplierRequestedDelivery, REQUESTED)
  assert.equal(data.supplierQuoteSupplierId, 'sup-A')
  assert.equal(data.supplierQuoteShippingMethod, 'DHL Express')
  assert.equal(data.supplierQuoteNotes, 'valid 30 days')
  assert.equal(String(lineData[0]!.supplierRequestedQty), '10')
  assert.equal(lineData[0]!.supplierQuotedQty, '8')
  assert.equal(lineData[0]!.supplierQuoteNote, 'ships in 2 weeks')
})

test('the RFQ shows the buyer\'s note, date and ship-to, and a quote only to the supplier who sent it', async () => {
  const { getSupplierRfqDetail } = await portal()
  rows = [order({ status: 'RFQ_SENT' })]
  const open = await getSupplierRfqDetail('po-sent')
  assert.equal(open?.po.buyerNotes, BUYER_NOTE)
  assert.equal(open?.po.requestedDelivery, REQUESTED.toISOString())
  assert.equal(open?.po.shipTo?.name, 'Main')
  assert.equal(open?.po.quote, null)
  for (const secret of SECRETS) assert.ok(!JSON.stringify(open).includes(secret), secret)
  assert.ok(!/"[^"]*(unit|price|total|internal)[^"]*":/i.test(JSON.stringify(open)), 'an RFQ carries no prices')

  // Reassigned after another supplier had quoted it: none of that supplier's answer may be shown.
  const reassigned = order({
    status: 'QUOTE_RECEIVED', supplierQuoteSupplierId: 'sup-B', supplierQuotedAt: new Date(),
    supplierQuoteNotes: 'OTHER-SUPPLIER-QUOTE', supplierQuoteShippingMethod: 'OTHER-SUPPLIER-QUOTE',
  })
  reassigned.lines[0]!.supplierQuotedQty = D(7)
  reassigned.lines[0]!.supplierQuoteNote = 'OTHER-SUPPLIER-QUOTE'
  rows = [reassigned]
  const other = await getSupplierRfqDetail('po-sent')
  assert.equal(other?.po.quote, null)
  assert.equal(other?.po.requestedDelivery, null)
  assert.equal(other?.lines[0]!.quotedQty, null)
  assert.ok(!JSON.stringify(other).includes('OTHER-SUPPLIER-QUOTE'))
})

test('a closed order is listed only when it was ordered: sent, or received against', async () => {
  const { getSupplierOrderDetail, getSupplierOrders } = await portal()
  rows = [
    order({ id: 'closed-quote', reference: 'NEVER-SENT', status: 'CLOSED', poSentAt: null, rfqSentAt: new Date() }),
    order({ id: 'closed-sent', reference: 'SENT', status: 'CLOSED' }),
    order({ id: 'closed-old', reference: 'UNSTAMPED', status: 'CLOSED', poSentAt: null, receipts: [{ id: 'r1' }] }),
  ]
  assert.deepEqual((await getSupplierOrders()).map((o) => o.reference), ['SENT', 'UNSTAMPED'])
  assert.equal(await getSupplierOrderDetail('closed-quote'), null)
})

/** An order another supplier quoted (10 asked, 7 offered) and the buyer then moved to this one. */
function moved(over: Record<string, unknown> = {}) {
  const row = order({
    status: 'QUOTE_RECEIVED', poSentAt: null, supplierRef: 'OTHER-REF', expectedDelivery: new Date('2027-03-09T00:00:00.000Z'),
    supplierQuoteSupplierId: 'sup-B', supplierQuotedAt: new Date(), ...over,
  })
  row.lines[0]!.qty = D(7)
  row.lines[0]!.supplierRequestedQty = D(10)
  row.lines[0]!.supplierQuotedQty = D(7)
  return row
}

test('a reassigned order shows the new supplier no reference, date or quantity of the earlier quote', async () => {
  const { getSupplierRfqs, getSupplierRfqDetail, getSupplierOrders, getSupplierOrderDetail } = await portal()
  const leaked = (value: unknown) => /OTHER-REF|2027-03-09/.test(JSON.stringify(value))
  for (const sender of ['sup-B', null]) {
    rows = [moved({ supplierQuoteSupplierId: sender })]
    const list = await getSupplierRfqs()
    const detail = await getSupplierRfqDetail('po-sent')
    assert.equal(list.length, 1)
    assert.ok(!leaked(list) && !leaked(detail), `RFQ, quote sender ${sender}`)
    assert.equal(detail!.lines[0]!.qty, 10)
  }
  rows = [moved({ status: 'PO_SENT', poSentAt: new Date() })]
  const list = await getSupplierOrders()
  const detail = await getSupplierOrderDetail('po-sent')
  assert.equal(list.length, 1)
  assert.ok(detail)
  assert.ok(!leaked(list) && !leaked(detail), 'order')
})

test('the RFQ PDF a supplier downloads carries nothing of another supplier\'s quote', async () => {
  const { handleRfqGet } = await import('@/app/api/rfq/[id]/route')
  const row = moved()
  let rendered: { expectedDelivery: Date | null; lines: Array<{ qty: unknown }> } | null = null
  const response = await handleRfqGet({ id: 'po-sent' }, {
    authorize: async () => ({ user: { id: 'u1', role: 'SUPPLIER', supplierId: 'sup-A' } }) as never,
    findPurchaseOrder: async () => row as never,
    findDocumentTemplate: async () => null,
    renderPdf: async (po) => { rendered = po; return new Response('pdf') },
  })
  assert.equal(response.status, 200)
  assert.equal(rendered!.expectedDelivery, null)
  assert.equal(String(rendered!.lines[0]!.qty), '10')
})

test('a withheld quote with no recorded requested quantity shows none, never the order\'s figure', async () => {
  const { getSupplierRfqDetail } = await portal()
  const { handleRfqGet } = await import('@/app/api/rfq/[id]/route')
  const row = moved()
  row.lines[0]!.supplierRequestedQty = null
  rows = [row]
  assert.equal((await getSupplierRfqDetail('po-sent'))!.lines[0]!.qty, null)
  let rendered: { lines: Array<{ qty: unknown }> } | null = null
  await handleRfqGet({ id: 'po-sent' }, {
    authorize: async () => ({ user: { id: 'u1', role: 'SUPPLIER', supplierId: 'sup-A' } }) as never,
    findPurchaseOrder: async () => row as never,
    findDocumentTemplate: async () => null,
    renderPdf: async (po) => { rendered = po; return new Response('pdf') },
  })
  assert.equal(rendered!.lines[0]!.qty, null)
})
