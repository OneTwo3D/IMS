import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * A SUPPLIER REPLACEMENT AT THE SAME TIME AS OTHER WRITES: the return, the receipt of the replacement and Close, on real Postgres
 * with the real locks. Each race is forced by holding the order's row until both writers wait, so the second reads what the first
 * left. The arithmetic itself is tests/db/supplier-replacement.test.ts.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

test('a supplier replacement at the same time as other writes', SKIP, async (t) => {
  const { loadEnv } = await import('./po-landed-fixtures')
  loadEnv()
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures')
  const fx = await mobileFixtures()
  const { db, run, mkDevice, mkWarehouse, mkProduct, qtyAt } = fx
  const actions = await import('../../app/actions/purchase-orders')
  const { runAsMobilePrincipal } = await import('@/lib/mobile/principal')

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
    const logs = await db.accountingSyncLog.findMany({ where: { referenceId: { in: entityIds } }, select: { id: true } })
    for (const log of logs) await db.integrationOutbox.deleteMany({ where: { idempotencyKey: { contains: log.id } } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: entityIds } } })
    await db.grirSubledgerMovement.deleteMany({ where: byPo })
    await db.transitSubledgerMovement.deleteMany({ where: { sourceRef: { in: entityIds } } })
    await db.cogsEntry.deleteMany({ where: { costLayer: byProduct } })
    await db.costLayer.deleteMany({ where: byProduct })
    await db.stockMovement.deleteMany({ where: byProduct })
    await db.purchaseReturnReplacementValue.deleteMany({ where: { poLine: byPo } })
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
    await fx.restore()
  })

  const device = await mkDevice({ requirePin: false })
  const admin = { user: { id: device.user.id, email: device.user.email, name: 'x', role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true } } as never
  const asIms = <T,>(fn: () => Promise<T>) => runAsMobilePrincipal(admin, fn)
  const gic = await mkWarehouse('gic')

  let serial = 0
  type Po = { poId: string; productId: string; lineId: string }
  const receive = (po: Po, qty: number, token?: string) => asIms(() => actions.receivePurchaseOrder(
    po.poId, [{ poLineId: po.lineId, qtyReceived: qty, warehouseId: gic.id }], undefined,
    token ? { idempotencyToken: token, bindTokenToPayload: true } : undefined,
  ))
  const giveBack = (po: Po, qty: number) => asIms(() => actions.returnPurchaseOrder(
    po.poId, [{ poLineId: po.lineId, qtyReturned: qty, warehouseId: gic.id }], 'faulty', undefined, randomUUID(), 'REPLACEMENT',
  ))
  const close = (po: Po) => asIms(() => actions.advancePoStatus(po.poId, 'CLOSED'))

  /** An order of 10 at 2.00 with `got` received, and `away` of those returned for replacement. */
  async function seed(got: number, away = 0): Promise<Po> {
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
    if (away) {
      const returned = await giveBack(seeded, away)
      assert.equal(returned.success, true, returned.error)
    }
    return seeded
  }

  /** [received, reopened, replaced, on hand], with the rows and the layers agreeing with the line. */
  async function state(po: Po) {
    const line = await db.purchaseOrderLine.findUniqueOrThrow({ where: { id: po.lineId } })
    const rows = await db.purchaseReturnReplacementValue.findMany({ where: { poLineId: po.lineId } })
    const layers = await db.costLayer.findMany({ where: { productId: po.productId } })
    const onHand = await qtyAt(po.productId, gic.id)
    assert.equal(rows.reduce((sum, row) => sum + Number(row.qtyReplaced), 0), Number(line.qtyReplaced), 'rows against the line')
    assert.equal(layers.filter((l) => l.replacementValueId).reduce((sum, l) => sum + Number(l.receivedQty), 0), Number(line.qtyReplaced), 'replacement layers against the line')
    assert.equal(layers.reduce((sum, l) => sum + Number(l.remainingQty), 0), onHand, 'layers against stock')
    return [Number(line.qtyReceived), Number(line.qtyReopened), Number(line.qtyReplaced), onHand]
  }
  const status = async (po: Po) => (await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.poId } })).status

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
  async function race<A, B>(po: Po, first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    let locked: () => void = () => {}
    const taken = new Promise<void>((resolve) => { locked = resolve })
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${po.poId} FOR UPDATE`
      locked()
      await held
    }, { timeout: 30_000 })
    await taken
    let a: Promise<A>
    let b: Promise<B>
    try {
      a = first()
      await waiting(1)
      b = second()
      await waiting(2)
    } finally {
      release()
      await holder
    }
    return [await a, await b]
  }

  await t.test('two receipts of the last awaited unit: one is booked', async () => {
    const po = await seed(10, 1)
    const [a, b] = await race(po, () => receive(po, 1), () => receive(po, 1))
    assert.deepEqual([a.success, b.success], [true, false], `${a.error} / ${b.error}`)
    assert.deepEqual(await state(po), [11, 1, 1, 10])
    assert.equal(await status(po), 'RECEIVED')
  })

  await t.test('the same replacement receipt sent twice at once books once', async () => {
    const po = await seed(10, 2)
    const token = randomUUID()
    const [a, b] = await race(po, () => receive(po, 1, token), () => receive(po, 1, token))
    assert.deepEqual([a.success, b.success], [true, true], `${a.error} / ${b.error}`)
    assert.deepEqual(await state(po), [11, 2, 1, 9])
  })

  for (const order of ['return', 'receipt'] as const) {
    await t.test(`a replacement return against an ordinary receipt, ${order} first: the receipt is of ordered units, the replacements stay awaited`, async () => {
      const po = await seed(4)
      const [a, b] = order === 'return'
        ? await race(po, () => giveBack(po, 3), () => receive(po, 6))
        : await race(po, () => receive(po, 6), () => giveBack(po, 3))
      assert.deepEqual([a.success, b.success], [true, true], `${a.error} / ${b.error}`)
      assert.deepEqual(await state(po), [10, 3, 0, 7])
      assert.equal(await status(po), 'PARTIALLY_RECEIVED')
    })
  }

  await t.test('a second replacement return ahead of the receipt of the first: the oldest return is filled', async () => {
    const po = await seed(10, 1)
    const [returned, received] = await race(po, () => giveBack(po, 2), () => receive(po, 1))
    assert.deepEqual([returned.success, received.success], [true, true], `${returned.error} / ${received.error}`)
    assert.deepEqual(await state(po), [11, 3, 1, 8])
    const rows = await db.purchaseReturnReplacementValue.findMany({ where: { poLineId: po.lineId }, orderBy: { createdAt: 'asc' } })
    assert.deepEqual(rows.map((row) => Number(row.qtyReplaced)), [1, 0])
  })

  await t.test('a replacement return first, then close: the close is refused', async () => {
    const po = await seed(4)
    const [returned, closed] = await race(po, () => giveBack(po, 2), () => close(po))
    assert.deepEqual([returned.success, closed.success], [true, false], `${returned.error} / ${closed.error}`)
    assert.match(closed.error ?? '', /awaiting replacement/)
    assert.deepEqual(await state(po), [4, 2, 0, 2])
    assert.equal(await status(po), 'PARTIALLY_RECEIVED')
  })

  await t.test('close first, then the replacement return: the return is refused', async () => {
    const po = await seed(4)
    const [closed, returned] = await race(po, () => close(po), () => giveBack(po, 2))
    assert.deepEqual([closed.success, returned.success], [true, false], `${closed.error} / ${returned.error}`)
    assert.deepEqual(await state(po), [4, 0, 0, 4])
    assert.equal(await status(po), 'CLOSED')
  })

  // ── "Supplier will credit instead" against a receipt, a close and itself ──
  const ROUNDS = 10
  const convert = async (po: Po, units: number) => {
    const row = await db.purchaseReturn.findFirstOrThrow({ where: { poId: po.poId } })
    return () => asIms(() => actions.convertReplacementToCredit(po.poId, row.id, randomUUID(), units))
  }
  const cancelled = async (po: Po) => (await db.purchaseReturnReplacementValue.findMany({ where: { poLineId: po.lineId } }))
    .reduce((sum, row) => sum + Number(row.qtyCancelled), 0)

  await t.test(`credit instead first, then the receipt of a replacement, ${ROUNDS} rounds: the receipt is refused`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const po = await seed(10, 3)
      const [converted, received] = await race(po, await convert(po, 3), () => receive(po, 1))
      assert.deepEqual([converted.success, received.success], [true, false], `${converted.error} / ${received.error}`)
      assert.deepEqual(await state(po), [10, 0, 0, 7])
      assert.equal(await cancelled(po), 3)
      assert.equal(await status(po), 'PARTIALLY_RETURNED')
    }
  })

  await t.test(`the receipt first, then credit instead, ${ROUNDS} rounds: the stale number is refused and nothing is credited`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const po = await seed(10, 3)
      const [received, converted] = await race(po, () => receive(po, 1), await convert(po, 3))
      assert.deepEqual([received.success, converted.success], [true, false], `${received.error} / ${converted.error}`)
      assert.match(String(converted.error), /2 units of this return are awaited/)
      assert.equal(await cancelled(po), 0)
      assert.equal((await (await convert(po, 2))()).success, true)
      assert.deepEqual(await state(po), [11, 1, 1, 8])
      assert.equal(await cancelled(po), 2)
    }
  })

  await t.test(`credit instead first, then close, ${ROUNDS} rounds: both succeed`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const po = await seed(4, 2)
      const [converted, closed] = await race(po, await convert(po, 2), () => close(po))
      assert.deepEqual([converted.success, closed.success], [true, true], `${converted.error} / ${closed.error}`)
      assert.equal(await status(po), 'CLOSED')
      assert.equal(await cancelled(po), 2)
    }
  })

  await t.test(`close first, then credit instead, ${ROUNDS} rounds: the close is refused and the conversion books`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const po = await seed(4, 2)
      const [closed, converted] = await race(po, () => close(po), await convert(po, 2))
      assert.deepEqual([closed.success, converted.success], [false, true], `${closed.error} / ${converted.error}`)
      assert.equal(await status(po), 'PARTIALLY_RECEIVED')
      assert.equal(await cancelled(po), 2)
    }
  })

  await t.test(`a double click, ${ROUNDS} rounds: one conversion`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const po = await seed(10, 2)
      const click = await convert(po, 2)
      const [a, b] = await race(po, click, click)
      assert.deepEqual([a.success, b.success], [true, true], `${a.error} / ${b.error}`)
      assert.deepEqual(await state(po), [10, 0, 0, 8])
      assert.equal(await cancelled(po), 2)
      assert.equal(await db.activityLog.count({ where: { entityId: po.poId, action: 'replacement_converted_to_credit' } }), 1)
    }
  })
})
