import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A failed double-postage evaluation after a MERGED repoint is not a completed check: the link stays due and the recovery sweep re-evaluates it.
 * Offline doubles; the rows themselves are in tests/db/wms-double-postage-retry.test.ts.
 */

type Row = Record<string, unknown>
mock.module('@/lib/db', { namedExports: { db: {} } })

const load = () => import('../lib/domain/wms/double-postage.ts')

function makeClient(opts: { failOrders?: number; due?: string[]; shipping?: string[] } = {}) {
  let failOrders = opts.failOrders ?? 0
  const writes: Array<{ where: Row; data: Row }> = []
  const link = { id: 'l1', state: 'MERGED', orderId: 'o1', connector: 'mintsoft', externalOrderId: 'W1', externalOrderNumber: 'W1N', doublePostageAt: null }
  const shipping = opts.shipping ?? ['4.95', '4.95']
  const client = {
    wmsOrderPushLink: {
      findUnique: async () => link,
      findMany: async (args: { where: Row }) => (args.where.doublePostageCheckedAt === null ? (opts.due ?? ['l1']).map((id) => ({ id })) : [{ orderId: 'o1' }, { orderId: 'o2' }]),
      updateMany: async (args: { where: Row; data: Row }) => { writes.push(args); return { count: 1 } },
    },
    salesOrder: {
      findMany: async () => {
        if (failOrders > 0) { failOrders -= 1; throw new Error('transient') }
        return ['o1', 'o2'].map((id, i) => ({ id, orderNumber: id, externalOrderNumber: id, currency: 'GBP', shippingForeign: shipping[i], status: 'PROCESSING' }))
      },
    },
  }
  return { client: client as never, writes }
}

test('an evaluation error is not stamped as completed', async () => {
  const { raiseDoublePostageForMergedLink, retryDueDoublePostageChecks, flagDoublePostageForMergedLink } = await load()
  void [raiseDoublePostageForMergedLink, retryDueDoublePostageChecks, flagDoublePostageForMergedLink]
  const { client, writes } = makeClient({ failOrders: 1 })
  await assert.rejects(raiseDoublePostageForMergedLink(client, 'l1'))
  assert.equal(writes.length, 0, 'no flag and no checked stamp')
})

test('a raised flag and a decided-not-to-raise both stamp the check', async () => {
  const { raiseDoublePostageForMergedLink, retryDueDoublePostageChecks, flagDoublePostageForMergedLink } = await load()
  void [raiseDoublePostageForMergedLink, retryDueDoublePostageChecks, flagDoublePostageForMergedLink]
  const raised = makeClient()
  assert.equal(await raiseDoublePostageForMergedLink(raised.client, 'l1'), true)
  const flagWrites = raised.writes.filter((w) => 'doublePostageAt' in w.data)
  assert.equal(flagWrites.length, 1)
  assert.ok('doublePostageCheckedAt' in flagWrites[0].data, 'the flag and the stamp are one statement')
  assert.equal(flagWrites[0].where.state, 'MERGED')
  assert.equal(flagWrites[0].where.externalOrderId, 'W1')
  assert.equal(raised.writes.length, 1)
  const none = makeClient({ shipping: ['4.95', '0'] })
  assert.equal(await raiseDoublePostageForMergedLink(none.client, 'l1'), false)
  assert.equal(none.writes.filter((w) => 'doublePostageAt' in w.data).length, 0)
  assert.equal(none.writes.filter((w) => 'doublePostageCheckedAt' in w.data).length, 1)
})

test('the best-effort wrapper never throws on an error', async () => {
  const { raiseDoublePostageForMergedLink, retryDueDoublePostageChecks, flagDoublePostageForMergedLink } = await load()
  void [raiseDoublePostageForMergedLink, retryDueDoublePostageChecks, flagDoublePostageForMergedLink]
  const original = console.error
  console.error = () => {}
  try { assert.equal(await flagDoublePostageForMergedLink('missing'), false) } finally { console.error = original }
})

test('the retry sweep evaluates due links, continues past a failing one, and reports it', async () => {
  const { raiseDoublePostageForMergedLink, retryDueDoublePostageChecks, flagDoublePostageForMergedLink } = await load()
  void [raiseDoublePostageForMergedLink, retryDueDoublePostageChecks, flagDoublePostageForMergedLink]
  const { client, writes } = makeClient({ failOrders: 1, due: ['l1', 'l2'] })
  const original = console.error
  console.error = () => {}
  let result
  try { result = await retryDueDoublePostageChecks('mintsoft', 10, client) } finally { console.error = original }
  assert.deepEqual(result, { evaluated: 1, raised: 1, failed: 1 })
  assert.equal(writes.filter((w) => 'doublePostageAt' in w.data).length, 1)
})

test('the retry sweep survives a failing listing', async () => {
  const { raiseDoublePostageForMergedLink, retryDueDoublePostageChecks, flagDoublePostageForMergedLink } = await load()
  void [raiseDoublePostageForMergedLink, retryDueDoublePostageChecks, flagDoublePostageForMergedLink]
  const original = console.error
  console.error = () => {}
  try {
    const broken = { wmsOrderPushLink: { findMany: async () => { throw new Error('down') } } } as never
    assert.deepEqual(await retryDueDoublePostageChecks('mintsoft', 10, broken), { evaluated: 0, raised: 0, failed: 0 })
  } finally { console.error = original }
})
