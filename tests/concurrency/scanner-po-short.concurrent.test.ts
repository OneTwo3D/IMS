import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { loadEnv, receive as receiveOnPage, seedPo } from './po-landed-fixtures'

/**
 * "COMING LATER" AT THE SAME TIME AS OTHER WRITES (lib/mobile/short-lines.ts). Real Postgres, the real locks: each race is forced
 * by holding the order row until both writers wait, so the second one reads what the first one left.
 *
 *   1. a receipt first: the note's quantity is no longer the short one, so it is 409 `changed` and nothing is written
 *   2. the note first, then a receipt: both succeed
 *   3. one requestId twice at once: both succeed, one note
 *   4. two different notes at once: both kept, the later one shown
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

test('coming later at the same time as other writes', SKIP, async (t) => {
  loadEnv()
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures')
  const fx = await mobileFixtures()
  const { db, call, mkDevice } = fx
  const short = await import('../../app/api/mobile/v1/pos/lines/[poLineId]/short/route')
  const { runAsMobilePrincipal } = await import('@/lib/mobile/principal')
  t.after(async () => { await fx.restore() })

  const device = await mkDevice({ requirePin: false })
  const admin = { user: { id: device.user.id, email: device.user.email, name: 'x', role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true } } as never
  const asIms = <T,>(fn: () => Promise<T>) => runAsMobilePrincipal(admin, fn)

  /** An order of 10 with 4 received. */
  async function seed() {
    const po = await asIms(() => seedPo('short', [10]))
    const first = await asIms(() => receiveOnPage(po, po.lines[0]!, 4))
    assert.equal(first.success, true, first.error)
    return po
  }
  const post = (poLineId: string, qty: number, text: string, requestId: string = randomUUID()) =>
    call(short.POST, device.token, { body: { requestId, qty, resolution: 'COMING_LATER', note: text }, params: { poLineId } })
  const notesOf = async (poLineId: string) =>
    (await db.purchaseOrderLineShortNote.findMany({ where: { poLineId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })).map((n) => n.note)

  /** Holds the order row until release(). */
  async function holdOrder(id: string) {
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    let locked: () => void = () => {}
    const taken = new Promise<void>((resolve) => { locked = resolve })
    const done = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${id} FOR UPDATE`
      locked()
      await held
    }, { timeout: 30_000 })
    await taken
    return async () => { release(); await done }
  }
  /** Until `n` backends wait for a lock. */
  async function waiting(n: number) {
    for (let i = 0; i < 400; i++) {
      const rows = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
      if (Number(rows[0]!.n) >= n) return
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.fail(`never saw ${n} waiting backends`)
  }
  /** Starts `first`, then `second`, both behind the order's row lock, and lets them through in that order. */
  async function race<A, B>(id: string, first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
    const release = await holdOrder(id)
    const a = first()
    await waiting(1)
    const b = second()
    await waiting(2)
    await release()
    return [await a, await b]
  }

  await t.test('a receipt first: the note is told the figure changed', async () => {
    const po = await seed()
    const line = po.lines[0]!
    const [received, noted] = await race(po.poId, () => asIms(() => receiveOnPage(po, line, 2)), () => post(line.poLineId, 6, 'x'))
    assert.equal(received.success, true, received.error)
    assert.deepEqual([noted.status, noted.body.error?.code], [409, 'changed'], JSON.stringify(noted.body))
    assert.deepEqual(await notesOf(line.poLineId), [])
  })

  await t.test('the note first, then a receipt: both succeed', async () => {
    const po = await seed()
    const line = po.lines[0]!
    const [noted, received] = await race(po.poId, () => post(line.poLineId, 6, 'x'), () => asIms(() => receiveOnPage(po, line, 2)))
    assert.equal(noted.status, 200, JSON.stringify(noted.body))
    assert.equal(received.success, true, received.error)
    assert.deepEqual(await notesOf(line.poLineId), ['x'])
  })

  await t.test('one requestId twice at once: both succeed, one note', async () => {
    const po = await seed()
    const line = po.lines[0]!
    const requestId = randomUUID()
    // The second waits for the first one's claim on the id, not for the order.
    const results = await race(po.poId, () => post(line.poLineId, 6, 'x', requestId), () => post(line.poLineId, 6, 'x', requestId))
    for (const res of results) assert.deepEqual([res.status, res.body], [200, { requestId }], JSON.stringify(res.body))
    assert.deepEqual(await notesOf(line.poLineId), ['x'])
  })

  await t.test('two notes at once: both kept, the later one shown', async () => {
    const po = await seed()
    const line = po.lines[0]!
    const results = await race(po.poId, () => post(line.poLineId, 6, 'first'), () => post(line.poLineId, 6, 'second'))
    for (const res of results) assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.deepEqual(await notesOf(line.poLineId), ['first', 'second'])
  })
})
