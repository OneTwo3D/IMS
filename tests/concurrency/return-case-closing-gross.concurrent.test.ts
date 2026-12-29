/**
 * The refund of a return case that takes the last of an order comes to what is left of the order's total with VAT, the same figure on the
 * case page, in the "Refund in WooCommerce" task, at approval, on the paid refund and in the books. Against a real database; no shop is
 * contacted. Prices are those of the rounding cases: 24.99 is 20.83 and 4.16.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { lineRounded, mockRequestEnvironment, withCaseRefunds, RUN, type CaseRefundWorld, type OrderMoney } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN
const today = () => new Date().toISOString().slice(0, 10)
const n = (value: unknown) => Number(value ?? 0)
type Amount = { kind: 'GOODWILL' | 'SHIPPING'; agreedNet: number; salesOrderLineId?: string | null }

const units = (count: number) => ({ lines: Array.from({ length: count }, () => 1), layers: [{ wh: 'A' as const, qty: count, cost: 4 }] })
const only = (count: number, index: number) => Array.from({ length: count }, (_, line) => (line === index ? 1 : 0))
const every = (count: number) => Array.from({ length: count }, () => 1)

async function caseOf(w: CaseRefundWorld, take: number[], amounts: Amount[] = []) {
  const { openReturnCase, approveReturnCase } = await import('@/lib/domain/returns/service')
  const opened = await openReturnCase({
    orderId: w.s.orderId, kind: 'UNKNOWN', idempotencyKey: randomUUID(), amounts,
    lines: take.flatMap((qty, index) => (qty > 0 ? [{ salesOrderLineId: w.lines[index]!, qty }] : [])),
  }, 'SUPPORT', new Date(), w.db)
  const rows = await w.db.returnCaseLine.findMany({ where: { caseId: opened.id }, select: { id: true } })
  await approveReturnCase(opened.id, { actorId: null, lines: rows.map((row) => ({ caseLineId: row.id, route: 'RETURN' as const })) }, new Date(), w.db)
  return opened.id
}

const early = { payBeforeGoods: { reason: 'agreed' } }
const preview = async (w: CaseRefundWorld, caseId: string) => (await import('@/lib/domain/returns/case-refund')).previewCaseRefund(caseId, early)

async function asShopOrder(w: CaseRefundWorld) {
  const orderNumber = String(Number.parseInt(randomUUID().replace(/\D/g, '').padEnd(8, '1').slice(0, 8), 10))
  await w.db.shoppingOrderLink.create({ data: { orderId: w.s.orderId, connector: 'woocommerce', externalOrderId: orderNumber } })
}

const task = async (w: CaseRefundWorld, refundId: string) => (await w.db.wmsOperatorTask.findFirst({ where: { externalOrderId: refundId, reason: 'SHOP_REFUND_DUE' }, select: { payload: true, queryText: true } }))
const taskGross = async (w: CaseRefundWorld, refundId: string) => (((await task(w, refundId))?.payload ?? null) as { shopRefund?: { grossForeign: string | null } } | null)?.shopRefund?.grossForeign

async function detail(w: CaseRefundWorld, caseId: string) {
  const { readReturnCaseDetail } = await import('@/lib/domain/returns/detail')
  const { returnCaseContext } = await import('@/lib/domain/returns/list')
  return (await readReturnCaseDetail(w.db, caseId, await returnCaseContext(w.db, new Date(), 'Europe/London')))!
}
const shown = async (w: CaseRefundWorld, caseId: string) => (await detail(w, caseId)).refunds[0]!.amount

const lineGross = async (w: CaseRefundWorld, refundId: string) =>
  (await (await import('@/lib/domain/returns/refund-gross')).readRefundGrossFromLines(w.db as never, [refundId])).get(refundId)?.toNumber()

const pay = async (w: CaseRefundWorld, caseId: string, refundId: string, paidIn: 'BANK' | 'SHOP' = 'BANK') => {
  await (await import('@/lib/domain/returns/case-refund-payment')).markCaseRefundPaid({ caseId, refundId, day: today(), reference: 'bank', actorId: null, paidIn })
  await w.post()
}

/** Shown, requested, and (unless left waiting) paid: the figure with VAT that was asked. */
async function refundCase(w: CaseRefundWorld, caseId: string, settle = true) {
  const asked = (await preview(w, caseId)).grossForeign
  const made = await w.request(caseId, early)
  await w.post()
  assert.equal(await shown(w, caseId), asked, 'the case page shows what was previewed')
  if (settle) await pay(w, caseId, made.refundId)
  return { asked, refundId: made.refundId }
}

test('four units at 24.99 paid 99.96: the page, the task, the refund and the shop payment all say 99.96', { skip }, async () => {
  await withCaseRefunds({ ...units(4), vat: 0.2 }, async (w) => {
    assert.equal(await lineRounded(w, [20.83, 20.83, 20.83, 20.83], 0.2, 2, 0, 4.16), 99.96)
    await asShopOrder(w)
    const id = await caseOf(w, every(4))
    assert.equal((await preview(w, id)).grossForeign, '99.96')
    const { refundId } = await refundCase(w, id, false)
    assert.equal(await taskGross(w, refundId), '99.96')
    assert.match((await task(w, refundId))!.queryText, /Please refund 99\.96 GBP including tax/)
    assert.equal(await lineGross(w, refundId), 99.96)
    // The shop pays exactly what was asked: matched, the whole refund, nothing left over.
    const { readCaseShopState } = await import('@/lib/domain/sales/shop-refund-case-link')
    const state = (await readCaseShopState(w.db as never, w.s.orderId))!
    assert.deepEqual(state.waiting.map((entry) => [entry.gross?.toFixed(2), entry.due?.toFixed(2)]), [['99.96', '99.96']])
    await pay(w, id, refundId, 'SHOP')
    const row = await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { paidGrossForeign: true, totalForeign: true } })
    assert.deepEqual([n(row.paidGrossForeign), n(row.totalForeign)], [99.96, 83.32])
    assert.deepEqual((await readCaseShopState(w.db as never, w.s.orderId))!.short, [])
    assert.equal((await detail(w, id)).refunds[0]!.amount, '99.96')
  })
})

test('unit by unit, the last case takes what is left: the four refunds add up to 99.96', { skip }, async () => {
  await withCaseRefunds({ ...units(4), vat: 0.2 }, async (w) => {
    await lineRounded(w, [20.83, 20.83, 20.83, 20.83], 0.2, 2, 0, 4.16)
    const asked: number[] = []
    for (let index = 0; index < 4; index += 1) asked.push(Number((await refundCase(w, await caseOf(w, only(4, index)))).asked))
    assert.equal(Math.round(asked.reduce((sum, value) => sum + value, 0) * 100) / 100, 99.96, asked.join(' + '))
    // Case figures before the last are rounded over the case refunds, as before.
    assert.deepEqual(asked, [25, 24.99, 25, 24.97])
  })
})

/** A refund the order page makes: the writer with an operator's options. */
async function byDialog(w: CaseRefundWorld, lineIndex: number) {
  const { createRefund } = await import('@/app/actions/sales')
  const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
  const line = await w.db.salesOrderLine.findUniqueOrThrow({ where: { id: w.lines[lineIndex]! } })
  const result = await createRefund(w.s.orderId, [{ lineId: line.id, productId: line.productId, description: line.description, qty: 1, totalForeign: n(line.totalForeign), totalBase: n(line.totalBase), lineKind: 'sale' }], 'dialog', undefined, { internalBypassToken: INTERNAL_ACTION_BYPASS })
  assert.equal(result.success, true, result.success ? '' : result.error)
  await w.post()
}

test('one unit refunded on the order page and the rest by a case: the case takes what the order page left', { skip }, async () => {
  await withCaseRefunds({ ...units(4), vat: 0.2 }, async (w) => {
    await lineRounded(w, [20.83, 20.83, 20.83, 20.83], 0.2, 2, 0, 4.16)
    await asShopOrder(w)
    await byDialog(w, 0)
    const { asked, refundId } = await refundCase(w, await caseOf(w, [0, 1, 1, 1]), false)
    // The order page's refund of a shop order asks for its own 25.00.
    assert.equal(asked, '74.96')
    assert.equal(await taskGross(w, refundId), '74.96')
  })
})

test('goodwill takes up no penny unless it takes the last of the order', { skip }, async () => {
  await withCaseRefunds({ ...units(4), vat: 0.2 }, async (w) => {
    await lineRounded(w, [20.83, 20.83, 20.83, 20.83], 0.2, 2, 0, 4.16)
    const part = await refundCase(w, await caseOf(w, [0, 0, 0, 0], [{ kind: 'GOODWILL', agreedNet: 20.83 }]))
    assert.equal(part.asked, '25.00')
    const rest = await refundCase(w, await caseOf(w, [0, 0, 0, 0], [{ kind: 'GOODWILL', agreedNet: 62.49 }]))
    assert.equal(rest.asked, '74.96')
  })
})

test('an order a penny below its parts: a case pays the whole 20.83 and asks 24.99', { skip }, async () => {
  await withCaseRefunds({ ...units(1), vat: 0.2 }, async (w) => {
    await lineRounded(w, [20.83], 0.2, 2, 0, 4.17)
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { totalForeign: 24.99, totalBase: 24.99 } })
    const id = await caseOf(w, [1])
    const proposal = await preview(w, id)
    assert.deepEqual([proposal.totalForeign, proposal.grossForeign, proposal.warning], [20.83, '24.99', undefined])
    const { refundId } = await refundCase(w, id)
    assert.equal(await lineGross(w, refundId), 24.99)
    const { isRefundedInFull } = await import('@/lib/domain/returns/availability')
    assert.equal(await isRefundedInFull(w.db as never, w.s.orderId), true)
  })
})

test('an order partly paid with store credit: the task asks for the money and names the store credit', { skip }, async () => {
  await withCaseRefunds({ ...units(2), vat: 0.2 }, async (w) => {
    assert.equal(await lineRounded(w, [25, 25], 0.2, 2), 60)
    // 45 paid in money and 15 in store credit.
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { totalForeign: 45, totalBase: 45, storeCreditForeign: 15, storeCreditAssessment: 'ASSESSED' } })
    await asShopOrder(w)
    const id = await caseOf(w, [1, 1])
    assert.equal((await preview(w, id)).grossForeign, '60.00')
    const { refundId } = await refundCase(w, id, false)
    assert.match((await task(w, refundId))!.queryText, /Please refund 45\.00 GBP in money to the customer .* and give 15\.00 GBP as store credit there/)
  })
})

const CASES: Array<{ label: string; nets: number[]; vat: number; digits: number; lineTax?: number; money: OrderMoney; paid: number }> = [
  { label: 'EUR', nets: [20.83, 20.83, 20.83, 20.83], vat: 0.2, digits: 2, lineTax: 4.16, money: { currency: 'EUR', fx: 1.15 }, paid: 99.96 },
  { label: 'JPY', nets: [104, 104, 104, 104, 104], vat: 0.1, digits: 0, money: { currency: 'JPY', fx: 190 }, paid: 570 },
  { label: 'reverse charge', nets: [20.83, 20.83], vat: 0, digits: 2, money: { reverseCharge: true }, paid: 41.66 },
]
for (const entry of CASES) {
  test(`what is asked for everything is what was paid: ${entry.label}`, { skip }, async () => {
    await withCaseRefunds({ ...units(entry.nets.length), vat: entry.vat, ...entry.money }, async (w) => {
      assert.equal(await lineRounded(w, entry.nets, entry.vat, entry.digits, 0, entry.lineTax), entry.paid)
      await asShopOrder(w)
      const { asked, refundId } = await refundCase(w, await caseOf(w, every(entry.nets.length)), false)
      assert.equal(Number(asked), entry.paid)
      assert.equal(Number(await taskGross(w, refundId)), entry.paid)
    })
  })
}

test('two VAT rates: unit by unit the refunds add up to what was paid', { skip }, async () => {
  await withCaseRefunds({ ...units(2), vat: 0.2, secondRate: 0.05 }, async (w) => {
    // 24.99 at 20% and 10.00 at 5% (9.52 and 0.48).
    for (const [index, net, tax] of [[0, 20.83, 4.16], [1, 9.52, 0.48]] as const) {
      await w.db.salesOrderLine.update({ where: { id: w.lines[index]! }, data: { unitPriceForeign: net, unitPriceBase: net, totalForeign: net, totalBase: net, taxForeign: tax, taxBase: tax } })
    }
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { subtotalForeign: 30.35, subtotalBase: 30.35, taxForeign: 4.64, taxBase: 4.64, totalForeign: 34.99, totalBase: 34.99 } })
    await w.batch()
    await w.ship([1, 1])
    await w.batch()
    const first = await refundCase(w, await caseOf(w, [1, 0]))
    const second = await refundCase(w, await caseOf(w, [0, 1]))
    assert.deepEqual([first.asked, second.asked], ['25.00', '9.99'])
  })
})

test('an EU scheme order: the case figure is that of its own lines, as before', { skip }, async () => {
  await withCaseRefunds({ ...units(4), vat: 0.2, scheme: 'IOSS' }, async (w) => {
    await lineRounded(w, [20.83, 20.83, 20.83, 20.83], 0.2, 2, 0, 4.16)
    const { asked, refundId } = await refundCase(w, await caseOf(w, every(4)), false)
    assert.equal(asked, '99.98')
    assert.equal(await lineGross(w, refundId), 99.98)
  })
})

test('a task raised with the earlier figure still is what the case shows and what a shop refund is matched to', { skip }, async () => {
  await withCaseRefunds({ ...units(4), vat: 0.2 }, async (w) => {
    await lineRounded(w, [20.83, 20.83, 20.83, 20.83], 0.2, 2, 0, 4.16)
    await asShopOrder(w)
    const id = await caseOf(w, every(4))
    const { refundId } = await refundCase(w, id, false)
    const held = await w.db.wmsOperatorTask.findFirstOrThrow({ where: { externalOrderId: refundId }, select: { id: true, payload: true } })
    const payload = held.payload as { shopRefund: Record<string, unknown> }
    await w.db.wmsOperatorTask.update({ where: { id: held.id }, data: { payload: { ...payload, shopRefund: { ...payload.shopRefund, grossForeign: '99.98' } } } })
    assert.equal(await shown(w, id), '99.98')
    const { readCaseShopState } = await import('@/lib/domain/sales/shop-refund-case-link')
    assert.deepEqual((await readCaseShopState(w.db as never, w.s.orderId))!.waiting.map((entry) => entry.due?.toFixed(2)), ['99.98'])
  })
})

test('two cases of one order requested at once: the written figures end on the order total', { skip }, async () => {
  await withCaseRefunds({ ...units(2), vat: 0.2 }, async (w) => {
    await lineRounded(w, [20.83, 20.83], 0.2, 2, 0, 4.16)
    const first = await caseOf(w, [1, 0])
    const second = await caseOf(w, [0, 1])
    const results = await Promise.allSettled([w.request(first, early), w.request(second, early)])
    await w.post()
    // The writer takes no second refund before the first is handed to accounting; whichever was refused is asked again.
    for (const [index, result] of results.entries()) if (result.status === 'rejected') await w.request(index === 0 ? first : second, early)
    await w.post()
    const ids = (await w.refunds()).map((refund) => refund.id)
    const figures = await (await import('@/lib/domain/returns/refund-gross')).readRefundGrossFromLines(w.db as never, ids)
    assert.equal([...figures.values()].reduce((sum, value) => sum + value.toNumber(), 0).toFixed(2), '49.98')
  })
})

test('with return cases switched off no case refund can be made, and a refund on the order page asks its own figure as before', { skip }, async () => {
  await withCaseRefunds({ ...units(2), vat: 0.2 }, async (w) => {
    await lineRounded(w, [20.83, 20.83], 0.2, 2, 0, 4.16)
    await asShopOrder(w)
    const id = await caseOf(w, [1, 0])
    const key = 'return_cases_enabled'
    const before = await w.db.setting.findUnique({ where: { key } })
    await w.db.setting.upsert({ where: { key }, create: { key, value: 'false' }, update: { value: 'false' } })
    try {
      await assert.rejects(() => w.request(id, early), /switched off/)
      await byDialog(w, 1)
      const refund = (await w.refunds())[0]!
      assert.equal(await taskGross(w, refund.id), '25.00')
    } finally {
      if (before) await w.db.setting.update({ where: { key }, data: { value: before.value } })
      else await w.db.setting.deleteMany({ where: { key } })
    }
  })
})

test('the credit note of the case refund that closes the order totals the 99.96 the page and the task say', { skip }, async () => {
  await withCaseRefunds({ ...units(4), vat: 0.2 }, async (w) => {
    await lineRounded(w, [20.83, 20.83, 20.83, 20.83], 0.2, 2, 0, 4.16)
    const { taxType } = (await w.db.salesOrderLine.findFirstOrThrow({ where: { orderId: w.s.orderId }, select: { taxRate: { select: { accountingTaxType: true } } } }).then((line) => ({ taxType: line.taxRate!.accountingTaxType! })))
    const { replaceXeroTaxRateList } = await import('@/lib/connectors/xero/tax-rate-store')
    const { TAX_RATE_DRIFT_LAST_CHECKED_SETTING } = await import('@/lib/connectors/xero/tax-rate-drift-sweeper')
    const rounding = 'xero_rounding_difference_account'
    const previous = await w.db.setting.findUnique({ where: { key: rounding } })
    const now = new Date()
    try {
      await w.db.setting.upsert({ where: { key: rounding }, create: { key: rounding, value: '860' }, update: { value: '860' } })
      await w.db.accountingToken.deleteMany({ where: { connector: 'xero' } })
      await w.db.accountingToken.create({ data: { connector: 'xero', accessToken: 'test', expiresAt: new Date(now.getTime() + 3_600_000), tenantId: 'tenant-closing-gross' } })
      await w.db.$transaction(async (tx) => {
        await replaceXeroTaxRateList(tx, {
          tenantId: 'tenant-closing-gross', fetchedAt: now,
          rows: [{ taxType, name: taxType, status: 'ACTIVE', reportTaxType: null, effectiveRate: '20.000000', displayTaxRate: '20.000000', components: [], canApply: { assets: false, equity: false, expenses: false, liabilities: false, revenue: true } }],
        })
        await tx.setting.upsert({ where: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING }, create: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING, value: now.toISOString() }, update: { value: now.toISOString() } })
      })
      const invoiceId = `INV-${randomUUID().slice(0, 8)}`
      await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { accountingInvoiceId: invoiceId } })
      await w.db.accountingSyncLog.create({
        data: {
          connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: w.s.orderId, externalTransactionId: invoiceId,
          payload: { lines: w.lines.map(() => ({ description: 'item', quantity: 1, unitAmount: 20.83, accountCode: '4000', taxType })), lineAmountsIncludeTax: false, orderTotal: 99.96 },
        },
      })
      const { asked, refundId } = await refundCase(w, await caseOf(w, every(4)))
      assert.equal(asked, '99.96')
      const note = await w.db.accountingSyncLog.findFirstOrThrow({ where: { type: 'CREDIT_NOTE', referenceId: refundId }, select: { payload: true } })
      assert.equal((note.payload as { orderTotal?: number }).orderTotal, 99.96)
    } finally {
      await w.db.accountingSyncLog.deleteMany({ where: { referenceId: w.s.orderId, type: 'SALES_INVOICE' } })
      await w.db.accountingToken.deleteMany({ where: { connector: 'xero' } })
      await w.db.xeroTaxRate.deleteMany({ where: { tenantId: 'tenant-closing-gross' } })
      await w.db.xeroTaxRateList.deleteMany({ where: { tenantId: 'tenant-closing-gross' } })
      await w.db.setting.deleteMany({ where: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING } })
      if (previous) await w.db.setting.update({ where: { key: rounding }, data: { value: previous.value } })
      else await w.db.setting.deleteMany({ where: { key: rounding } })
    }
  })
})

test('an order two pennies below its parts whose whole net went back leaves no case waiting for money', { skip }, async () => {
  // The shop refund by amount, and one written on the other three lines only, which leaves the case's own line unpaid.
  for (const onOtherLines of [false, true]) {
    await withCaseRefunds({ ...units(4), vat: 0.2 }, async (w) => {
      await lineRounded(w, [20.83, 20.83, 20.83, 20.83], 0.2, 2, 0, 4.17)
      // 83.30 without VAT, its four lines 83.32: the ceiling for a refund is two pennies above the order.
      await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { totalForeign: 99.98, totalBase: 99.98 } })
      const waiting = await caseOf(w, only(4, 0))
      const { createRefund } = await import('@/app/actions/sales')
      const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
      const row = (lineId: string | null, money: number) => ({ lineId, productId: null, description: 'Shop refund', qty: 0, totalForeign: money, totalBase: money, lineKind: 'sale' as const })
      const rows = onOtherLines ? [row(w.lines[1]!, 27.77), row(w.lines[2]!, 27.77), row(w.lines[3]!, 27.76)] : [row(null, 83.30)]
      // A shop refund is recorded whatever a case claims.
      const made = await createRefund(w.s.orderId, rows, 'shop', undefined, { internalBypassToken: INTERNAL_ACTION_BYPASS, externalRefundId: 700_000 + Math.floor(Math.random() * 200_000) })
      assert.equal(made.success, true, made.success ? '' : made.error)
      await w.post()
      const { isRefundedInFull } = await import('@/lib/domain/returns/availability')
      assert.equal(await isRefundedInFull(w.db as never, w.s.orderId), true)
      const { ORDER_ROOM_SELECT, orderRoom } = await import('@/lib/domain/returns/case-cover')
      const room = orderRoom(await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: ORDER_ROOM_SELECT }))
      assert.deepEqual([room.money(null), room.money(w.lines[0]!), room.itemMoney(null), room.shipping()], [false, false, false, false])
      if ((await w.db.returnCase.findUniqueOrThrow({ where: { id: waiting }, select: { openQuestion: true } })).openQuestion) {
        await w.goodsIn.resolveReturnCaseQuestion({ caseId: waiting, actor: { userId: null, checkedPermission: 'sales.process' } as never })
      }
      assert.notEqual((await w.db.returnCase.findUniqueOrThrow({ where: { id: waiting }, select: { stage: true } })).stage, 'REFUND_DUE')
      // The case never pays the two pennies above the order's own total.
      const offered = await preview(w, waiting).then((proposal) => proposal.totalForeign, (error: Error) => error.message)
      assert.match(String(offered), /already been paid back/)
    })
  }
})
