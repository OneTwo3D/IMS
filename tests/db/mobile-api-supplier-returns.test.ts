/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * SCANNER API, RETURN TO SUPPLIER, against a real database (app/api/mobile/v1/supplier-returns, lib/mobile/supplier-returns.ts):
 * from goods-in or quarantine only, never more than is received, free and still the order line's own stock; the same booking as
 * the purchase order page; a repeat answers what was booked and anything else under its requestId is a conflict.
 * GATED on RUN_DB_RETENTION_TESTS. The races are tests/concurrency/scanner-supplier-return.concurrent.test.ts.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

const keys = (value: object) => Object.keys(value).sort()
const SETTING_KEYS = [
  'goods_in_warehouse_id', 'plugin_xero_enabled', 'xero_sync_enabled', 'xero_sync_stock_receipt', 'xero_sync_purchase_credit_note',
  'xero_sync_purchase_invoice', 'xero_inventory_account', 'xero_transit_account', 'xero_stock_adjustment_account',
]

test('scanner API: return to supplier', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse, mkProduct, qtyAt, setSwitch, signIn } = fx
  const route = async (path: string) => import(`../../app/api/mobile/v1/${path}/route.ts`)
  const sources = await route('supplier-returns/sources')
  const returns = await route('supplier-returns')
  const moves = await route('moves')
  const receive = await route('pos/[id]/receive')
  const meta = await route('meta')
  const poRoute = await route('pos/[id]')
  const incomplete = await route('pos/incomplete')
  const actions = await import('../../app/actions/purchase-orders.ts')
  const reasonActions = await import('../../app/actions/supplier-return-reasons.ts')
  const { runAsMobilePrincipal } = await import('@/lib/mobile/principal')
  const { getPoLineAttributableLayerQty } = await import('@/lib/cost-layers')

  const previousSettings = await db.setting.findMany({ where: { key: { in: SETTING_KEYS } } })
  const otherQuarantine = await db.warehouse.findMany({ where: { type: 'QUARANTINE', active: true }, select: { id: true } })
  const inactiveReasons = await db.supplierReturnReason.findMany({ where: { active: false }, select: { id: true } })
  await db.warehouse.updateMany({ where: { id: { in: otherQuarantine.map((w) => w.id) } }, data: { active: false } })

  const poIds: string[] = []
  // A bill needs a rate with a ledger code; with a country, and deleted afterwards, so no other file sees a global active rate.
  const taxRate = await db.taxRate.create({ data: { name: `${run} zero`, rate: 0, usedFor: 'PURCHASE', accountingTaxType: 'NONE', countryCode: 'GB' } })
  const supplier = await db.supplier.create({ data: { name: `${run} supplier`, currency: 'GBP', taxRateId: taxRate.id } })
  t.after(async () => {
    const products = (await db.product.findMany({ where: { sku: { startsWith: run } }, select: { id: true } })).map((p) => p.id)
    const byProduct = { productId: { in: products } }
    const byPo = { poId: { in: poIds } }
    const movements = (await db.stockMovement.findMany({ where: byProduct, select: { id: true } })).map((m) => m.id)
    const transfers = (await db.stockTransfer.findMany({ where: { lines: { some: byProduct } }, select: { id: true } })).map((x) => x.id)
    const returnIds = (await db.purchaseReturn.findMany({ where: byPo, select: { id: true } })).map((r) => r.id)
    const invoiceIds = (await db.purchaseInvoice.findMany({ where: byPo, select: { id: true } })).map((i) => i.id)
    const creditIds = (await db.supplierCreditNote.findMany({ where: byPo, select: { id: true } })).map((c) => c.id)
    const entityIds = [...poIds, ...products, ...movements, ...transfers, ...returnIds, ...invoiceIds, ...creditIds]
    await db.activityLog.deleteMany({ where: { entityId: { in: entityIds } } })
    await db.shoppingSyncLog.deleteMany({ where: { entityId: { in: products } } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: entityIds } } })
    await db.grirSubledgerMovement.deleteMany({ where: byPo })
    await db.transitSubledgerMovement.deleteMany({ where: { sourceRef: { in: entityIds } } })
    await db.supplierCreditNote.deleteMany({ where: byPo })
    await db.purchaseInvoiceLine.deleteMany({ where: { invoiceId: { in: invoiceIds } } })
    await db.purchaseInvoice.deleteMany({ where: byPo })
    await db.costLayerSourceLine.deleteMany({ where: { costLayer: byProduct } })
    await db.cogsEntry.deleteMany({ where: { costLayer: byProduct } })
    await db.costLayer.deleteMany({ where: byProduct })
    await db.purchaseReturnReplacementValue.deleteMany({ where: { returnLine: { returnId: { in: returnIds } } } })
    await db.stockMovement.deleteMany({ where: byProduct })
    await db.stockTransferLine.deleteMany({ where: { transferId: { in: transfers } } })
    await db.stockTransfer.deleteMany({ where: { id: { in: transfers } } })
    await db.purchaseReturnLine.deleteMany({ where: { returnId: { in: returnIds } } })
    await db.purchaseReturn.deleteMany({ where: byPo })
    await db.purchaseReceiptLine.deleteMany({ where: { poLine: byPo } })
    await db.purchaseReceipt.deleteMany({ where: byPo })
    await db.purchaseOrderLine.deleteMany({ where: byPo })
    await db.purchaseOrder.deleteMany({ where: { id: { in: poIds } } })
    await db.supplier.deleteMany({ where: { id: supplier.id } })
    await db.taxRate.deleteMany({ where: { id: taxRate.id } })
    await db.quarantineHold.deleteMany({ where: byProduct })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { id: { in: products } } })
    await db.supplierReturnReason.deleteMany({ where: { name: { startsWith: run } } })
    await db.supplierReturnReason.updateMany({ where: { id: { notIn: inactiveReasons.map((r) => r.id) } }, data: { active: true } })
    await db.warehouse.deleteMany({ where: { code: { startsWith: run } } })
    await db.warehouse.updateMany({ where: { id: { in: otherQuarantine.map((w) => w.id) } }, data: { active: true } })
    await db.setting.deleteMany({ where: { key: { in: SETTING_KEYS } } })
    for (const row of previousSettings) await db.setting.create({ data: { key: row.key, value: row.value } })
    await fx.restore()
  })

  const device = await mkDevice({ requirePin: false, suffix: 'Ret' })
  const pinned = await mkDevice({ role: 'WAREHOUSE', requirePin: true })
  const finance = await mkDevice({ role: 'FINANCE', requirePin: false })
  const admin = { user: { id: device.user.id, email: device.user.email, name: 'x', role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true } } as never
  const asIms = <T,>(fn: () => Promise<T>) => runAsMobilePrincipal(admin, fn)

  const gic = await mkWarehouse('gic')
  const qar = await mkWarehouse('qar', { type: 'QUARANTINE' })
  const shelf = await mkWarehouse('shelf')
  const setting = (key: string, value: string) => db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  await setting('goods_in_warehouse_id', gic.id)
  for (const [key, value] of [
    ['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_sync_stock_receipt', 'submitted'],
    ['xero_sync_purchase_credit_note', 'submitted'], ['xero_sync_purchase_invoice', 'submitted'],
    ['xero_inventory_account', '630'], ['xero_transit_account', '631'], ['xero_stock_adjustment_account', '632'],
  ]) await setting(key, value)

  let serial = 0
  const product = (suffix = 'p') => mkProduct(`${suffix}${++serial}`)
  /** A sent order of these products, received into goods-in. */
  const mkPo = async (lines: Array<{ productId: string; qty: number; unit?: number }>, options: { currency?: string; rate?: number; arrive?: number[] } = {}) => {
    serial += 1
    const rate = options.rate ?? 1
    const value = lines.reduce((sum, line) => sum + line.qty * (line.unit ?? 2), 0)
    const po = await db.purchaseOrder.create({
      data: {
        reference: `${run}-PO${String(serial).padStart(3, '0')}`,
        supplierId: supplier.id,
        currency: options.currency ?? 'GBP',
        fxRateToBase: rate,
        status: 'PO_SENT',
        // The receipt's cost allocation reads the header: an order of zero subtotal is one with a 100% header discount.
        subtotalForeign: value, subtotalBase: value * rate, totalForeign: value, totalBase: value * rate,
        destinationWarehouseId: gic.id,
        lines: {
          create: lines.map((line, i) => {
            const unit = line.unit ?? 2
            return {
              productId: line.productId, qty: line.qty, sortOrder: i,
              unitCostForeign: unit, unitCostBase: unit * rate, landedUnitCostBase: unit * rate, totalForeign: unit * line.qty, totalBase: unit * line.qty * rate,
            }
          }),
        },
      },
      include: { lines: { orderBy: { sortOrder: 'asc' } } },
    })
    poIds.push(po.id)
    const got = options.arrive ?? lines.map((line) => line.qty)
    const res = await call(receive.POST, device.token, {
      body: { requestId: randomUUID(), lines: po.lines.flatMap((l, i) => (got[i] > 0 ? [{ poLineId: l.id, qty: got[i] }] : [])) },
      params: { id: po.id },
    })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    return { id: po.id, reference: po.reference, lineIds: po.lines.map((l) => l.id) }
  }
  const body = (poLineId: string, warehouseId: string, qty: number, extra: Record<string, unknown> = {}) =>
    ({ requestId: randomUUID(), poLineId, warehouseId, qty, outcome: 'CREDIT', reasonId: 'srr_damaged', ...extra })
  const post = (payload: unknown, token = device.token) => call(returns.POST, token, { body: payload })
  const ok = async (payload: unknown, token = device.token) => {
    const res = await post(payload, token)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    return res.body as { requestId: string; reference: string }
  }
  const error = (res: { status: number; body: any }) => [res.status, res.body.error?.code]
  const get = (productId: string, warehouseId: string, token = device.token) =>
    call(sources.GET, token, { url: `supplier-returns/sources?productId=${productId}&warehouseId=${warehouseId}` })
  /** poLineId -> returnable, as the scanner is shown it. */
  const returnable = async (productId: string, warehouseId: string) => {
    const res = await get(productId, warehouseId)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    return Object.fromEntries((res.body.items as any[]).map((i) => [i.poLineId, i.returnable])) as Record<string, string>
  }
  const move = async (productId: string, qty: number, from: { id: string }, to: { id: string }) => {
    const res = await call(moves.POST, device.token, { body: { requestId: randomUUID(), productId, qty, fromWarehouseId: from.id, toWarehouseId: to.id } })
    assert.equal(res.status, 200, JSON.stringify(res.body))
  }
  const returnsOf = (poId: string) => db.purchaseReturn.count({ where: { poId } })
  const outMovements = (productId: string) => db.stockMovement.count({ where: { productId, type: 'ADJUSTMENT' } })

  await t.test('the list: exactly the contracted keys, goods-in and quarantine only, newest receipt first; a booking takes the stock and nothing else is asked', async () => {
    const p = await product()
    const older = await mkPo([{ productId: p.id, qty: 4 }])
    const newer = await mkPo([{ productId: p.id, qty: 6 }])
    await db.purchaseReceipt.updateMany({ where: { poId: older.id }, data: { receivedAt: new Date('2026-01-01T10:00:00Z') } })
    await db.purchaseReceipt.updateMany({ where: { poId: newer.id }, data: { receivedAt: new Date('2026-02-01T10:00:00Z') } })
    const res = await get(p.id, gic.id)
    assert.deepEqual(res.body.items, [
      { poId: newer.id, poLineId: newer.lineIds[0], reference: newer.reference, supplier: supplier.name, receivedAt: '2026-02-01T10:00:00.000Z', returnable: '6' },
      { poId: older.id, poLineId: older.lineIds[0], reference: older.reference, supplier: supplier.name, receivedAt: '2026-01-01T10:00:00.000Z', returnable: '4' },
    ])
    for (const [productId, warehouseId] of [[p.id, shelf.id], [p.id, 'nope']]) assert.deepEqual(error(await get(productId, warehouseId)), [422, 'refused'])
    assert.deepEqual(error(await post(body(newer.lineIds[0], shelf.id, 1))), [422, 'refused'])
    assert.deepEqual(error(await get('', gic.id)), [400, 'invalid'])
    assert.deepEqual(error(await post(body('nope', gic.id, 1))), [404, 'not_found'])

    const request = body(newer.lineIds[0], gic.id, 2, { note: '  crushed box  ' })
    const answer = await ok(request)
    assert.deepEqual(keys(answer), ['reference', 'requestId'])
    const stored = await db.purchaseReturn.findUniqueOrThrow({ where: { idempotencyKey: request.requestId }, include: { lines: true } })
    assert.deepEqual(
      [stored.reference, stored.reason, stored.notes, stored.reasonId, stored.outcome, stored.lines.length, stored.lines[0].qtyReturned.toString()],
      [answer.reference, 'Damaged', 'crushed box', 'srr_damaged', 'CREDIT', 1, '2'],
    )
    assert.equal(await qtyAt(p.id, gic.id), 8)
    assert.equal((await db.purchaseOrder.findUniqueOrThrow({ where: { id: newer.id } })).status, 'PARTIALLY_RETURNED')
    assert.deepEqual(await returnable(p.id, gic.id), { [newer.lineIds[0]]: '4', [older.lineIds[0]]: '4' })
    assert.equal(await db.activityLog.count({ where: { entityId: newer.id, action: { in: ['returned', 'purchase_return'] } } }), 2)
    assert.deepEqual(error(await post(body(newer.lineIds[0], gic.id, 4.0001))), [422, 'refused'])

    // Never more than the line has not yet sent back, whatever stock lies here; and nothing from an order that takes no returns.
    await db.purchaseOrderLine.update({ where: { id: older.lineIds[0] }, data: { qtyReturned: 3 } })
    assert.deepEqual(await returnable(p.id, gic.id), { [newer.lineIds[0]]: '4', [older.lineIds[0]]: '1' })
    await db.purchaseOrder.update({ where: { id: older.id }, data: { status: 'CLOSED' } })
    assert.deepEqual(await returnable(p.id, gic.id), { [newer.lineIds[0]]: '4' })
    assert.deepEqual(error(await post(body(older.lineIds[0], gic.id, 1))), [422, 'refused'])
  })

  await t.test('attribution follows the stock over goods-in -> quarantine -> goods-in -> quarantine, and the engine takes exactly what is shown', async () => {
    const p = await product()
    const a = await mkPo([{ productId: p.id, qty: 10 }])
    const b = await mkPo([{ productId: p.id, qty: 5 }])
    await move(p.id, 12, gic, qar)
    await move(p.id, 12, qar, gic)
    await move(p.id, 12, gic, qar)
    const shown = await returnable(p.id, qar.id)
    const lineA = a.lineIds[0]
    const lineB = b.lineIds[0]
    let sum = 0
    for (const line of [lineA, lineB]) {
      const attributable = await getPoLineAttributableLayerQty(db, p.id, qar.id, line)
      assert.equal(Number(shown[line] ?? 0), Math.min(Number(attributable), line === lineA ? 10 : 5), line)
      sum += Number(shown[line] ?? 0)
    }
    assert.equal(sum, 12)
    for (const line of [lineA, lineB]) {
      const qty = Number(shown[line] ?? 0)
      if (!qty) continue
      assert.deepEqual(error(await post(body(line, qar.id, qty + 1))), [422, 'refused'])
      await ok(body(line, qar.id, qty))
    }
    assert.equal(await qtyAt(p.id, qar.id), 0)
    assert.equal(await qtyAt(p.id, gic.id), 3)
    const rest = await returnable(p.id, gic.id)
    assert.equal(Object.values(rest).reduce((n, v) => n + Number(v), 0), 3)
  })

  await t.test('stock that is not the line\'s own is not returnable from it', async () => {
    const p = await mkProduct(`own${++serial}`, { warehouseId: gic.id, qty: 7 })
    const po = await mkPo([{ productId: p.id, qty: 3 }])
    assert.deepEqual(await returnable(p.id, gic.id), { [po.lineIds[0]]: '3' })
    assert.deepEqual(error(await post(body(po.lineIds[0], gic.id, 4))), [422, 'refused'])
    assert.deepEqual(await returnable(p.id, qar.id), {})
  })

  await t.test('reserved and held stock is neither shown nor taken', async () => {
    const p = await product()
    const po = await mkPo([{ productId: p.id, qty: 10 }])
    const line = po.lineIds[0]
    await move(p.id, 10, gic, qar)
    await db.stockLevel.update({ where: { productId_warehouseId: { productId: p.id, warehouseId: qar.id } }, data: { reservedQty: 4 } })
    assert.deepEqual(await returnable(p.id, qar.id), { [line]: '6' })
    assert.deepEqual(error(await post(body(line, qar.id, 7))), [422, 'refused'])
    await db.quarantineHold.create({ data: { productId: p.id, warehouseId: qar.id, qty: 5, reason: 'x', requestId: randomUUID(), createdById: device.user.id } })
    assert.deepEqual(await returnable(p.id, qar.id), { [line]: '1' })
    assert.deepEqual(error(await post(body(line, qar.id, 1.0001))), [422, 'refused'])
    assert.equal(await returnsOf(po.id), 0)
    await ok(body(line, qar.id, 1))
    assert.equal(await qtyAt(p.id, qar.id), 9)
    assert.deepEqual(await returnable(p.id, qar.id), {})
    const level = await db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: p.id, warehouseId: qar.id } } })
    assert.equal(Number(level.reservedQty), 4, 'the reservation is untouched')
  })

  await t.test('figures: at most 4 decimals, never rounded; what else is refused writes nothing', async () => {
    const p = await product()
    const po = await mkPo([{ productId: p.id, qty: 3 }])
    const line = po.lineIds[0]
    for (const bad of [
      body(line, gic.id, 1.00001), body(line, gic.id, 0), body(line, gic.id, -1), body(line, gic.id, 1, { requestId: 'x' }),
      body(line, gic.id, 1, { note: 'x'.repeat(501) }), body(line, gic.id, 1, { note: 'a\u0000b' }), body(line, gic.id, 1, { outcome: 'REFUND' }),
      body(line, gic.id, 1, { reasonId: undefined }), { ...body(line, gic.id, 1), qty: '1' },
    ]) assert.deepEqual(error(await post(bad)), [400, 'invalid'], JSON.stringify(bad))
    assert.deepEqual(error(await post(body(line, gic.id, 1, { reasonId: 'nope' }))), [422, 'refused'])
    await db.supplierReturnReason.update({ where: { id: 'srr_other' }, data: { active: false } })
    assert.deepEqual(error(await post(body(line, gic.id, 1, { reasonId: 'srr_other' }))), [422, 'refused'])
    await db.supplierReturnReason.update({ where: { id: 'srr_other' }, data: { active: true } })
    assert.equal(await returnsOf(po.id), 0)
    await ok(body(line, gic.id, 1.2345))
    assert.deepEqual(await returnable(p.id, gic.id), { [line]: '1.7655' })
  })

  await t.test('a repeat answers the first reference and books nothing, whatever has changed since; other content or use of the id is a conflict', async () => {
    const p = await product()
    const po = await mkPo([{ productId: p.id, qty: 5 }])
    const other = await mkPo([{ productId: p.id, qty: 5 }])
    const request = body(po.lineIds[0], gic.id, 2, { note: 'n' })
    const first = await ok(request, device.token)
    const booked = async () => [await returnsOf(po.id), await outMovements(p.id), await qtyAt(p.id, gic.id), await db.activityLog.count({ where: { entityId: po.id } })]
    const before = await booked()
    const again = async (token = device.token) => assert.deepEqual(await ok(request, token), first)
    await again()
    await again(finance.token)
    await again(pinned.token)
    await setSwitch(false)
    await again()
    assert.notEqual((await post(body(po.lineIds[0], gic.id, 1))).status, 200)
    await setSwitch(true)
    await db.supplierReturnReason.update({ where: { id: 'srr_damaged' }, data: { active: false } })
    await db.purchaseOrder.update({ where: { id: po.id }, data: { status: 'CLOSED' } })
    await again()
    await db.supplierReturnReason.update({ where: { id: 'srr_damaged' }, data: { active: true } })
    for (const changed of [
      { qty: 1 }, { note: 'm' }, { note: undefined }, { reasonId: 'srr_other' }, { outcome: 'REPLACEMENT' },
      { warehouseId: qar.id }, { poLineId: other.lineIds[0] },
    ]) assert.deepEqual(error(await post({ ...request, ...changed })), [409, 'conflict'], JSON.stringify(changed))
    assert.deepEqual(await booked(), before)
    assert.equal(await returnsOf(other.id), 0)

    // An id another kind of write used, both ways round.
    const moved = { requestId: randomUUID(), productId: p.id, qty: 1, fromWarehouseId: gic.id, toWarehouseId: shelf.id }
    assert.equal((await call(moves.POST, device.token, { body: moved })).status, 200)
    assert.deepEqual(error(await post(body(other.lineIds[0], gic.id, 1, { requestId: moved.requestId }))), [409, 'conflict'])
    // Said even where the request would be refused for something else.
    assert.deepEqual(error(await post(body(other.lineIds[0], shelf.id, 1, { requestId: moved.requestId }))), [409, 'conflict'])
    assert.equal(await returnsOf(other.id), 0)
    assert.deepEqual(error(await call(moves.POST, device.token, { body: { ...moved, requestId: request.requestId } })), [409, 'conflict'])

    // The order takes no more returns: a new request is refused.
    assert.deepEqual(error(await post(body(po.lineIds[0], gic.id, 1))), [422, 'refused'])
  })

  await t.test('a replacement: the line reopens, no credit note is made, the repeat books nothing more, and it is received with the scanner', async () => {
    const p = await product()
    const po = await mkPo([{ productId: p.id, qty: 4 }])
    const line = po.lineIds[0]
    const request = body(line, gic.id, 2, { outcome: 'REPLACEMENT' })
    const first = await ok(request)
    assert.deepEqual(await ok(request), first)
    assert.deepEqual(error(await post({ ...request, outcome: 'CREDIT' })), [409, 'conflict'])
    assert.equal(await returnsOf(po.id), 1)
    assert.equal((await db.purchaseReturn.findFirstOrThrow({ where: { poId: po.id } })).outcome, 'REPLACEMENT')
    assert.equal(await db.supplierCreditNote.count({ where: { poId: po.id } }), 0)
    const row = await db.purchaseOrderLine.findUniqueOrThrow({ where: { id: line } })
    assert.deepEqual([row.qtyReopened.toString(), row.qtyReplaced.toString()], ['2', '0'])

    const expected = await call(poRoute.GET, device.token, { params: { id: po.id } })
    assert.deepEqual([expected.body.lines[0].qtyOutstanding, expected.body.lines[0].qtyAwaitingReplacement], ['2', '2'])
    const short = (await call(incomplete.GET, device.token)).body.items.find((i: { poLineId: string }) => i.poLineId === line)
    assert.deepEqual([short.qtyShort, short.qtyAwaitingReplacement], ['2', '2'])

    const received = await call(receive.POST, device.token, { body: { requestId: randomUUID(), lines: [{ poLineId: line, qty: 2 }] }, params: { id: po.id } })
    assert.equal(received.status, 200, JSON.stringify(received.body))
    assert.equal(await qtyAt(p.id, gic.id), 4)
    assert.equal((await db.purchaseOrderLine.findUniqueOrThrow({ where: { id: line } })).qtyReplaced.toString(), '2')
  })

  await t.test('permissions and PIN', async () => {
    const p = await product()
    const po = await mkPo([{ productId: p.id, qty: 5 }])
    assert.deepEqual(error(await get(p.id, gic.id, finance.token)), [403, 'forbidden'])
    assert.deepEqual(error(await post(body(po.lineIds[0], gic.id, 1), finance.token)), [403, 'forbidden'])
    assert.equal((await get(p.id, gic.id, pinned.token)).status, 200, 'reading needs no PIN')
    const refused = await post(body(po.lineIds[0], gic.id, 1), pinned.token)
    assert.deepEqual(error(refused), [403, 'pin_required'], JSON.stringify(refused.body))
    assert.equal(await returnsOf(po.id), 0)
    await signIn(pinned.deviceId, pinned.user.id)
    await ok(body(po.lineIds[0], gic.id, 1), pinned.token)
  })

  await t.test('meta: the outcome and reasons follow the role and whether a reason is in use', async () => {
    const read = async (token: string) => {
      const res = await call(meta.GET, token)
      return [res.body.supplierReturnOutcomes, res.body.supplierReturnReasons]
    }
    const [outcomes, reasons] = await read(device.token)
    assert.deepEqual(outcomes, ['CREDIT', 'REPLACEMENT'])
    assert.deepEqual(reasons.slice(0, 4), [
      { id: 'srr_damaged', name: 'Damaged' }, { id: 'srr_wrong_item', name: 'Wrong item' },
      { id: 'srr_poor_quality', name: 'Poor quality' }, { id: 'srr_other', name: 'Other' },
    ])
    assert.deepEqual(await read(finance.token), [[], []])
    await db.supplierReturnReason.updateMany({ data: { active: false } })
    assert.deepEqual(await read(device.token), [[], []])
    await db.supplierReturnReason.updateMany({ where: { id: { notIn: inactiveReasons.map((r) => r.id) } }, data: { active: true } })
  })

  await t.test('settings: a reason in use cannot be deleted', async () => {
    const created = await asIms(() => reasonActions.createSupplierReturnReason({ name: `${run} unused`, sortOrder: 9, active: true }))
    assert.equal(created.success, true, JSON.stringify(created))
    const used = await asIms(() => reasonActions.deleteSupplierReturnReason('srr_damaged'))
    assert.match(used.error ?? '', /Set it inactive instead/)
    assert.ok(await db.supplierReturnReason.findUnique({ where: { id: 'srr_damaged' } }))
    const row = await db.supplierReturnReason.findFirstOrThrow({ where: { name: `${run} unused` } })
    assert.deepEqual(await asIms(() => reasonActions.deleteSupplierReturnReason(row.id)), {})
  })

  await t.test('the credit note, movements and ledger entries are those of the purchase order page: unbilled, part-billed, billed, two bills, foreign currency', async () => {
    for (const [label, bills, currency, rate] of [
      ['unbilled', [], 'GBP', 1], ['part-billed', [4], 'GBP', 1], ['billed', [10], 'GBP', 1], ['two bills', [4, 6], 'GBP', 1],
      ['foreign unbilled', [], 'USD', 0.8], ['foreign billed', [10], 'USD', 0.8],
    ] as const) {
      const outcome = async (book: (po: Awaited<ReturnType<typeof mkPo>>) => Promise<void>) => {
        const p = await product('cmp')
        const po = await mkPo([{ productId: p.id, qty: 10, unit: 3 }], { currency, rate })
        for (const [i, qty] of bills.entries()) {
          const billed = await asIms(() => actions.createInvoice(po.id, {
            invoiceNumber: `${po.reference}-B${i}`, invoiceDate: new Date().toISOString().slice(0, 10),
            lines: [{ kind: 'product', poLineId: po.lineIds[0], qtyBilled: qty, unitCostForeign: 3 }],
          }))
          assert.equal(billed.success, true, `${label}: ${billed.error}`)
        }
        await book(po)
        const credits = await db.supplierCreditNote.findMany({ where: { poId: po.id }, orderBy: { createdAt: 'asc' } })
        const movements = await db.stockMovement.findMany({ where: { productId: p.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
        const cogs = await db.cogsEntry.findMany({ where: { costLayer: { productId: p.id } } })
        const order = await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })
        const returned = await db.purchaseReturn.findFirstOrThrow({ where: { poId: po.id } })
        const grir = await db.grirSubledgerMovement.findMany({ where: { poId: po.id } })
        const posted = await db.accountingSyncLog.findMany({
          where: { referenceId: { in: [po.id, returned.id, ...credits.map((c) => c.id), ...movements.map((m) => m.id)] } },
        })
        return {
          status: order.status,
          credits: credits.map((c) => [c.status, c.amountForeign.toString(), c.amountBase.toString(), c.currency, c.fxRateToBase.toString(), c.isReturnGenerated, c.ppvBase?.toString() ?? null, c.purchaseInvoiceId !== null]),
          movements: movements.map((m: any) => [m.type, m.qty.toString(), m.unitCostBase?.toString() ?? null, m.totalValueBase?.toString() ?? null]),
          cogs: cogs.map((c) => [c.qty.toString(), c.unitCostBase.toString(), c.totalCostBase.toString()]),
          grir: grir.map((g) => [g.sourceType, g.baseDelta.toString(), g.qtyDelta?.toString() ?? null]).sort(),
          posted: posted.map((log) => [log.type, log.status]).sort(),
        }
      }
      const byPage = await outcome(async (po) => {
        const res = await asIms(() => actions.returnPurchaseOrder(po.id, [{ poLineId: po.lineIds[0], qtyReturned: 7, warehouseId: gic.id }], 'Damaged', undefined, randomUUID()))
        assert.equal(res.success, true, `${label}: ${res.error}`)
      })
      const byScanner = await outcome(async (po) => { await ok(body(po.lineIds[0], gic.id, 7)) })
      assert.deepEqual(byScanner, byPage, label)
      assert.equal(byPage.movements.length, 2, label)
      assert.equal(Number(byPage.cogs[0][2]), 21 * rate, `precondition: ${label} has a cost to compare`)
      // One bill: a draft credit note. Two: the engine leaves it to finance.
      assert.equal(byPage.credits.length, bills.length === 1 ? 1 : 0, label)
    }
  })

  await t.test('the page: a repeat with the same key and the same content is done, with other content refused', async () => {
    const p = await product()
    const po = await mkPo([{ productId: p.id, qty: 5 }])
    const key = randomUUID()
    const submit = (qty: number, reason = 'faulty', notes?: string, warehouseId = gic.id) =>
      asIms(() => actions.returnPurchaseOrder(po.id, [{ poLineId: po.lineIds[0], qtyReturned: qty, warehouseId }], reason, notes, key))
    assert.equal((await submit(2)).success, true)
    assert.equal((await submit(2)).success, true)
    for (const res of [await submit(3), await submit(2, 'other'), await submit(2, 'faulty', 'n'), await submit(2, 'faulty', undefined, qar.id)]) {
      assert.equal(res.success, false, JSON.stringify(res))
    }
    // A scanner return under a page key, and the page under a scanner id.
    assert.deepEqual(error(await post(body(po.lineIds[0], gic.id, 2, { requestId: key }))), [409, 'conflict'])
    const request = body(po.lineIds[0], gic.id, 1)
    await ok(request)
    assert.equal((await asIms(() => actions.returnPurchaseOrder(po.id, [{ poLineId: po.lineIds[0], qtyReturned: 1, warehouseId: gic.id }], 'Damaged', undefined, request.requestId))).success, false)
    assert.equal(await returnsOf(po.id), 2)
  })
})
