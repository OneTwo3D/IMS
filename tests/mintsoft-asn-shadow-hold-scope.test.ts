import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * While ASN creation is shadowed the align-down hold covers only a product with an open or recently received IMS-side receipt into the warehouse
 * (the only way IMS runs ahead of the warehouse through receipt timing); every other product aligns as without the hold.
 */
let shadowed: string | null = 'ASN creation is held'
let poLines: Array<{ poLine: { qty: number; qtyReceived: number } }> = []
let transferLine: { id: string } | null = null
let recentMovement: { id: string } | null = null
const wheres: unknown[] = []

mock.module('@/lib/db', {
  namedExports: {
    db: {
      purchaseReceiptLine: { findMany: async (a: { where: unknown }) => { wheres.push(a.where); return poLines } },
      stockTransferLine: { findFirst: async () => transferLine },
      stockMovement: { findFirst: async (a: { where: unknown }) => { wheres.push(a.where); return recentMovement } },
    },
  },
})
mock.module('@/lib/connectors/mintsoft/producer-seam', { namedExports: { mintsoftAsnCreateShadowNotice: () => shadowed } })

async function notice() {
  const { asnShadowNoticeForProduct } = await import('../lib/connectors/mintsoft/sync/stock-sync')
  return asnShadowNoticeForProduct('wh-1', 'p-1', new Date('2026-12-07T12:00:00Z'))
}

test('a product with a PART-received PO line into the warehouse is held, and only part-received lines are asked for', async () => {
  shadowed = 'ASN creation is held'; poLines = [{ poLine: { qty: 10, qtyReceived: 4 } }]; transferLine = null; recentMovement = null
  wheres.length = 0
  assert.equal(await notice(), 'ASN creation is held')
  const w = wheres[0] as { qtyReceived: unknown; OR: unknown[] }
  assert.deepEqual(w.qtyReceived, { gt: 0 }, 'a receipt line with nothing received cannot put IMS ahead')
  assert.deepEqual(w.OR[0], { warehouseId: 'wh-1' }, 'keyed on the receipt line warehouse, not the PO header')
  assert.deepEqual(w.OR[1], { warehouseId: null, receipt: { po: { destinationWarehouseId: 'wh-1' } } }, 'header destination only as fallback for a line with no warehouse')
})
test('a product with a transfer in transit, or a receipt within the window, is held', async () => {
  poLines = []; transferLine = { id: 't' }; recentMovement = null
  assert.ok(await notice())
  transferLine = null; recentMovement = { id: 'm' }; wheres.length = 0
  assert.ok(await notice())
  const since = (wheres[1] as { createdAt: { gte: Date } }).createdAt.gte
  assert.equal(since.toISOString(), '2026-11-23T12:00:00.000Z', 'a 14-day window')
})
test('a product with nothing open and no recent receipt aligns as without the hold; a fully received PO line is not open', async () => {
  poLines = [{ poLine: { qty: 10, qtyReceived: 10 } }]; transferLine = null; recentMovement = null
  assert.equal(await notice(), null)
})
test('with ASN creation live nothing is held and nothing is read', async () => {
  shadowed = null; poLines = [{ poLine: { qty: 10, qtyReceived: 0 } }]; wheres.length = 0
  assert.equal(await notice(), null)
  assert.equal(wheres.length, 0)
})
