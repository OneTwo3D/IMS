import assert from 'node:assert/strict'
import test from 'node:test'

import { findNothingToShipOrderIds, NOTHING_TO_SHIP_PAGE } from '@/lib/domain/accounting/no-shipment-release'

/** `goods` orders still owe a unit; every other order has only a service line. Records the size of each id list asked for. */
function fakeClient(total: number, goods: (index: number) => boolean) {
  const asked: number[] = []
  const ids = Array.from({ length: total }, (_, index) => `o${String(index).padStart(6, '0')}`)
  const row = (id: string) => ({
    id, refundStatus: 'PARTIAL', shipments: [], refunds: [],
    lines: [{ id: `l-${id}`, orderId: id, productId: 'p', externalFeeItemId: null, qty: 1, product: { type: goods(Number(id.slice(1))) ? 'SIMPLE' : 'NON_INVENTORY' } }],
  })
  const client = {
    salesOrder: {
      findMany: async (args: { where: { AND?: Array<{ id?: { in: string[] } }> } }) => {
        const page = args.where.AND?.[1]?.id?.in
        if (!page) return ids.map((id) => ({ id }))
        asked.push(page.length)
        return page.map(row)
      },
    },
    salesOrderRefundLine: { findMany: async () => [] },
  }
  return { client: client as never, asked, ids }
}

test('any number of candidates is judged a page at a time, in order, and only matches count towards the limit', async () => {
  const total = NOTHING_TO_SHIP_PAGE * 40
  const owing = NOTHING_TO_SHIP_PAGE * 2 + 3
  const fake = fakeClient(total, (index) => index < owing)
  assert.deepEqual(await findNothingToShipOrderIds(fake.client, {}, 3), fake.ids.slice(owing, owing + 3))
  assert.deepEqual(fake.asked, [NOTHING_TO_SHIP_PAGE, NOTHING_TO_SHIP_PAGE, NOTHING_TO_SHIP_PAGE], 'stops once the limit is met')
  assert.equal((await findNothingToShipOrderIds(fake.client, {})).length, total - owing, 'with no limit, every match')
  assert.ok(Math.max(...fake.asked) <= NOTHING_TO_SHIP_PAGE)
})
