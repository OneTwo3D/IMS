/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { loadEnv } from './po-landed-fixtures'

/**
 * A TRANSFER RECEIVED BY THE PAGE AND BY THE SCANNER AT ONCE (lib/mobile/transfers.ts). Real Postgres, the real locks: each race
 * is forced by holding the transfer row until both writers wait for it, so the second one books on what the first one left.
 *
 *   1. page first: the scanner, asking for more than is left by then, is refused and books nothing
 *   2. scanner first: the page cuts its figure down to what is left and says so
 *   3. page completes the transfer while the scanner waits: refused
 *   4. one requestId twice at once: both succeed, booked once
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

test('a transfer received by the page and the scanner at once', SKIP, async (t) => {
  loadEnv()
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse, mkProduct, qtyAt } = fx
  const receive = await import('../../app/api/mobile/v1/transfers/[id]/receive/route')
  const actions = await import('../../app/actions/transfers')
  const { runAsMobilePrincipal } = await import('@/lib/mobile/principal')

  const transferIds: string[] = []
  t.after(async () => {
    const products = (await db.product.findMany({ where: { sku: { startsWith: run } }, select: { id: true } })).map((p) => p.id)
    const byProduct = { productId: { in: products } }
    await db.activityLog.deleteMany({ where: { entityId: { in: transferIds } } })
    await db.costLayerSourceLine.deleteMany({ where: { costLayer: byProduct } })
    await db.costLayer.deleteMany({ where: byProduct })
    await db.stockMovement.deleteMany({ where: byProduct })
    await db.stockTransferLine.deleteMany({ where: { transferId: { in: transferIds } } })
    await db.stockTransfer.deleteMany({ where: { id: { in: transferIds } } })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { id: { in: products } } })
    await db.warehouse.deleteMany({ where: { code: { startsWith: run } } })
    await fx.restore()
  })

  const device = await mkDevice({ requirePin: false })
  const admin = { user: { id: device.user.id, email: device.user.email, name: 'x', role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true } } as never
  const asIms = <T,>(fn: () => Promise<T>) => runAsMobilePrincipal(admin, fn)
  const from = await mkWarehouse('from')
  const to = await mkWarehouse('to')

  let serial = 0
  async function seed(qty = 10) {
    const product = await mkProduct(`p${++serial}`, { warehouseId: from.id, qty })
    const created = await asIms(() => actions.createTransfer(from.id, to.id, [{ productId: product.id, sku: product.sku, productName: product.name, qty }]))
    assert.equal(created.success, true, created.message)
    const id = created.transfer!.id
    transferIds.push(id)
    assert.equal((await asIms(() => actions.dispatchTransfer(id))).success, true)
    return { id, lineId: created.transfer!.lines[0]!.id, productId: product.id }
  }
  const scan = (id: string, lineId: string, qty: number, requestId: string = randomUUID()) =>
    call(receive.POST, device.token, { body: { requestId, lines: [{ lineId, qty }] }, params: { id } })
  const page = (id: string, lineId: string, qty: number) => asIms(() => actions.receiveTransferPartial(id, [{ lineId, qty }], randomUUID()))

  /** Holds the transfer row until release(). */
  async function holdTransfer(id: string) {
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    let locked: () => void = () => {}
    const taken = new Promise<void>((resolve) => { locked = resolve })
    const done = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM stock_transfers WHERE id = ${id} FOR UPDATE`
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
  /** Starts `first`, then `second`, both behind the transfer's row lock, and lets them through in that order. */
  async function race<A, B>(id: string, first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
    const release = await holdTransfer(id)
    const a = first()
    await waiting(1)
    const b = second()
    await waiting(2)
    await release()
    return [await a, await b]
  }
  const booked = async (trf: { id: string; lineId: string; productId: string }) => ({
    received: Number((await db.stockTransferLine.findUniqueOrThrow({ where: { id: trf.lineId } })).qtyReceived),
    onHand: await qtyAt(trf.productId, to.id),
    movements: await db.stockMovement.count({ where: { referenceId: trf.id, type: 'TRANSFER_IN' } }),
    status: (await db.stockTransfer.findUniqueOrThrow({ where: { id: trf.id } })).status,
  })

  await t.test('page first, scanner asks for more than is left: refused, nothing booked by it', async () => {
    const trf = await seed()
    const [paged, scanned] = await race(trf.id, () => page(trf.id, trf.lineId, 6), () => scan(trf.id, trf.lineId, 6))
    assert.equal(paged.success, true, paged.message)
    assert.deepEqual([scanned.status, scanned.body.error?.code], [422, 'refused'], JSON.stringify(scanned.body))
    assert.match(scanned.body.error.message, /6 entered, 4 still outstanding/)
    assert.deepEqual(await booked(trf), { received: 6, onHand: 6, movements: 1, status: 'IN_TRANSIT' })
  })

  await t.test('scanner first: the page takes what is left and says so', async () => {
    const trf = await seed()
    const [scanned, paged] = await race(trf.id, () => scan(trf.id, trf.lineId, 6), () => page(trf.id, trf.lineId, 6))
    assert.equal(scanned.status, 200, JSON.stringify(scanned.body))
    assert.equal(paged.success, true, paged.message)
    assert.match(paged.message ?? '', /6 entered, 4 still outstanding/)
    assert.deepEqual(await booked(trf), { received: 10, onHand: 10, movements: 2, status: 'RECEIVED' })
  })

  await t.test('page completes the transfer while the scanner waits: refused', async () => {
    const trf = await seed()
    const [paged, scanned] = await race(trf.id, () => page(trf.id, trf.lineId, 10), () => scan(trf.id, trf.lineId, 1))
    assert.equal(paged.success, true, paged.message)
    assert.deepEqual([scanned.status, scanned.body.error?.code], [422, 'refused'], JSON.stringify(scanned.body))
    assert.deepEqual(await booked(trf), { received: 10, onHand: 10, movements: 1, status: 'RECEIVED' })
  })

  await t.test('one requestId twice at once: both succeed, booked once', async () => {
    const trf = await seed()
    const requestId = randomUUID()
    // The second waits for the first one's claim on the id, not for the transfer.
    const [a, b] = await race(trf.id, () => scan(trf.id, trf.lineId, 10, requestId), () => scan(trf.id, trf.lineId, 10, requestId))
    for (const res of [a, b]) assert.deepEqual([res.status, res.body], [200, { requestId, complete: true }])
    assert.deepEqual(await booked(trf), { received: 10, onHand: 10, movements: 1, status: 'RECEIVED' })
    assert.equal(await db.activityLog.count({ where: { entityId: trf.id, action: 'received' } }), 1)
  })
})
