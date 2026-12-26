import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { assert, assertBooks, stockActor, withWorld, type World, type WorldOptions } from './return-case-goods-in-fixtures'

/**
 * Booking goods in while something else changes the same order, truly in parallel, ten times each. Whatever wins, no
 * unit comes back twice and the ledger agrees with the cost layers. Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */
const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'
test.after(async () => { if (!skip) await (await import('@/lib/db')).db.$disconnect() })

const ROUNDS = 10
const two = [{ wh: 'A' as const, qty: 2, cost: 4 }, { wh: 'A' as const, qty: 2, cost: 6 }]
const race = (name: string, options: WorldOptions, body: (w: World, round: number) => Promise<void>) =>
  test(name, { skip, timeout: 600_000 }, async () => {
    for (let round = 0; round < ROUNDS; round++) await withWorld(options, (w) => body(w, round))
  })

const sentAndBatched = async (w: World) => { await w.batch(); await w.ship(); await w.batch() }
const unitsBack = async (w: World) => { const stock = await w.stock(); return stock.A + stock.B + stock.returns }
const codeOf = (result: PromiseSettledResult<unknown>) => (result.status === 'rejected' ? (result.reason as { code?: string }).code ?? String(result.reason) : 'ok')
/** Gives the other side a head start on every second round, so that both orders of arrival happen. */
const later = async <T>(ms: number, run: () => Promise<T>) => { await new Promise((resolve) => setTimeout(resolve, ms)); return run() }

race('two bookings of the last unit: exactly one', { lines: [4], layers: two }, async (w) => {
  await sentAndBatched(w)
  await w.book(0, 3)
  const results = await Promise.allSettled([w.book(0, 1), w.book(0, 1, { to: 'A' })])
  assert.deepEqual(results.map(codeOf).sort(), ['more_than_dispatched', 'ok'])
  assert.equal(await unitsBack(w), 4)
  assert.equal((await w.books()).cogs, 0)
})

race('the same request twice at once: one booking, the same answer', { lines: [4], layers: two }, async (w) => {
  await sentAndBatched(w)
  const requestId = randomUUID()
  const [a, b] = await Promise.all([w.book(0, 2, { requestId }), w.book(0, 2, { requestId })])
  assert.equal(a[0]!.receiptId, b[0]!.receiptId)
  assert.deepEqual([a[0]!.replayed, b[0]!.replayed].sort(), [false, true])
  assert.equal(await unitsBack(w), 2)
  assert.equal((await w.goodsJournals()).length, 1)
})

race('a booking and the nightly batch', { lines: [4], layers: two }, async (w, round) => {
  await w.batch()
  await w.ship()
  await w.post()
  await Promise.all([later(round % 2 ? 15 : 0, () => w.book(0, 3)), later(round % 2 ? 0 : 15, () => w.s.batch())])
  const books = await w.finish()
  assert.equal(books.cogs, 6)
  assertBooks(books)
})

race('a booking and an old-route refund of the same units', { lines: [4], layers: two }, async (w, round) => {
  await sentAndBatched(w)
  const [booked, refunded] = await Promise.all([
    Promise.allSettled([later(round % 2 ? 20 : 0, () => w.book(0, 3))]).then((rows) => rows[0]!),
    later(round % 2 ? 0 : 20, () => w.s.request(3, { inIms: true })),
  ])
  if (refunded.success) {
    await w.s.queueReversals(refunded.accountingSyncs)
    assert.equal(codeOf(booked), 'more_than_dispatched')
  } else {
    assert.equal(codeOf(booked), 'ok')
    assert.match(refunded.error, /booked in on return case/)
  }
  assert.equal(await unitsBack(w), 3)
  assertBooks(await w.books())
})

race('a booking and a dispatch of the rest of the order', { lines: [4], layers: two }, async (w, round) => {
  await w.batch()
  await w.ship([2])
  await w.batch()
  await Promise.all([later(round % 2 ? 20 : 0, () => w.book(0, 2)), later(round % 2 ? 0 : 20, () => w.ship())])
  const books = await w.finish()
  assert.equal(books.cogs, 12, 'the two units still with the customer left at 6')
  assert.equal(await unitsBack(w), 2)
  assertBooks(books)
})

race('a booking and taking another one back', { lines: [4], layers: two }, async (w, round) => {
  await sentAndBatched(w)
  const [first] = await w.book(0, 2)
  const [booked, undone] = await Promise.allSettled([
    later(round % 2 ? 15 : 0, () => w.book(0, 3)),
    later(round % 2 ? 0 : 15, () => w.goodsIn.reverseReturnReceipt({ receiptId: first!.receiptId, requestId: randomUUID(), actor: stockActor })),
  ])
  assert.equal(codeOf(undone), 'ok')
  // Before the undo only two units are out; after it, four.
  const expected = codeOf(booked) === 'ok' ? 3 : 0
  if (expected === 0) assert.equal(codeOf(booked), 'more_than_dispatched')
  assert.equal(await unitsBack(w), expected)
  const books = await w.books()
  assertBooks(books)
})

race('a booking and a refund that waits for its payment', { lines: [4], layers: two }, async (w, round) => {
  await sentAndBatched(w)
  const [booked, waiting] = await Promise.all([
    later(round % 2 ? 20 : 0, () => w.book(0, 3)),
    later(round % 2 ? 0 : 20, () => w.waitingRefund(0, 3)),
  ])
  assert.equal(booked[0]!.value, '14.000000')
  const before = await w.books()
  await w.settleWaiting(waiting, 3)
  const after = await w.books()
  assert.deepEqual([after.cogs, after.inventory], [before.cogs, before.inventory])
  assert.equal(after.cogs, 6)
  assert.equal(await unitsBack(w), 3)
})
