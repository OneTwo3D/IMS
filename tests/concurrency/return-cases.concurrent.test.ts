import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import './no-warehouse-connected'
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

  const open = (orderId: string, lines: Array<{ salesOrderLineId: string; qty: number; componentProductId?: string; requestedRoute?: 'CANCEL' | 'RETURN' }>, extra: Partial<Parameters<typeof service.openReturnCase>[0]> = {}) =>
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
        { salesOrderLineId: o.lineIds[0]!, qty: 5 },
        { salesOrderLineId: o.lineIds[1]!, qty: 2 },
        { salesOrderLineId: o.lineIds[2]!, qty: 1 },
      ], { customerNote: 'wrong size', staffNote: 'call first' })
      assert.equal((await caseRow(opened.id)).stage, 'TO_DECIDE')
      const lineRow = (await caseRow(opened.id)).lines.find((line) => line.salesOrderLineId === o.lineIds[0])!
      assert.equal((await service.approveReturnCase(opened.id, { actorId: 'staff-actor-zz', lines: [{ caseLineId: lineRow.id, agreedNet: '10' }] }, now)).stage, 'REFUND_DUE') // (no warehouse system: nothing to stop by hand)

      const row = await caseRow(opened.id)
      const of = (lineId: string) => row.lines.filter((line) => line.salesOrderLineId === lineId).map((line) => `${line.route}:${Number(line.requestedQty)}:${Number(line.approvedQty)}`).sort()
      assert.deepEqual(of(o.lineIds[0]!), ['CANCEL:1:1', 'RETURN:4:4'])
      assert.deepEqual(of(o.lineIds[1]!), ['CANCEL:2:2'])
      assert.deepEqual(of(o.lineIds[2]!), ['CANCEL:1:1'])
      assert.equal(row.lines.filter((line) => line.salesOrderLineId === o.lineIds[0]).reduce((sum, line) => sum + Number(line.agreedNet), 0), 10)
      assert.ok(row.rmaIssuedAt)
      assert.deepEqual(row.events.map((event) => `${event.code}:${event.fromStage}>${event.toStage}`), ['opened:null>TO_DECIDE', 'approved:TO_DECIDE>REFUND_DUE'])
      await assert.rejects(service.approveReturnCase(opened.id, { actorId: 'staff-actor-zz' }, now), refusedWith('already_decided'))
      await assert.rejects(service.rejectReturnCase(opened.id, { actorId: 'staff-actor-zz' }, now), refusedWith('already_decided'))

      // Nothing is left, so only a withdrawal can still be recorded on these units.
      const rejected = await open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 2 }], { kind: 'WITHDRAWAL', staffNote: 'x' })
      assert.deepEqual(await service.rejectReturnCase(rejected.id, { actorId: 'staff-actor-zz', customerReason: 'used' }, now), { stage: 'CLOSED', outcome: 'REJECTED' })
      // The one thing that does change outside the case tables: units not to be sent hold their order.
      const held = await db.salesOrder.findUniqueOrThrow({ where: { id: o.id }, select: { status: true, returnHoldAt: true } })
      assert.ok(held.status === 'ON_HOLD' && held.returnHoldAt)
      const unheld = (text: string) => {
        const state = JSON.parse(text) as { orders: Array<Record<string, unknown>> }
        for (const row of state.orders) if (row.id === o.id) { delete row.status; delete row.returnHoldAt; delete row.updatedAt }
        return state
      }
      assert.deepEqual(unheld(await untouched()), unheld(snapshot), 'stock, reservations, refunds, accounting and orders are otherwise as they were')

      // The rejected case holds nothing; the approved one holds all 5.
      const free = (await readReturnableLines(db, o.id)).find((line) => line.salesOrderLineId === o.lineIds[0])!
      assert.deepEqual([free.unshipped, free.shipped], ['0', '0'])

      const view = await customerReturnCases([o.id], 'de')
      assert.deepEqual(view.map((entry) => entry.states.map((state) => state.code)), [['refund_preparing', 'send_back'], ['declined']])
      assert.equal(view[1]!.customerReason, 'used')
      const json = JSON.stringify(view)
      for (const secret of ['call first', 'staff-actor-zz', warehouseId, 'staffNote', 'decidedById', 'destination', 'scrap']) assert.ok(!json.includes(secret), secret)
      assert.deepEqual(Object.keys(view[0]!).sort(), ['closedAt', 'customerReason', 'decidedAt', 'instructions', 'kind', 'number', 'orderId', 'receivedAt', 'refundDueAt', 'returnAddress', 'states'])

      await db.$transaction((tx) => eraseOrdersPersonalDataInTx(tx, [o.id], now))
      const erased = await db.returnCase.findMany({ where: { orderId: o.id }, orderBy: { createdAt: 'asc' } })
      assert.deepEqual(erased.map((entry) => [entry.customerNote, entry.staffNote, entry.customerReason]), [[null, null, null], [null, null, null]])
      assert.deepEqual(await routes(opened.id), ['CANCEL:1', 'CANCEL:1', 'CANCEL:2', 'RETURN:4'])
      // Nothing new is stored as text for an erased order.
      const late = await open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 1 }], { kind: 'WITHDRAWAL', customerNote: 'me', staffNote: 'me' })
      assert.deepEqual([(await caseRow(late.id)).customerNote, (await caseRow(late.id)).staffNote, (await caseRow(late.id)).requestFingerprint], [null, null, ''])
      assert.ok((await db.returnCase.findMany({ where: { orderId: o.id } })).every((entry) => entry.requestFingerprint === ''), 'the hash of the typed notes is gone')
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
      // One kit left whole; of the second only some parts did, so it can be neither cancelled nor waited for whole.
      assert.deepEqual([before_!.unshipped, before_!.shipped], ['1', '1'])
      await assert.rejects(service.openReturnCase({ orderId: o.id, kind: 'RETURN', idempotencyKey: randomUUID(), lines: [{ salesOrderLineId: lineId, qty: 1, componentProductId: partB }] }, 'WEBSHOP', now), refusedWith('invalid_input'))
      await assert.rejects(open(o.id, [{ salesOrderLineId: lineId, qty: 5, componentProductId: partB }]), refusedWith('not_available'))
      const part = await open(o.id, [{ salesOrderLineId: lineId, qty: 3, componentProductId: partB }])
      // Three of part B break two kit units: one kit is left, the unshipped one.
      const [after] = await readReturnableLines(db, o.id)
      assert.deepEqual([after!.unshipped, after!.shipped], ['1', '0'])
      await assert.rejects(service.approveReturnCase(part.id, { actorId: null }, now), refusedWith('invalid_input'))
      const [partLine] = (await caseRow(part.id)).lines
      await service.approveReturnCase(part.id, { actorId: null, lines: [{ caseLineId: partLine!.id, agreedNet: '3' }] }, now)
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

    const approve = (id: string, lines?: Parameters<typeof service.approveReturnCase>[1]['lines']) => service.approveReturnCase(id, { actorId: null, lines }, now)
    const firstLine = async (id: string) => (await caseRow(id)).lines[0]!.id
    /** An order of 5 of which 3 have shipped. */
    const partShipped = async (label: string) => {
      const o = await order(label, [{ productId: widget, qty: 5 }])
      await ship(o.id, [{ lineId: o.lineIds[0]!, productId: widget, qty: 3 }])
      return { ...o, lineId: o.lineIds[0]! }
    }

    await t.test('a part-shipped line with no route asks instead of guessing; a given route is held to what is free on it', async () => {
      const o = await partShipped('route')
      const faulty = await open(o.id, [{ salesOrderLineId: o.lineId, qty: 1 }])
      await assert.rejects(approve(faulty.id), refusedWith('route_needed'))
      assert.equal((await caseRow(faulty.id)).decidedAt, null)
      // Staff say: it comes back. An RMA is issued and nothing is cancelled.
      assert.equal((await approve(faulty.id, [{ caseLineId: await firstLine(faulty.id), route: 'RETURN' }])).stage, 'WAITING_GOODS')
      assert.deepEqual(await routes(faulty.id), ['RETURN:1'])
      assert.ok((await caseRow(faulty.id)).rmaIssuedAt)

      // Two are not shipped, so 3 cannot be cancelled and are not turned into a return; two are left shipped, so 3 cannot come back.
      await assert.rejects(open(o.id, [{ salesOrderLineId: o.lineId, qty: 3, requestedRoute: 'CANCEL' }]), refusedWith('not_available'))
      await assert.rejects(open(o.id, [{ salesOrderLineId: o.lineId, qty: 3, requestedRoute: 'RETURN' }]), refusedWith('not_available'))
      const asked = await open(o.id, [{ salesOrderLineId: o.lineId, qty: 2, requestedRoute: 'CANCEL' }])
      await assert.rejects(approve(asked.id, [{ caseLineId: await firstLine(asked.id), route: 'RETURN', approvedQty: 3 }]), refusedWith('invalid_input'))
      // The rest ships before the decision: the cancel is refused, never moved to a return by itself.
      await ship(o.id, [{ lineId: o.lineId, productId: widget, qty: 2 }])
      await assert.rejects(approve(asked.id), refusedWith('not_available'))
    })

    await t.test('every free unit needs no route: the unshipped are cancelled, the rest returned', async () => {
      const o = await partShipped('route-all')
      const all = await open(o.id, [{ salesOrderLineId: o.lineId, qty: 5 }])
      await approve(all.id)
      assert.deepEqual(await routes(all.id), ['CANCEL:2', 'RETURN:3'])
    })

    await t.test('two returns of the same shipped units at once: one is recorded', async () => {
      const o = await partShipped('route-two')
      const results = await Promise.allSettled([1, 2].map(() => open(o.id, [{ salesOrderLineId: o.lineId, qty: 2, requestedRoute: 'RETURN' }])))
      assert.deepEqual(results.map((result) => result.status).sort(), ['fulfilled', 'rejected'])
    })

    await t.test('nothing to pay holds no case in refund due and promises no refund', async () => {
      const free = await order('zero', [{ productId: service_, qty: 1 }, { productId: service_, qty: 1 }])
      await db.salesOrderLine.update({ where: { id: free.lineIds[0]! }, data: { totalForeign: '0', totalBase: '0', unitPriceForeign: '0', unitPriceBase: '0' } })
      const zeroPrice = await open(free.id, [{ salesOrderLineId: free.lineIds[0]!, qty: 1 }])
      assert.deepEqual(await approve(zeroPrice.id), { stage: 'CLOSED', outcome: 'NO_REFUND' })
      const agreedZero = await open(free.id, [{ salesOrderLineId: free.lineIds[1]!, qty: 1 }])
      assert.deepEqual(await approve(agreedZero.id, [{ caseLineId: await firstLine(agreedZero.id), agreedNet: 0 }]), { stage: 'CLOSED', outcome: 'NO_REFUND' })
      const codes = (await customerReturnCases([free.id], 'en')).flatMap((entry) => entry.states.map((state) => state.code))
      assert.deepEqual(codes, ['closed', 'closed'])
    })

    await t.test('a kit part comes back only as far as that part was despatched', async () => {
      const o = await order('kit-part', [{ productId: kit, qty: 1 }])
      const lineId = o.lineIds[0]!
      await ship(o.id, [{ lineId, productId: partA, qty: 1 }])
      await assert.rejects(open(o.id, [{ salesOrderLineId: lineId, qty: 2, componentProductId: partB }]), refusedWith('not_available'))
      await open(o.id, [{ salesOrderLineId: lineId, qty: 1, componentProductId: partA }])
    })

    await t.test('an unreadable line blocks only itself, and a withdrawal is recorded whatever can be returned', async () => {
      const o = await order('unreadable', [{ productId: widget, qty: 1 }, { productId: widget, qty: 1 }])
      const [bad, good] = o.lineIds as [string, string]
      await ship(o.id, [{ lineId: bad, productId: partA, qty: 1 }])
      assert.deepEqual((await readReturnableLines(db, o.id)).map((line) => [line.salesOrderLineId === bad, line.unreadable]).sort(), [[false, false], [true, true]])
      await assert.rejects(open(o.id, [{ salesOrderLineId: bad, qty: 1 }]), refusedWith('shipped_unreadable'))
      await open(o.id, [{ salesOrderLineId: good, qty: 1 }])
      const withdrawal = await open(o.id, [{ salesOrderLineId: bad, qty: 1 }, { salesOrderLineId: good, qty: 1 }], { kind: 'WITHDRAWAL' })
      assert.equal((await caseRow(withdrawal.id)).stage, 'TO_DECIDE')
      await assert.rejects(approve(withdrawal.id), (error: unknown) => refusedWith('shipped_unreadable')(error) || refusedWith('not_available')(error))
    })

    await t.test('a return and a withdrawal of the last unit at once: both may be recorded, one is approved', async () => {
      const o = await order('wd-race', [{ productId: widget, qty: 1 }])
      const lines = [{ salesOrderLineId: o.lineIds[0]!, qty: 1 }]
      const [plain, withdrawal] = await Promise.allSettled([open(o.id, lines), open(o.id, lines, { kind: 'WITHDRAWAL' })])
      assert.equal(withdrawal.status, 'fulfilled', 'a withdrawal is always recorded')
      const ids = [plain, withdrawal].flatMap((result) => (result.status === 'fulfilled' ? [result.value.id] : []))
      const approvals = await Promise.allSettled(ids.map((id) => approve(id)))
      assert.equal(approvals.filter((result) => result.status === 'fulfilled').length, 1)
    })

    await t.test('a withdrawal recorded after a return does not take the unit away from it', async () => {
      const o = await order('wd-later', [{ productId: widget, qty: 1 }])
      const lines = [{ salesOrderLineId: o.lineIds[0]!, qty: 1 }]
      const first = await service.openReturnCase({ orderId: o.id, kind: 'RETURN', idempotencyKey: randomUUID(), lines }, 'SUPPORT', new Date('2027-01-09T10:00:00Z'))
      const second = await open(o.id, lines, { kind: 'WITHDRAWAL' })
      await assert.rejects(approve(second.id), refusedWith('not_available'))
      await approve(first.id)
    })

    await t.test('a line without a product on a finished order was sent, also when other lines have shipment records', async () => {
      const o = await order('unmatched', [{ qty: 1 }, { productId: widget, qty: 1 }], { status: 'SHIPPED' })
      await ship(o.id, [{ lineId: o.lineIds[1]!, productId: widget, qty: 1 }])
      const opened = await open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 1 }])
      assert.equal((await approve(opened.id)).stage, 'WAITING_GOODS')
      assert.deepEqual(await routes(opened.id), ['RETURN:1'])
    })

    await t.test('on a cancelled order there is nothing to stop; a dispatch after an approved cancel changes nothing yet', async () => {
      const cancelled = await order('cancelled', [{ productId: widget, qty: 1 }])
      const onCancelled = await open(cancelled.id, [{ salesOrderLineId: cancelled.lineIds[0]!, qty: 1 }])
      await db.salesOrder.update({ where: { id: cancelled.id }, data: { status: 'CANCELLED' } })
      assert.equal((await approve(onCancelled.id)).stage, 'CLOSED') // (never paid and never invoiced: nothing is owed)

      // A shipment row written beside the dispatch path reaches no case: the dispatch path's own tests are in return-case-stop.
      const late = await order('late-ship', [{ productId: widget, qty: 1 }])
      const opened = await open(late.id, [{ salesOrderLineId: late.lineIds[0]!, qty: 1 }])
      assert.equal((await approve(opened.id)).stage, 'REFUND_DUE')
      await ship(late.id, [{ lineId: late.lineIds[0]!, productId: widget, qty: 1 }])
      assert.deepEqual([(await caseRow(opened.id)).stage, ...(await routes(opened.id))], ['REFUND_DUE', 'CANCEL:1'])
    })

    await t.test('quantities are whole units, and a retry is the same request whatever order or time it comes in', async () => {
      const o = await order('print', [{ productId: widget, qty: 3 }])
      await assert.rejects(open(o.id, [{ salesOrderLineId: o.lineIds[0]!, qty: 1.5 }]), refusedWith('invalid_input'))
      const key = randomUUID()
      const amounts = [{ kind: 'GOODWILL' as const, agreedNet: '1', note: 'b' }, { kind: 'GOODWILL' as const, agreedNet: '1', note: 'a' }]
      const first = await open(o.id, [], { kind: 'REFUND_ONLY', idempotencyKey: key, amounts, receivedAt: new Date('2027-01-01T09:00:00Z') })
      const again = await open(o.id, [], { kind: 'REFUND_ONLY', idempotencyKey: key, amounts: [...amounts].reverse(), receivedAt: new Date('2027-01-02T09:00:00Z') })
      assert.deepEqual([again.id, again.replayed], [first.id, true])
      // After erasure the hash is empty and the key alone still answers.
      await db.$transaction((tx) => eraseOrdersPersonalDataInTx(tx, [o.id], now))
      assert.equal((await open(o.id, [], { kind: 'REFUND_ONLY', idempotencyKey: key, amounts })).id, first.id)
    })

    await t.test('an order edit is checked against the cases on its lines', async () => {
      const { returnCaseOrderEditRefusal } = await import('@/lib/domain/returns/order-edit-guard')
      const o = await order('edit', [{ productId: widget, qty: 3 }, { productId: widget, qty: 1 }])
      const [held, other] = o.lineIds as [string, string]
      const opened = await open(o.id, [{ salesOrderLineId: held, qty: 2 }])
      const ask = (edit: Parameters<typeof returnCaseOrderEditRefusal>[2]) => db.$transaction((tx) => returnCaseOrderEditRefusal(tx, o.id, edit))
      const kept = (qty: number, productId = widget) => [{ lineId: held, productId, qty }]
      assert.match((await ask({ removedLineIds: [held], kept: [] }))!, new RegExp(`${opened.number}.*remove`))
      assert.match((await ask({ removedLineIds: [], kept: kept(3, partA) }))!, new RegExp(`${opened.number}.*another product`))
      assert.match((await ask({ removedLineIds: [], kept: kept(1) }))!, new RegExp(`${opened.number}.*reduce below the 2`))
      assert.equal(await ask({ removedLineIds: [other], kept: kept(2) }), null)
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
