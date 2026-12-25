import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * Return cases against a real Postgres: the retry key and the last unit under the order lock, case numbers, the split at
 * approval, and that nothing but the return case tables is written. Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */
test('return cases', { skip: process.env.RUN_DB_CONCURRENCY_TESTS !== '1' }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })

  const [{ db }, service, { customerReturnCases }, { readReturnableLines }, { eraseOrdersPersonalDataInTx }, { RETURN_CASES_SWITCH_KEY }] = await Promise.all([
    import('@/lib/db'),
    import('@/lib/domain/returns/service'),
    import('@/lib/domain/returns/customer-view'),
    import('@/lib/domain/returns/availability'),
    import('@/lib/domain/erasure/erase-personal-data'),
    import('@/lib/domain/returns/switch'),
  ])

  const suffix = randomUUID().slice(0, 8)
  const orderIds: string[] = []
  const productIds: string[] = []
  let warehouseId = ''
  const now = new Date('2027-01-10T12:00:00Z')

  const product = async (sku: string, type: 'SIMPLE' | 'NON_INVENTORY' | 'KIT' = 'SIMPLE') => {
    const row = await db.product.create({ data: { sku: `RC-${sku}-${suffix}`, name: sku, type }, select: { id: true } })
    productIds.push(row.id)
    return row.id
  }

  type LineSpec = { productId?: string | null; qty: number; fee?: boolean }
  const money = (value: number) => String(value)
  const order = async (label: string, lines: LineSpec[], options: { status?: 'PROCESSING' | 'SHIPPED' | 'COMPLETED' | 'DRAFT'; number?: string; taxForeign?: number } = {}) => {
    const total = lines.reduce((sum, line) => sum + line.qty * 10, 0)
    const created = await db.salesOrder.create({
      data: {
        externalOrderNumber: options.number ?? `${label}-${suffix}`,
        status: options.status ?? 'PROCESSING',
        currency: 'GBP',
        subtotalForeign: money(total), totalForeign: money(total), subtotalBase: money(total), totalBase: money(total),
        taxForeign: money(options.taxForeign ?? 0),
      },
      select: { id: true },
    })
    orderIds.push(created.id)
    const lineIds: string[] = []
    for (const [index, line] of lines.entries()) {
      const row = await db.salesOrderLine.create({
        data: {
          orderId: created.id, productId: line.productId ?? null, description: `${label} line ${index}`, qty: money(line.qty),
          unitPriceForeign: '10', unitPriceBase: '10', totalForeign: money(line.qty * 10), totalBase: money(line.qty * 10),
          ...(line.fee ? { externalFeeItemId: 1000 + index, wclcFeeKind: 'duty' } : {}),
        },
        select: { id: true },
      })
      lineIds.push(row.id)
    }
    return { id: created.id, lineIds }
  }
  const ship = async (orderId: string, rows: Array<{ lineId: string; productId: string; qty: number }>) => {
    await db.shipment.create({
      data: { orderId, warehouseId, status: 'SHIPPED', shippedAt: now, lines: { create: rows.map((row) => ({ lineId: row.lineId, productId: row.productId, qty: money(row.qty) })) } },
    })
  }

  const open = (orderId: string, lines: Array<{ salesOrderLineId: string; qty: number; componentProductId?: string }>, extra: Partial<Parameters<typeof service.openReturnCase>[0]> = {}) =>
    service.openReturnCase({ orderId, kind: 'RETURN', idempotencyKey: randomUUID(), lines, ...extra }, 'SUPPORT', now)
  const caseRow = (id: string) => db.returnCase.findUniqueOrThrow({
    where: { id },
    include: { lines: { orderBy: [{ salesOrderLineId: 'asc' }, { requestedQty: 'asc' }] }, events: { orderBy: [{ at: 'asc' }, { id: 'asc' }] }, amounts: true },
  })
  const routes = async (id: string) => (await caseRow(id)).lines.map((line) => `${line.route}:${Number(line.approvedQty)}`).sort()
  const refusedWith = (code: string) => (error: unknown) => (error as { code?: string }).code === code

  /** Every table the service must not touch, row for row. */
  const untouched = async () => JSON.stringify({
    stockLevels: await db.stockLevel.findMany({ orderBy: { id: 'asc' } }),
    movements: await db.stockMovement.count(),
    costLayers: await db.costLayer.count(),
    allocations: await db.orderAllocation.findMany({ orderBy: { id: 'asc' } }),
    refunds: await db.salesOrderRefund.findMany({ orderBy: { id: 'asc' } }),
    refundLines: await db.salesOrderRefundLine.count(),
    syncLog: await db.accountingSyncLog.count(),
    events: await db.accountingEvent.count(),
    cogs: await db.cogsEntry.count(),
    orders: await db.salesOrder.findMany({ where: { id: { in: orderIds } }, orderBy: { id: 'asc' } }),
    orderLines: await db.salesOrderLine.findMany({ where: { orderId: { in: orderIds } }, orderBy: { id: 'asc' } }),
  })

  const before = await db.setting.findUnique({ where: { key: RETURN_CASES_SWITCH_KEY } })
  const setSwitch = (value: string) => db.setting.upsert({ where: { key: RETURN_CASES_SWITCH_KEY }, create: { key: RETURN_CASES_SWITCH_KEY, value }, update: { value } })

  try {
    warehouseId = (await db.warehouse.create({ data: { code: `RC${suffix}`, name: `Return cases ${suffix}` }, select: { id: true } })).id
    const widget = await product('widget')
    const service_ = await product('giftcard', 'NON_INVENTORY')
    const kit = await product('kit', 'KIT')
    const partA = await product('part-a')
    const partB = await product('part-b')
    await db.productComponent.createMany({ data: [{ productId: kit, componentId: partA, qty: '1' }, { productId: kit, componentId: partB, qty: '2' }] })
    await db.stockLevel.create({ data: { productId: widget, warehouseId, quantity: '50', reservedQty: '3' } })

    await t.test('switched off, nothing opens', async () => {
      await setSwitch('false')
      const o = await order('off', [{ productId: widget, qty: 1 }])
      await assert.rejects(open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 1 }]), refusedWith('switched_off'))
      assert.equal(await db.returnCase.count({ where: { orderId: o.id } }), 0)
    })
    await setSwitch('true')

    await t.test('ten equal parallel requests make one case', async () => {
      const o = await order('ten', [{ productId: widget, qty: 10 }])
      const key = randomUUID()
      const results = await Promise.all(Array.from({ length: 10 }, () => open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 1 }], { idempotencyKey: key })))
      assert.equal(new Set(results.map((result) => result.id)).size, 1)
      assert.equal(results.filter((result) => !result.replayed).length, 1)
      assert.equal(await db.returnCase.count({ where: { orderId: o.id } }), 1)
      await assert.rejects(open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 2 }], { idempotencyKey: key }), refusedWith('idempotency_conflict'))
      const other = await order('ten-other', [{ productId: widget, qty: 1 }])
      await assert.rejects(open(other.id, [{ salesOrderLineId: other.lineIds[0]!, qty: 1 }], { idempotencyKey: key }), refusedWith('idempotency_conflict'))
    })

    await t.test('the shop request key: the same request is one case, other content is refused', async () => {
      const o = await order('ext', [{ productId: widget, qty: 3 }])
      const externalRequestKey = `wd-${suffix}`
      const first = await open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 1 }], { kind: 'WITHDRAWAL', externalRequestKey, receivedAt: new Date('2027-01-01T09:00:00Z') })
      const again = await open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 1 }], { kind: 'WITHDRAWAL', externalRequestKey, receivedAt: new Date('2027-01-01T09:00:00Z') })
      assert.deepEqual([again.id, again.replayed], [first.id, true])
      await assert.rejects(open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 2 }], { kind: 'WITHDRAWAL', externalRequestKey }), refusedWith('external_request_conflict'))
      const row = await caseRow(first.id)
      assert.equal(row.windowState, 'UNKNOWN')
      assert.equal(row.receivedAt.toISOString(), '2027-01-01T09:00:00.000Z')
      assert.equal(row.refundDueAt?.toISOString(), '2027-01-15T09:00:00.000Z')
    })

    await t.test('two requests for the last unit: one wins', async () => {
      const o = await order('last', [{ productId: widget, qty: 1 }])
      const results = await Promise.allSettled([
        open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 1 }]),
        open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 1 }]),
      ])
      assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
      assert.ok(refusedWith('not_available')((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason))
    })

    await t.test('opening and approving wait for the order lock and count what its holder wrote', async () => {
      const { lockSalesOrder } = await import('@/lib/domain/sales/allocation-service')
      const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
      /** Hold the order lock, do `write` uncommitted, start `attempt`, then commit. Returns whether it finished early, and how. */
      const whileLocked = async <T>(orderId: string, write: (tx: Parameters<typeof lockSalesOrder>[0]) => Promise<unknown>, attempt: () => Promise<T>) => {
        let release!: () => void
        const gate = new Promise<void>((resolve) => { release = resolve })
        let locked!: () => void
        const ready = new Promise<void>((resolve) => { locked = resolve })
        const holder = db.$transaction(async (tx) => {
          await lockSalesOrder(tx, orderId)
          await write(tx)
          locked()
          await gate
        }, { timeout: 30_000 })
        await ready
        let finished = false
        const outcome = attempt().then((value) => ({ value, error: null as unknown }), (error: unknown) => ({ value: null, error })).finally(() => { finished = true })
        await pause(750)
        const early = finished
        release()
        await holder
        return { early, ...(await outcome) }
      }

      const o = await order('lock', [{ productId: widget, qty: 1 }])
      const refunded = await whileLocked(
        o.id,
        (tx) => tx.salesOrderRefund.create({
          data: { orderId: o.id, totalForeign: '10', totalBase: '10', totalsBasis: 'NET', lines: { create: [{ salesOrderLineId: o.lineIds[0]!, productId: widget, description: 'w', qty: '1', unitPriceBase: '10', totalBase: '10' }] } },
        }),
        () => open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 1 }]),
      )
      assert.equal(refunded.early, false, 'the opening waited for the order lock')
      assert.ok(refusedWith('not_available')(refunded.error), 'the refund committed by the holder took the last unit')

      const p = await order('lock-approve', [{ productId: widget, qty: 1 }])
      const opened = await open(p.id, [{ salesOrderLineId: p.lineIds[0]!, qty: 1 }])
      const approved = await whileLocked(
        p.id,
        (tx) => tx.shipment.create({ data: { orderId: p.id, warehouseId, status: 'SHIPPED', shippedAt: now, lines: { create: [{ lineId: p.lineIds[0]!, productId: widget, qty: '1' }] } } }),
        () => service.approveReturnCase(opened.id, { actorId: null }, now),
      )
      assert.equal(approved.early, false, 'the approval waited for the order lock')
      assert.equal(approved.error, null)
      // The approval saw the dispatch its holder committed: send it back, do not cancel it.
      assert.deepEqual(await routes(opened.id), ['RETURN:1'])
    })

    await t.test('two cases opened at once on one order get different numbers', async () => {
      const o = await order('num', [{ productId: widget, qty: 5 }])
      const results = await Promise.all([1, 2, 3].map(() => open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 1 }])))
      assert.deepEqual(results.map((result) => result.number).sort(), [`RMAnum-${suffix}`, `RMAnum-${suffix}-2`, `RMAnum-${suffix}-3`])
    })

    await t.test('two orders with one shop order number still get different case numbers', async () => {
      const a = await order('twin-a', [{ productId: widget, qty: 1 }], { number: `TWIN-${suffix}` })
      const b = await order('twin-b', [{ productId: widget, qty: 1 }], { number: `TWIN-${suffix}` })
      const results = await Promise.all([a, b].map((o) => open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 1 }])))
      assert.deepEqual(results.map((result) => result.number).sort(), [`RMATWIN-${suffix}`, `RMATWIN-${suffix}-2`])
    })

    await t.test('a part-shipped line splits into cancel and return, and only the case tables change', async () => {
      const o = await order('split', [{ productId: widget, qty: 5 }, { productId: service_, qty: 2 }, { qty: 1, fee: true }])
      await ship(o.id, [{ lineId: o.lineIds[0]!, productId: widget, qty: 4 }])
      await db.orderAllocation.create({ data: { orderId: o.id, lineId: o.lineIds[0]!, productId: widget, warehouseId, qty: '1' } })
      const snapshot = await untouched()

      const opened = await open(o.id, [
        { salesOrderLineId: o.lineIds[0]!, qty: 3 },
        { salesOrderLineId: o.lineIds[1]!, qty: 2 },
        { salesOrderLineId: o.lineIds[2]!, qty: 1 },
      ], { customerNote: 'wrong size', staffNote: 'call first' })
      assert.equal((await caseRow(opened.id)).stage, 'TO_DECIDE')
      const lineRow = (await caseRow(opened.id)).lines.find((line) => line.salesOrderLineId === o.lineIds[0])!
      assert.equal((await service.approveReturnCase(opened.id, { actorId: 'u1', lines: [{ caseLineId: lineRow.id, agreedNet: '10' }] }, now)).stage, 'STOPPING')

      const row = await caseRow(opened.id)
      const of = (lineId: string) => row.lines.filter((line) => line.salesOrderLineId === lineId).map((line) => `${line.route}:${Number(line.requestedQty)}:${Number(line.approvedQty)}`).sort()
      assert.deepEqual(of(o.lineIds[0]!), ['CANCEL:1:1', 'RETURN:2:2'])
      assert.deepEqual(of(o.lineIds[1]!), ['CANCEL:2:2'])
      assert.deepEqual(of(o.lineIds[2]!), ['CANCEL:1:1'])
      assert.equal(row.lines.filter((line) => line.salesOrderLineId === o.lineIds[0]).reduce((sum, line) => sum + Number(line.agreedNet), 0), 10)
      assert.ok(row.rmaIssuedAt)
      assert.deepEqual(row.events.map((event) => `${event.code}:${event.fromStage}>${event.toStage}`), ['opened:null>TO_DECIDE', 'approved:TO_DECIDE>STOPPING'])
      await assert.rejects(service.approveReturnCase(opened.id, { actorId: 'u1' }, now), refusedWith('already_decided'))
      await assert.rejects(service.rejectReturnCase(opened.id, { actorId: 'u1' }, now), refusedWith('already_decided'))

      const rejected = await open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 2 }], { staffNote: 'x' })
      assert.deepEqual(await service.rejectReturnCase(rejected.id, { actorId: 'u1', customerReason: 'used' }, now), { stage: 'CLOSED', outcome: 'REJECTED' })
      assert.equal(await untouched(), snapshot, 'stock, reservations, refunds, accounting and orders are as they were')

      // The rejected case holds nothing; the approved one holds 3 of 5.
      const free = (await readReturnableLines(db, o.id)).find((line) => line.salesOrderLineId === o.lineIds[0])!
      assert.deepEqual([free.unshipped, free.shipped], ['0', '2'])

      const view = await customerReturnCases([o.id], 'de')
      assert.deepEqual(view.map((entry) => entry.states.map((state) => state.code)), [['stopping', 'send_back', 'refund_preparing'], ['declined']])
      assert.equal(view[1]!.customerReason, 'used')
      const json = JSON.stringify(view)
      for (const secret of ['call first', 'u1', warehouseId, 'staffNote', 'decidedById', 'destination', 'scrap']) assert.ok(!json.includes(secret), secret)
      assert.deepEqual(Object.keys(view[0]!).sort(), ['closedAt', 'customerReason', 'decidedAt', 'instructions', 'kind', 'number', 'orderId', 'receivedAt', 'refundDueAt', 'returnAddress', 'states'])

      await db.$transaction((tx) => eraseOrdersPersonalDataInTx(tx, [o.id], now))
      const erased = await db.returnCase.findMany({ where: { orderId: o.id }, orderBy: { createdAt: 'asc' } })
      assert.deepEqual(erased.map((entry) => [entry.customerNote, entry.staffNote, entry.customerReason]), [[null, null, null], [null, null, null]])
      assert.deepEqual(await routes(opened.id), ['CANCEL:1', 'CANCEL:1', 'CANCEL:2', 'RETURN:2'])
      // Nothing new is stored as text for an erased order.
      const late = await open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 1 }], { customerNote: 'me', staffNote: 'me' })
      assert.deepEqual([(await caseRow(late.id)).customerNote, (await caseRow(late.id)).staffNote], [null, null])
    })

    await t.test('never-shipping lines are always cancel, also on an order that has shipped', async () => {
      const o = await order('never', [{ productId: service_, qty: 1 }, { qty: 1, fee: true }, { qty: 2 }], { status: 'COMPLETED' })
      const opened = await open(o.id, o.lineIds.map((salesOrderLineId) => ({ salesOrderLineId, qty: 1 })))
      const result = await service.approveReturnCase(opened.id, { actorId: null }, now)
      const byLine = new Map((await caseRow(opened.id)).lines.map((line) => [line.salesOrderLineId, line.route]))
      // The goods line with no product and no shipment record counts as sent on a completed order.
      assert.deepEqual(o.lineIds.map((id) => byLine.get(id)), ['CANCEL', 'CANCEL', 'RETURN'])
      // Nothing to stop: the two that never ship are payable at once.
      assert.equal(result.stage, 'REFUND_DUE')
    })

    await t.test('kits: a part-shipped kit cannot be cancelled, a single part takes a whole kit unit, only support may name one', async () => {
      const o = await order('kit', [{ productId: kit, qty: 3 }])
      const lineId = o.lineIds[0]!
      await ship(o.id, [{ lineId, productId: partA, qty: 2 }, { lineId, productId: partB, qty: 3 }])
      const [before_] = await readReturnableLines(db, o.id)
      assert.deepEqual([before_!.unshipped, before_!.shipped], ['1', '2'])
      await assert.rejects(service.openReturnCase({ orderId: o.id, kind: 'RETURN', idempotencyKey: randomUUID(), lines: [{ salesOrderLineId: lineId, qty: 1, componentProductId: partB }] }, 'WEBSHOP', now), refusedWith('invalid_input'))
      await assert.rejects(open(o.id, [{ salesOrderLineId: lineId, qty: 5, componentProductId: partB }]), refusedWith('not_available'))
      const part = await open(o.id, [{ salesOrderLineId: lineId, qty: 3, componentProductId: partB }])
      // Three of part B break two kit units: one kit is left, the unshipped one.
      const [after] = await readReturnableLines(db, o.id)
      assert.deepEqual([after!.unshipped, after!.shipped], ['1', '0'])
      await service.approveReturnCase(part.id, { actorId: null }, now)
      assert.deepEqual(await routes(part.id), ['RETURN:3'])
    })

    await t.test('a refund made outside a case takes its units away', async () => {
      const o = await order('old', [{ productId: widget, qty: 3 }])
      await db.salesOrderRefund.create({
        data: { orderId: o.id, totalForeign: '10', totalBase: '10', totalsBasis: 'NET', lines: { create: [{ salesOrderLineId: o.lineIds[0]!, productId: widget, description: 'w', qty: '1', unitPriceBase: '10', totalBase: '10' }] } },
      })
      await assert.rejects(open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 3 }]), refusedWith('not_available'))
      await open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 2 }])
    })

    await t.test('a linked refund drives the stage and what the customer reads', async () => {
      const o = await order('paid', [{ productId: service_, qty: 2 }])
      const opened = await open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 2 }])
      await service.approveReturnCase(opened.id, { actorId: null }, now)
      const [line] = (await caseRow(opened.id)).lines
      await db.salesOrderRefund.create({
        data: { orderId: o.id, returnCaseId: opened.id, refundedAt: now, totalForeign: '20', totalBase: '20', totalsBasis: 'NET', lines: { create: [{ salesOrderLineId: o.lineIds[0]!, returnCaseLineId: line!.id, description: 'card', qty: '2', unitPriceBase: '10', totalBase: '20' }] } },
      })
      // What the later "request refund" step does after writing its refund.
      const { restageReturnCase } = await import('@/lib/domain/returns/stage')
      assert.deepEqual(await db.$transaction((tx) => restageReturnCase(tx, opened.id, { code: 'refunded', now })), { stage: 'CLOSED', outcome: 'REFUNDED' })
      assert.ok((await caseRow(opened.id)).closedAt)
      const [entry] = await customerReturnCases([o.id], 'en')
      assert.deepEqual(entry!.states.map((state) => [state.code, state.amount]), [['refunded', '20.00']])
      await assert.rejects(service.withdrawReturnCase(opened.id, { actorId: null }, now), refusedWith('not_withdrawable'))
      await assert.rejects(service.setReturnCaseAmounts(opened.id, { actorId: null, amounts: [{ kind: 'SHIPPING', agreedNet: '1' }] }, now), refusedWith('amounts_closed'))
    })

    await t.test('amounts without an item, rejection of nothing approved, and withdrawal', async () => {
      const o = await order('amounts', [{ productId: widget, qty: 1 }, { qty: 1, fee: true }])
      await assert.rejects(open(o.id, [], { kind: 'REFUND_ONLY', amounts: [{ kind: 'FEE', salesOrderLineId: o.lineIds[0]!, agreedNet: '1' }] }), refusedWith('invalid_input'))
      const only = await open(o.id, [], { kind: 'REFUND_ONLY', amounts: [{ kind: 'SHIPPING', agreedNet: '5', note: 'late' }] })
      await service.setReturnCaseAmounts(only.id, { actorId: null, amounts: [{ kind: 'FEE', salesOrderLineId: o.lineIds[1]!, agreedNet: '2' }, { kind: 'GOODWILL', agreedNet: '3' }] }, now)
      assert.equal((await service.approveReturnCase(only.id, { actorId: null }, now)).stage, 'REFUND_DUE')
      assert.deepEqual((await caseRow(only.id)).amounts.map((amount) => `${amount.kind}:${Number(amount.agreedNet)}`).sort(), ['FEE:2', 'GOODWILL:3'])

      const goods = await open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 1 }])
      const [line] = (await caseRow(goods.id)).lines
      await assert.rejects(service.approveReturnCase(goods.id, { actorId: null, lines: [{ caseLineId: line!.id, approvedQty: 0 }] }, now), refusedWith('nothing_approved'))
      assert.equal((await caseRow(goods.id)).decidedAt, null)
      assert.deepEqual(await service.withdrawReturnCase(goods.id, { actorId: null }, now), { stage: 'CLOSED', outcome: 'WITHDRAWN_BY_CUSTOMER' })
      // Its unit is free again.
      await open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 1 }])
    })

    await t.test('approval counts what has shipped since the case was opened', async () => {
      const o = await order('since', [{ productId: widget, qty: 2 }])
      const opened = await open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 2 }])
      await ship(o.id, [{ lineId: o.lineIds[0]!, productId: widget, qty: 2 }])
      assert.equal((await service.approveReturnCase(opened.id, { actorId: null }, now)).stage, 'WAITING_GOODS')
      assert.deepEqual(await routes(opened.id), ['RETURN:2'])
    })
  } finally {
    await db.returnCaseEvent.deleteMany({ where: { returnCase: { orderId: { in: orderIds } } } })
    await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: { in: orderIds } } } })
    await db.salesOrderRefund.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.returnCase.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.shipment.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.orderAllocation.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrderLine.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
    await db.stockLevel.deleteMany({ where: { productId: { in: productIds } } })
    await db.productComponent.deleteMany({ where: { productId: { in: productIds } } })
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    if (warehouseId) await db.warehouse.deleteMany({ where: { id: warehouseId } })
    if (before) await setSwitch(before.value)
    else await db.setting.deleteMany({ where: { key: RETURN_CASES_SWITCH_KEY } })
    await db.$disconnect()
  }
})
