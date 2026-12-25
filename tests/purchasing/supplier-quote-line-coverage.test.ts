import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { Prisma } from '@/app/generated/prisma/client'

// submitSupplierQuote rewrites the buyer's line costs, so a quote must name every line of the order exactly once,
// each with a price above 0 unless the supplier states that the line is free of charge. Anything else is refused
// inside the locked transaction with nothing written.

type QuoteLineInput = { lineId: string; unitPrice: number; qty: number; freeOfCharge?: boolean }

const lineUpdates: Array<{ where: { id: string }; data: Record<string, string> }> = []
let poUpdates = 0
let orderLines: Array<{ id: string; name: string; sku: string }> = []

function storedLine(l: { id: string; name: string; sku: string }) {
  const zero = new Prisma.Decimal(0)
  return { id: l.id, taxRate: null, product: { name: l.name, sku: l.sku }, totalForeign: zero, totalBase: zero, taxForeign: zero, taxBase: zero }
}

const tx = {
  $queryRaw: async () => [],
  setting: { findUnique: async () => null },
  purchaseOrder: {
    findFirst: async () => ({
      id: 'po-1', supplierId: 'sup-1', reference: 'PO-0001', currency: 'GBP', fxRateToBase: new Prisma.Decimal('1'),
      discountStr: null, discountAmount: new Prisma.Decimal('0'), pricesIncludeVat: false, taxRatePercent: null,
    }),
    updateMany: async () => { poUpdates++; return { count: 1 } },
  },
  purchaseOrderLine: {
    findMany: async () => orderLines.map(storedLine),
    update: async (args: { where: { id: string }; data: Record<string, string> }) => { lineUpdates.push(args); return args },
  },
}

mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })
mock.module('@/lib/auth', { namedExports: { auth: async () => ({ user: { id: 'u1', role: 'SUPPLIER', supplierId: 'sup-1' } }) } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('@/lib/rate-limit', { namedExports: { checkRateLimit: async () => ({ allowed: true }) } })
mock.module('@/lib/db', { namedExports: { db: { $transaction: async (fn: (client: typeof tx) => unknown) => fn(tx) } } })

const TWO_LINES = [{ id: 'l1', name: 'Widget', sku: 'W-1' }, { id: 'l2', name: 'Gadget', sku: 'G-2' }]

async function quote(lines: QuoteLineInput[], order = TWO_LINES) {
  orderLines = order
  lineUpdates.length = 0
  poUpdates = 0
  const { submitSupplierQuote } = await import('@/app/actions/supplier-portal')
  return submitSupplierQuote('po-1', { lines, supplierRef: 'Q-1', expectedDelivery: '', shippingCost: 0, shippingMethod: '' })
}

async function refused(lines: QuoteLineInput[], message: RegExp, order = TWO_LINES) {
  const result = await quote(lines, order)
  assert.equal(result.success, false)
  assert.match(String(result.error), message)
  assert.equal(lineUpdates.length, 0, 'no line is rewritten')
  assert.equal(poUpdates, 0, 'the order is not marked as quoted')
}

const l1: QuoteLineInput = { lineId: 'l1', unitPrice: 10, qty: 1 }
const l2: QuoteLineInput = { lineId: 'l2', unitPrice: 5, qty: 2 }

test('an empty quote is refused', async () => {
  await refused([], /Every item must be quoted.*Widget \(W-1\).*Gadget \(G-2\)/)
})

test('a missing line is refused and named', async () => {
  await refused([l1], /Every item must be quoted\. Missing: Gadget \(G-2\)/)
})

test('a duplicated line is refused', async () => {
  await refused([l1, l2, l1], /Widget \(W-1\) is quoted more than once/)
})

test('an unknown line is refused, not skipped', async () => {
  await refused([l1, l2, { lineId: 'other', unitPrice: 1, qty: 1 }], /not on this request/)
})

test('a zero price without the free-of-charge flag is refused and the line is named', async () => {
  await refused([l1, { ...l2, unitPrice: 0 }], /Enter a unit price for Gadget \(G-2\)/)
  await refused([l1, { ...l2, unitPrice: 0, freeOfCharge: false }], /Enter a unit price for Gadget \(G-2\)/)
})

test('a price too small to be stored counts as zero', async () => {
  await refused([l1, { ...l2, unitPrice: 0.0000001 }], /Enter a unit price for Gadget \(G-2\)/)
})

test('free of charge with a price is refused', async () => {
  await refused([l1, { ...l2, freeOfCharge: true }], /Gadget \(G-2\) is marked free of charge but has a price/)
})

test('a confirmed free line is accepted at zero', async () => {
  const result = await quote([l1, { ...l2, unitPrice: 0, freeOfCharge: true }])
  assert.equal(result.success, true, result.error)
  assert.deepEqual(lineUpdates.map((u) => [u.where.id, u.data.unitCostForeign]), [['l1', '10'], ['l2', '0']])
  assert.equal(poUpdates, 1)
})

test('an order with no lines is refused and nothing is overwritten', async () => {
  await refused([], /no items to quote/, [])
})
