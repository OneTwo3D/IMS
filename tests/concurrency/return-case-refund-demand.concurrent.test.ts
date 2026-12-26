/** A unit booked in on a return case and then paid back with money alone is for that unit: nothing still to be sent is cancelled. */
import './scratch-database-setup'

import assert from 'node:assert/strict'
import test from 'node:test'

import { withWorld } from './return-case-goods-in-fixtures'

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

for (const inIms of [false, true]) {
  test(`5 ordered, 3 sent, 1 booked in on a case, ${inIms ? 'money refunded here' : 'shop refund'}: all 5 still leave`, { skip: !RUN }, async () => {
    await withWorld({ lines: [5], layers: [{ wh: 'A', qty: 5, cost: 4 }] }, async (w) => {
      await w.batch(); await w.ship([3]); await w.batch()
      await w.book(0, 1)
      await w.s.refund(1, inIms ? { inIms: true, noWarehouse: true } : {})
      assert.deepEqual(await w.s.stored(), [0], 'no unit is recorded as cancelled before sending')
      const books = await w.finish()
      assert.equal(await w.s.shippedUnits(), 5)
      assert.deepEqual(await w.stock(), { A: 0, B: 0, returns: 1, reserved: 0 })
      assert.deepEqual([books.allocated, books.unearned, books.sales, books.cogs, books.inventory, books.layerChange], [0, 0, 0, 16, -16, -16])
    })
  })
}
