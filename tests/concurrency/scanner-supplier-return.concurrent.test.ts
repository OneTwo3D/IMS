import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * A SCANNER RETURN TO THE SUPPLIER AT THE SAME TIME AS OTHER WRITES (lib/mobile/supplier-returns.ts). Real Postgres, the real
 * locks: each race is forced by holding the row the writers meet on until both wait, so the second reads what the first left.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

test('a supplier return at the same time as other writes', SKIP, async (t) => {
  const { loadEnv } = await import('./po-landed-fixtures')
  loadEnv()
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse, mkProduct, qtyAt } = fx
  const returns = await import('../../app/api/mobile/v1/supplier-returns/route')
  const moves = await import('../../app/api/mobile/v1/moves/route')
  const actions = await import('../../app/actions/purchase-orders')
  const { runAsMobilePrincipal } = await import('@/lib/mobile/principal')

  const previousGoodsIn = await db.setting.findUnique({ where: { key: 'goods_in_warehouse_id' } })
  const poIds: string[] = []
  const supplier = await db.supplier.create({ data: { name: `${run} supplier`, currency: 'GBP' } })
  t.after(async () => {
    const products = (await db.product.findMany({ where: { sku: { startsWith: run } }, select: { id: true } })).map((p) => p.id)
    const byProduct = { productId: { in: products } }
    const byPo = { poId: { in: poIds } }
    const movements = (await db.stockMovement.findMany({ where: byProduct, select: { id: true } })).map((m) => m.id)
    const returnIds = (await db.purchaseReturn.findMany({ where: byPo, select: { id: true } })).map((r) => r.id)
    const entityIds = [...poIds, ...products, ...movements, ...returnIds]
    await db.activityLog.deleteMany({ where: { entityId: { in: entityIds } } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: entityIds } } })
    await db.grirSubledgerMovement.deleteMany({ where: byPo })
    await db.transitSubledgerMovement.deleteMany({ where: { sourceRef: { in: entityIds } } })
    await db.costLayerSourceLine.deleteMany({ where: { costLayer: byProduct } })
    await db.cogsEntry.deleteMany({ where: { costLayer: byProduct } })
    const transfers = (await db.stockTransfer.findMany({ where: { lines: { some: byProduct } }, select: { id: true } })).map((x) => x.id)
    await db.costLayer.deleteMany({ where: byProduct })
    await db.stockTransferLine.deleteMany({ where: { transferId: { in: transfers } } })
    await db.stockTransfer.deleteMany({ where: { id: { in: transfers } } })
    await db.stockMovement.deleteMany({ where: byProduct })
    await db.purchaseReturnLine.deleteMany({ where: { returnId: { in: returnIds } } })
    await db.purchaseReturn.deleteMany({ where: byPo })
    await db.purchaseReceiptLine.deleteMany({ where: { poLine: byPo } })
    await db.purchaseReceipt.deleteMany({ where: byPo })
    await db.purchaseOrderLine.deleteMany({ where: byPo })
    await db.purchaseOrder.deleteMany({ where: { id: { in: poIds } } })
    await db.supplier.deleteMany({ where: { id: supplier.id } })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { id: { in: products } } })
    await db.warehouse.deleteMany({ where: { code: { startsWith: run } } })
    await db.setting.deleteMany({ where: { key: 'goods_in_warehouse_id' } })
    if (previousGoodsIn) await db.setting.create({ data: { key: previousGoodsIn.key, value: previousGoodsIn.value } })
    await fx.restore()
  })

  const device = await mkDevice({ requirePin: false })
  const admin = { user: { id: device.user.id, email: device.user.email, name: 'x', role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true } } as never
  const asIms = <T,>(fn: () => Promise<T>) => runAsMobilePrincipal(admin, fn)
  const gic = await mkWarehouse('gic')
  await db.setting.upsert({ where: { key: 'goods_in_warehouse_id' }, create: { key: 'goods_in_warehouse_id', value: gic.id }, update: { value: gic.id } })

  let serial = 0
  /** An order of 10 with `got` received into goods-in. */
  async function seed(got = 4) {
    serial += 1
    const product = await mkProduct(`p${serial}`)
    const po = await db.purchaseOrder.create({
      data: {
        reference: `${run}-PO${serial}`, supplierId: supplier.id, currency: 'GBP', fxRateToBase: 1, status: 'PO_SENT',
        subtotalForeign: 20, subtotalBase: 20, totalForeign: 20, totalBase: 20, destinationWarehouseId: gic.id,
        lines: { create: [{ productId: product.id, qty: 10, sortOrder: 0, unitCostForeign: 2, unitCostBase: 2, landedUnitCostBase: 2, totalForeign: 20, totalBase: 20 }] },
      },
      include: { lines: true },
    })
    poIds.push(po.id)
    const seeded = { poId: po.id, productId: product.id, lineId: po.lines[0]!.id }
    const received = await receive(seeded, got)
    assert.equal(received.success, true, received.error)
    return seeded
  }
  type Po = { poId: string; productId: string; lineId: string }
  const receive = (po: Po, qty: number) => asIms(() => actions.receivePurchaseOrder(po.poId, [{ poLineId: po.lineId, qtyReceived: qty, warehouseId: gic.id }]))
  const post = (po: Po, qty: number, requestId: string = randomUUID()) =>
    call(returns.POST, device.token, { body: { requestId, poLineId: po.lineId, warehouseId: gic.id, qty, outcome: 'CREDIT', reasonId: 'srr_damaged' } })
  const pageReturn = (po: Po, qty: number) =>
    asIms(() => actions.returnPurchaseOrder(po.poId, [{ poLineId: po.lineId, qtyReturned: qty, warehouseId: gic.id }], 'faulty', undefined, randomUUID()))
  const state = async (po: Po) => {
    const line = await db.purchaseOrderLine.findUniqueOrThrow({ where: { id: po.lineId } })
    return [Number(line.qtyReceived), Number(line.qtyReturned), await qtyAt(po.productId, gic.id), await db.purchaseReturn.count({ where: { poId: po.poId } })]
  }
  const error = (res: { status: number; body: { error?: { code: string } } }) => [res.status, res.body.error?.code]

  /** Holds a row (and applies `change` to it, committed on release) until release(). */
  async function hold(change: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>) {
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    let locked: () => void = () => {}
    const taken = new Promise<void>((resolve) => { locked = resolve })
    const done = db.$transaction(async (tx) => {
      await change(tx)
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
  const holdOrder = (id: string) => hold((tx) => tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${id} FOR UPDATE`)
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

  await t.test('two returns of the last units: one is booked', async () => {
    const po = await seed(4)
    const [a, b] = await race(po.poId, () => post(po, 3), () => post(po, 3))
    assert.equal(a.status, 200, JSON.stringify(a.body))
    assert.deepEqual(error(b), [422, 'refused'], JSON.stringify(b.body))
    assert.deepEqual(await state(po), [4, 3, 1, 1])
  })

  await t.test('one requestId twice at once: both are told the one return', async () => {
    const po = await seed(4)
    const requestId = randomUUID()
    const [a, b] = await race(po.poId, () => post(po, 3, requestId), () => post(po, 3, requestId))
    assert.deepEqual([a.status, b.status], [200, 200], JSON.stringify([a.body, b.body]))
    assert.deepEqual(a.body, b.body)
    assert.deepEqual(await state(po), [4, 3, 1, 1])
  })

  await t.test('one requestId for a return and a move at once: one of them is a conflict', async () => {
    const po = await seed(4)
    const shelf = await mkWarehouse(`shelf${serial}`)
    const requestId = randomUUID()
    const move = () => call(moves.POST, device.token, { body: { requestId, productId: po.productId, qty: 1, fromWarehouseId: gic.id, toWarehouseId: shelf.id } })
    const release = await hold((tx) => tx.$queryRaw`SELECT id FROM stock_levels WHERE "productId" = ${po.productId} AND "warehouseId" = ${gic.id} FOR UPDATE`)
    const first = post(po, 1, requestId)
    await waiting(1)
    const second = move()
    await waiting(2)
    await release()
    const [returned, moved] = [await first, await second]
    assert.equal(returned.status, 200, JSON.stringify(returned.body))
    assert.deepEqual(error(moved), [409, 'conflict'], JSON.stringify(moved.body))
    assert.deepEqual(await state(po), [4, 1, 3, 1])
  })

  await t.test('a reservation first: the return does not take reserved stock', async () => {
    const po = await seed(4)
    // What a reserver does: the stock row, locked and changed.
    const release = await hold((tx) => tx.stockLevel.update({ where: { productId_warehouseId: { productId: po.productId, warehouseId: gic.id } }, data: { reservedQty: 2 } }))
    const pending = post(po, 3)
    await waiting(1)
    await release()
    const res = await pending
    assert.deepEqual(error(res), [422, 'refused'], JSON.stringify(res.body))
    assert.deepEqual(await state(po), [4, 0, 4, 0])
  })

  await t.test('a receipt first: what it brought can be returned with the rest', async () => {
    const po = await seed(4)
    const [received, returned] = await race(po.poId, () => receive(po, 2), () => post(po, 6))
    assert.equal(received.success, true, received.error)
    assert.equal(returned.status, 200, JSON.stringify(returned.body))
    assert.deepEqual(await state(po), [6, 6, 0, 1])
  })

  await t.test('a return first: a receipt behind it is booked on top', async () => {
    const po = await seed(4)
    const [returned, received] = await race(po.poId, () => post(po, 4), () => receive(po, 2))
    assert.equal(returned.status, 200, JSON.stringify(returned.body))
    assert.equal(received.success, true, received.error)
    assert.deepEqual(await state(po), [6, 4, 2, 1])
  })

  await t.test('the page returns first: the scanner does not return the same units', async () => {
    const po = await seed(4)
    const [page, scanner] = await race(po.poId, () => pageReturn(po, 3), () => post(po, 3))
    assert.equal(page.success, true, page.error)
    assert.deepEqual(error(scanner), [422, 'refused'], JSON.stringify(scanner.body))
    assert.deepEqual(await state(po), [4, 3, 1, 1])
  })

  await t.test('the scanner returns first: the page does not return the same units', async () => {
    const po = await seed(4)
    const [scanner, page] = await race(po.poId, () => post(po, 3), () => pageReturn(po, 3))
    assert.equal(scanner.status, 200, JSON.stringify(scanner.body))
    assert.equal(page.success, false)
    assert.deepEqual(await state(po), [4, 3, 1, 1])
  })
})
