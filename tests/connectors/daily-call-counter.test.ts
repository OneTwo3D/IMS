import assert from 'node:assert/strict'
import test from 'node:test'

import { pruneCartRows } from '@/lib/connectors/daily-call-counter'

/** The removal of the cart engine's old rows, against a stand-in: what is asked to be deleted. The stored rows are tests/db/cart-daily-calls.test.ts. */

const NOW = new Date('2031-04-20T12:00:00Z')
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000)

test('a kept duty answer goes after 2 days and only while it is still that old; a counter after 7', async () => {
  const rows = [
    { key: 'cart_duty_cache:three', updatedAt: daysAgo(3) }, { key: 'cart_duty_cache:one', updatedAt: daysAgo(1) },
    { key: 'cart_duty_calls:2031-04-12', updatedAt: daysAgo(8) }, { key: 'cart_duty_calls:2031-04-13', updatedAt: daysAgo(7) },
  ]
  const deleted: unknown[] = []
  const client = { setting: { findMany: async () => rows, deleteMany: async (args: unknown) => { deleted.push(args) } } }
  await pruneCartRows(client as never, NOW)
  // The age is part of the delete: an answer written again between the two statements stays.
  assert.deepEqual(deleted, [{ where: { OR: [{ key: { in: ['cart_duty_calls:2031-04-12'] } }, { key: { in: ['cart_duty_cache:three'] }, updatedAt: { lt: daysAgo(2) } }] } }])
})
