import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test from 'node:test'

/**
 * TWO PEOPLE MARKING THE SAME SUPPLIER RETURNS AT ONCE (lib/domain/purchasing/supplier-return-shipping.ts). Real Postgres: both
 * are held behind a row lock until both wait, so the second decides against what the first committed.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

test('two people marking supplier returns as shipped', SKIP, async (t) => {
  const { loadEnv } = await import('./po-landed-fixtures')
  loadEnv()
  const { db } = await import('@/lib/db')
  const { changeSupplierReturnShipping } = await import('@/lib/domain/purchasing/supplier-return-shipping')
  const run = `SRS-${process.pid}-${Date.now().toString(36)}`
  const supplier = await db.supplier.create({ data: { name: `${run} supplier`, currency: 'GBP' } })
  const po = await db.purchaseOrder.create({
    data: {
      reference: `${run}-PO`, supplierId: supplier.id, currency: 'GBP', fxRateToBase: 1, status: 'PO_SENT',
      subtotalForeign: 0, subtotalBase: 0, totalForeign: 0, totalBase: 0,
    },
  })
  t.after(async () => {
    await db.purchaseReturn.deleteMany({ where: { poId: po.id } })
    await db.purchaseOrder.deleteMany({ where: { id: po.id } })
    await db.supplier.deleteMany({ where: { id: supplier.id } })
  })
  let serial = 0
  const waitingReturn = async () => (await db.purchaseReturn.create({ data: { id: `${run}-${++serial}`, poId: po.id, state: 'AWAITING_SHIPMENT' } })).id

  /** Starts both behind the row lock of `held`, then lets them through. */
  async function race(held: string, first: () => Promise<unknown>, second: () => Promise<unknown>) {
    let release: () => void = () => {}
    const released = new Promise<void>((resolve) => { release = resolve })
    let locked: () => void = () => {}
    const taken = new Promise<void>((resolve) => { locked = resolve })
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM purchase_returns WHERE id = ${held} FOR UPDATE`
      locked()
      await released
    }, { timeout: 30_000 })
    await taken
    const waiting = async (n: number) => {
      for (let i = 0; i < 160; i++) {
        const rows = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
        if (Number(rows[0]!.n) >= n) return
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      assert.fail(`never saw ${n} waiting backends`)
    }
    try {
      const a = first()
      a.catch(() => {})
      await waiting(1)
      const b = second()
      b.catch(() => {})
      await waiting(2)
      release()
      return await Promise.allSettled([a, b])
    } finally {
      release()
      await holder
    }
  }
  const ship = (ids: string[], userId: string, trackingNumber: string) => () =>
    changeSupplierReturnShipping(ids, { kind: 'ship', userId, details: { trackingNumber } })
  const stored = async (id: string) => {
    const row = await db.purchaseReturn.findUniqueOrThrow({ where: { id } })
    return [row.state, row.shippedById, row.trackingNumber]
  }

  await t.test('the same return: one marks it, the other is refused', async () => {
    const id = await waitingReturn()
    const [a, b] = await race(id, ship([id], 'u1', 'T1'), ship([id], 'u2', 'T2'))
    assert.equal(a.status, 'fulfilled')
    assert.equal(b.status, 'rejected')
    assert.match(String((b as PromiseRejectedResult).reason), /not waiting to be shipped/)
    assert.deepEqual(await stored(id), ['SHIPPED', 'u1', 'T1'])
  })

  await t.test('overlapping selections: the second is refused as a whole', async () => {
    const x = await waitingReturn()
    const shared = await waitingReturn()
    const y = await waitingReturn()
    const [a, b] = await race(shared, ship([shared, x], 'u1', 'T1'), ship([y, shared], 'u2', 'T2'))
    assert.equal(a.status, 'fulfilled')
    assert.equal(b.status, 'rejected')
    assert.deepEqual(await stored(x), ['SHIPPED', 'u1', 'T1'])
    assert.deepEqual(await stored(shared), ['SHIPPED', 'u1', 'T1'])
    assert.deepEqual(await stored(y), ['AWAITING_SHIPMENT', null, null])
  })
})
