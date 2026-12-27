import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { shortClosingFixtures, type ShortOrder } from '../helpers/po-short-closing-fixtures'

/**
 * SCANNERS CLOSING MISSING UNITS AT THE SAME TIME AS OTHER WRITES, on real Postgres with the real locks: two scanners on the same units,
 * one requestId twice, and a scanner receipt. Each race is forced by holding the order's row until both wait. The service's other races
 * are po-line-short-closing.concurrent.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

test('scanners closing missing units at the same time as other writes', SKIP, async (t) => {
  const { loadEnv } = await import('./po-landed-fixtures')
  loadEnv()
  const f = await shortClosingFixtures()
  const { db } = f
  t.after(async () => { await f.cleanup() })
  const { call, mkDevice, signIn } = f.mobile
  const short = await import('../../app/api/mobile/v1/pos/lines/[poLineId]/short/route')
  const receive = await import('../../app/api/mobile/v1/pos/[id]/receive/route')

  const scanner = async () => {
    const device = await mkDevice({ role: 'ADMIN' })
    await signIn(device.deviceId, device.user.id)
    return device
  }
  const first = await scanner()
  const second = await scanner()

  /** Until `n` backends wait for a lock. */
  async function waiting(n: number) {
    for (let i = 0; i < 400; i++) {
      const rows = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
      if (Number(rows[0]!.n) >= n) return
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.fail(`never saw ${n} waiting backends`)
  }
  /** Starts `a`, then `b`, both behind the order's row lock, and lets them through in that order. */
  async function race<A, B>(po: ShortOrder, a: () => Promise<A>, b: () => Promise<B>): Promise<[A, B]> {
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    let locked: () => void = () => {}
    const taken = new Promise<void>((resolve) => { locked = resolve })
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${po.id} FOR UPDATE`
      locked()
      await held
    }, { timeout: 30_000 })
    await taken
    let ra: Promise<A> | undefined
    let rb: Promise<B> | undefined
    try {
      ra = a()
      await waiting(1)
      rb = b()
      await waiting(2)
    } finally {
      release()
      await holder
    }
    return [await ra!, await rb!]
  }

  async function seed(received = 8) {
    const po = await f.mkOrder()
    await f.receive(po, received)
    await f.bill(po, 10)
    return po
  }
  const close = (po: ShortOrder, token: string, qty = 2, requestId: string = randomUUID(), qtyMissing = 2, resolution = 'WRITTEN_OFF') =>
    call(short.POST, token, { body: { requestId, qty, qtyMissing, resolution }, params: { poLineId: po.lineId } })
  const take = (po: ShortOrder) => call(receive.POST, first.token, { body: { requestId: randomUUID(), lines: [{ poLineId: po.lineId, qty: 2 }] }, params: { id: po.id } })
  const count = (po: ShortOrder) => db.purchaseOrderLineShortClosing.count({ where: { poLineId: po.lineId } })

  await t.test('two scanners on the same units: one closes them, the other is told', async () => {
    for (const qty of [2, 1.5]) {
      const po = await seed()
      const [a, b] = await race(po, () => close(po, first.token, qty), () => close(po, second.token, qty))
      assert.equal(a.status, 200, JSON.stringify(a.body))
      // All of it closed: the order is received by then. A part: fewer are missing than the second asked for.
      assert.deepEqual([b.status, b.body.error?.code], qty === 2 ? [422, 'refused'] : [409, 'changed'], JSON.stringify(b.body))
      assert.equal(await count(po), 1)
      assert.equal((await f.journals(po)).length, 1)
      assert.equal((await f.lineFacts(po)).closed, qty)
    }
  })

  await t.test('two scanners closing the same 2 of 4 missing at once: closed once', async () => {
    for (const resolution of ['WRITTEN_OFF', 'SUPPLIER_REFUND']) {
      const po = await seed(6)
      const [a, b] = await race(po, () => close(po, first.token, 2, randomUUID(), 4, resolution), () => close(po, second.token, 2, randomUUID(), 4, resolution))
      assert.equal(a.status, 200, JSON.stringify(a.body))
      assert.deepEqual([b.status, b.body.error?.code], [409, 'changed'], JSON.stringify(b.body))
      assert.deepEqual([await count(po), (await f.journals(po)).length, (await f.drafts(po)).length], resolution === 'WRITTEN_OFF' ? [1, 1, 0] : [1, 0, 1], resolution)
      assert.equal((await f.lineFacts(po)).closed, 2)
    }
  })

  await t.test('one requestId twice at once: both get the same answer, closed once', async () => {
    const po = await seed()
    const requestId = randomUUID()
    const [a, b] = await race(po, () => close(po, first.token, 1, requestId), () => close(po, first.token, 1, requestId))
    assert.deepEqual([a.status, b.status], [200, 200], JSON.stringify([a.body, b.body]))
    assert.deepEqual(a.body, b.body)
    assert.equal(await count(po), 1)
    assert.equal((await f.journals(po)).length, 1)
  })

  for (const order of ['closing', 'receipt'] as const) {
    await t.test(`closing against a scanner receipt of the same units, ${order} first: one of them wins`, async () => {
      const po = await seed()
      const [a, b] = order === 'closing'
        ? await race(po, () => close(po, second.token), () => take(po))
        : await race(po, () => take(po), () => close(po, second.token))
      assert.equal(a.status, 200, JSON.stringify(a.body))
      assert.equal(b.status, 422, JSON.stringify(b.body))
      const line = await f.lineFacts(po)
      assert.deepEqual([line.received, line.closed], order === 'closing' ? [8, 2] : [10, 0])
      assert.deepEqual([await f.sit(po), await f.grir(po)], [0, 0])
    })
  }
})
