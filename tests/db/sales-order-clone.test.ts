import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * SAVING A CLONE (createSalesOrder with clonedFromOrderId), against a real Postgres. Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/sales-order-clone.test.ts would have been skipped.')
}

const asked: string[] = []
const session = { user: { id: null, role: 'ADMIN' } }
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async (permission: string) => { asked.push(permission); return session },
    requireFreshPermission: async () => session,
    freshAuthFailureResult: () => null,
    requireInternalUser: async () => session,
    requireAuth: async () => session,
    requireRole: async () => session,
    requireApiAuth: async () => session,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })

test('a saved clone is a new draft that copies no reference of its source, is logged as cloned, and an erased or missing source is refused', { skip }, async () => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('../../lib/db')
  const { createSalesOrder } = await import('../../app/actions/sales')
  const run = randomUUID().slice(0, 8)
  const product = await db.product.create({ data: { sku: `CLN-${run}`, name: `Clone ${run}`, type: 'NON_INVENTORY' } })
  const source = await db.salesOrder.create({
    data: {
      status: 'COMPLETED', orderNumber: `CLNSRC-${run}`, externalOrderNumber: `EXT-${run}`, trackingNumber: 'TRK', notes: 'old note', internalNotes: 'staff only', language: 'de',
      customerName: `Clone ${run}`, currency: 'GBP', subtotalForeign: 10, totalForeign: 10, subtotalBase: 10, totalBase: 10,
      lines: { create: [{ productId: product.id, sku: product.sku, description: 'x', customerDescription: 'Gerät', qty: 1, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10, totalBase: 10 }] },
    },
    include: { lines: true },
  })
  const ids = [source.id]
  const input = {
    customerName: `Clone ${run}`, currency: 'GBP', shippingForeign: 0, isDraft: true, clonedFromOrderId: source.id,
    lines: [{ orderLineId: source.lines[0]!.id, productId: product.id, sku: product.sku, description: 'x', qty: 2, unitPriceForeign: 10 }],
  }
  try {
    asked.length = 0
    const saved = await createSalesOrder(input as never)
    assert.equal(saved.success, true, saved.error)
    ids.push(saved.order!.id)
    assert.ok(asked.includes('sales.create'), 'the same permission the old clone asked for')
    const clone = await db.salesOrder.findUniqueOrThrow({ where: { id: saved.order!.id }, include: { lines: true, payments: true, shoppingLinks: true } })
    assert.equal(clone.status, 'DRAFT')
    assert.equal(clone.externalOrderNumber, null)
    assert.equal(clone.trackingNumber, null)
    assert.equal(clone.notes, null)
    assert.equal(clone.internalNotes, null)
    assert.equal(clone.invoiceNumber, null)
    assert.equal(clone.payments.length + clone.shoppingLinks.length, 0)
    assert.equal(clone.language, 'de', 'same customer: the order language is kept')
    assert.equal(clone.lines[0]!.customerDescription, 'Gerät')
    assert.equal(Number(clone.lines[0]!.qty), 2, 'what the form saved, not what the source held')
    const log = await db.activityLog.findFirst({ where: { entityId: clone.id, action: 'cloned' } })
    assert.match(log?.description ?? '', /cloned from /)

    await db.salesOrder.update({ where: { id: source.id }, data: { erasedAt: new Date() } })
    const erased = await createSalesOrder(input as never)
    assert.equal(erased.success, false)
    assert.match(String(erased.error), /personal data was erased/)
    const missing = await createSalesOrder({ ...input, clonedFromOrderId: `no-${run}` } as never)
    assert.equal(missing.success, false)
    assert.match(String(missing.error), /no longer exists\. Nothing was created/)
  } finally {
    await db.salesOrder.updateMany({ where: { id: { in: ids } }, data: { status: 'CANCELLED' } })
  }
})
