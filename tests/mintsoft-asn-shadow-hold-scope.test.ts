import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * While ASN creation is shadowed the align-down hold covers only a product with an open or recently received IMS-side receipt into the warehouse
 * (the only way IMS runs ahead of the warehouse through receipt timing); every other product aligns as without the hold.
 */
let shadowed: string | null = 'ASN creation is held'
let poLines: Array<{ id: string }> = []
const QTY_REF = { fieldRef: 'qty' }
let transferLine: { id: string } | null = null
/** When set, purchaseReceiptLine.findFirst evaluates the where's part-received bounds and status list against these lines. */
let fixtureLines: Array<{ ordered: number; received: number; status: string }> | null = null
let recentMovement: { id: string } | null = null
const wheres: unknown[] = []
type ReplacedReceipt = { poLine: { qty: number; qtyReceived: number; qtyReopened: number; qtyReplaced: number; qtyClosedShort: number; qtyClosedBilled: number } }
let replacedReceipts: ReplacedReceipt[] = []

mock.module('@/lib/db', {
  namedExports: {
    db: {
      purchaseOrderLine: { fields: { qty: QTY_REF } },
      purchaseReceiptLine: { findMany: async () => replacedReceipts, findFirst: async (a: { where: unknown }) => {
        wheres.push(a.where)
        if (!fixtureLines) return poLines[0] ?? null
        const { qtyReceived, po } = (a.where as { poLine: { qtyReceived: { gt: number; lt: unknown }; po: { status: { in: string[] } } } }).poLine
        assert.equal(qtyReceived.lt, QTY_REF)
        return fixtureLines.find((l) => l.received > qtyReceived.gt && l.received < l.ordered && po.status.in.includes(l.status)) ? { id: 'rl' } : null
      } },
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
  shadowed = 'ASN creation is held'; poLines = [{ id: 'rl' }]; transferLine = null; recentMovement = null
  wheres.length = 0
  assert.equal(await notice(), 'ASN creation is held')
  const w = wheres[0] as { qtyReceived: unknown; OR: unknown[] }
  assert.deepEqual(w.qtyReceived, { gt: 0 }, 'a receipt line with nothing received cannot put IMS ahead')
  assert.deepEqual(w.OR[0], { warehouseId: 'wh-1' }, 'keyed on the receipt line warehouse, not the PO header')
  const poLine = (w as unknown as { poLine: { qtyReceived: unknown; po: { status: { in: string[] } } } }).poLine
  assert.deepEqual(poLine.qtyReceived, { gt: 0, lt: QTY_REF }, 'part received is decided in SQL (0 < received < ordered), so no row cap can hide it')
  assert.ok(poLine.po.status.in.includes('PARTIALLY_RETURNED') && !poLine.po.status.in.includes('RECEIVED'))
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
test('a product with nothing open and no recent receipt aligns as without the hold; a PO line with no part-received receipt line is not open', async () => {
  poLines = []; transferLine = null; recentMovement = null
  assert.equal(await notice(), null)
})
test('with ASN creation live nothing is held and nothing is read', async () => {
  shadowed = null; poLines = [{ id: 'rl' }]; wheres.length = 0
  assert.equal(await notice(), null)
  assert.equal(wheres.length, 0)
})

/**
 * NOT the outstanding question: it asks whether IMS has booked in something the warehouse may not have. Units the stock sync booked in came from the
 * warehouse's own count, so they neither raise that risk nor cancel it. Reading "landed" here would drop the hold on a line that has both.
 */
test('the hold reads the IMS-side receipt, not what has landed: units booked in by the stock sync do not release it', async () => {
  const { resolvePurchaseOrderLineLandedQty, isPurchaseOrderLineFullyLanded } = await import('../lib/domain/inventory/po-line-landed-quantity')
  shadowed = 'ASN creation is held'; transferLine = null; recentMovement = null
  const held = async (ordered: number, received: number, status = 'PARTIALLY_RECEIVED') => {
    fixtureLines = [{ ordered, received, status }]
    try { return (await notice()) !== null } finally { fixtureLines = null }
  }
  // 10 ordered, 6 received in IMS, 4 booked in by the stock sync: fully landed, yet the 6 may still be unknown to the warehouse.
  const landed = resolvePurchaseOrderLineLandedQty({ poLineId: 'l', qtyReceived: 6, wmsAsnLines: [{ qtyAccountedViaSnapshot: 4, qtyAccountedViaReceipt: 0 }] })
  assert.equal(isPurchaseOrderLineFullyLanded({ qty: 10, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }, landed), true)
  assert.equal(await held(10, 6), true, 'partly sync-booked')
  assert.equal(await held(10, 0, 'PO_SENT'), false, 'only sync-booked units: no IMS-side receipt')
  assert.equal(await held(10, 10), false, 'received in full')
  assert.equal(await held(10, 12), false, 'over-received')
  assert.equal(await held(10, 6, 'PARTIALLY_RETURNED'), true, 'returned units do not change what was received')
  for (const status of ['CLOSED', 'CANCELLED']) assert.equal(await held(10, 6, status), false, status)
})

test('a line with replacements is part received by its ordinary units, not by what its receipt column adds up to', async () => {
  shadowed = 'ASN creation is held'; poLines = []; transferLine = null; recentMovement = null
  const held = async (qtyReceived: number) => {
    replacedReceipts = [{ poLine: { qty: 10, qtyReceived, qtyReopened: 2, qtyReplaced: 2, qtyClosedShort: 0, qtyClosedBilled: 0 } }]
    try { return (await notice()) !== null } finally { replacedReceipts = [] }
  }
  // 10 received of which 2 are replacements: 8 of the 10 ordered units have arrived, so the line is still part received.
  assert.equal(await held(10), true)
  assert.equal(await held(12), false)
})
