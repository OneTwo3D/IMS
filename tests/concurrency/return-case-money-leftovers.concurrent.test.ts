/**
 * Smaller money faults of return cases: goodwill kept within what the items were paid, the check with VAT, claims that have to stay
 * payable after goodwill, the texts a person reads and the figures the screens and the shop task show. Prices are 10 a unit and a
 * unit costs 4.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { mockRequestEnvironment, withCaseRefunds, RUN, type CaseRefundWorld } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN
const n = (value: unknown) => Number(value ?? 0)
const r2 = (value: number) => Math.round(value * 100) / 100
const five = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }] }
const two = { lines: [5, 5], layers: [{ wh: 'A' as const, qty: 10, cost: 4 }] }
const early = { payBeforeGoods: { reason: 'agreed' } }
type Amount = { kind: 'GOODWILL' | 'SHIPPING'; agreedNet: number; salesOrderLineId?: string | null }
const goodwill = (value: number, salesOrderLineId?: string | null): Amount => ({ kind: 'GOODWILL', agreedNet: value, salesOrderLineId })
const shipping = (value: number): Amount => ({ kind: 'SHIPPING', agreedNet: value })

/** All units sent and booked in the books. */
async function sent(w: CaseRefundWorld) {
  await w.batch()
  await w.ship(w.lines.map(() => 5))
  await w.batch()
}

/** A case for units of each line and for money, approved. */
async function caseOf(w: CaseRefundWorld, units: number[], amounts: Amount[] = [], agreed?: number) {
  const { openReturnCase, approveReturnCase } = await import('@/lib/domain/returns/service')
  const opened = await openReturnCase({
    orderId: w.s.orderId, kind: 'UNKNOWN', idempotencyKey: randomUUID(), amounts,
    lines: units.flatMap((qty, index) => (qty > 0 ? [{ salesOrderLineId: w.lines[index]!, qty }] : [])),
  }, 'SUPPORT', new Date(), w.db)
  const rows = await w.db.returnCaseLine.findMany({ where: { caseId: opened.id }, select: { id: true } })
  await approveReturnCase(opened.id, { actorId: null, lines: rows.map((row) => ({ caseLineId: row.id, route: 'RETURN' as const, ...(agreed === undefined ? {} : { agreedNet: agreed }) })) }, new Date(), w.db)
  return opened.id
}

const today = () => new Date().toISOString().slice(0, 10)

/** Requests, pays and posts a case's refund; says what it came to without VAT. */
async function paid(w: CaseRefundWorld, caseId: string) {
  const made = await w.request(caseId, early)
  await w.post()
  const got = r2(n((await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: made.refundId }, select: { totalForeign: true } })).totalForeign))
  if (got > 0) {
    const { markCaseRefundPaid } = await import('@/lib/domain/returns/case-refund-payment')
    await markCaseRefundPaid({ caseId, refundId: made.refundId, day: today(), reference: 'bank', actorId: null, paidIn: 'BANK' })
    await w.post()
  }
  return got
}

const preview = async (w: CaseRefundWorld, caseId: string, how: Record<string, unknown> = early) =>
  (await import('@/lib/domain/returns/case-refund')).previewCaseRefund(caseId, how)
const stageOf = async (w: CaseRefundWorld, caseId: string) => (await w.db.returnCase.findUniqueOrThrow({ where: { id: caseId }, select: { stage: true } })).stage
const restage = async (w: CaseRefundWorld, caseId: string) => {
  const { restageReturnCase } = await import('@/lib/domain/returns/stage')
  await w.db.$transaction((tx) => restageReturnCase(tx as never, caseId, { code: 'order_edited', now: new Date() }))
}

test('goodwill is never paid out of the shipping money: it is lowered to what the items were paid, and a typed figure above it is refused', { skip }, async () => {
  await withCaseRefunds({ ...five, shipping: 10, discount: 10 }, async (w) => {
    await sent(w)
    const id = await caseOf(w, [0], [goodwill(8)])
    await w.stated(id, 45) // 50 of lines at list price, 40 paid for them after the discount
    const shown = await preview(w, id)
    assert.deepEqual([shown.totalForeign, shown.goodwillReduced], [40, true])
    const key = shown.rows[0]!.key
    await assert.rejects(() => preview(w, id, { amounts: { [key]: 40.01 } }), /Only .* left|left of what the items/)
    assert.equal(await paid(w, id), 40)
    assert.equal(await stageOf(w, id), 'CLOSED')
    assert.equal(await paid(w, await caseOf(w, [0], [shipping(10)])), 10)
  })
})

test('a case whose goodwill has no items money left to come from is closed, not left as a refund to pay', { skip }, async () => {
  await withCaseRefunds({ ...five, shipping: 10 }, async (w) => {
    await sent(w)
    const id = await caseOf(w, [0], [goodwill(8)])
    // The order's money comes down to the shipping's 10 alone (as money given back elsewhere would leave it).
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { totalForeign: 10, totalBase: 10 } })
    await assert.rejects(() => w.request(id), /Nothing is left to refund on this case/)
    await restage(w, id)
    assert.equal(await stageOf(w, id), 'CLOSED')
  })
})

test('units and shipping claimed in one case after goodwill are approved and paid', { skip }, async () => {
  await withCaseRefunds({ ...five, shipping: 10 }, async (w) => {
    await sent(w)
    assert.equal(await paid(w, await caseOf(w, [0], [goodwill(20)])), 20)
    assert.equal(await paid(w, await caseOf(w, [5], [shipping(10)])), 40)
  })
})

test('shipping can still be claimed while units of a line used up by goodwill are not booked in', { skip }, async () => {
  await withCaseRefunds({ ...two, shipping: 10 }, async (w) => {
    await sent(w)
    assert.equal(await paid(w, await caseOf(w, [0, 0], [goodwill(50, w.lines[0]!)])), 50)
    await caseOf(w, [5, 0])
    await caseOf(w, [0, 5])
    assert.equal(await paid(w, await caseOf(w, [0, 0], [shipping(10)])), 10)
  })
})

test('units whose money has already gone back say so, not that the goods are not booked in', { skip }, async () => {
  await withCaseRefunds(two, async (w) => {
    await sent(w)
    assert.equal(await paid(w, await caseOf(w, [0, 0], [goodwill(50, w.lines[0]!)])), 50)
    const used = await caseOf(w, [5, 0])
    await assert.rejects(() => w.request(used), /^.*Nothing is left to refund on these items: their money has already been paid back\./)
    const other = await caseOf(w, [0, 2])
    await assert.rejects(() => w.request(other), /the goods are not booked in/)
  })
})

test('a refund that pays less than the item price says so', { skip }, async () => {
  await withCaseRefunds(two, async (w) => {
    await sent(w)
    const full = await caseOf(w, [0, 2])
    assert.equal((await preview(w, full)).reduced, undefined)
    assert.equal(await paid(w, await caseOf(w, [0, 0], [goodwill(30, w.lines[0]!)])), 30)
    const part = await preview(w, await caseOf(w, [4, 0]))
    assert.deepEqual([part.totalForeign, part.reduced, part.goodwillReduced], [20, true, undefined])
  })
})

test('with VAT a refund never pays back more than the customer paid', { skip }, async () => {
  await withCaseRefunds({ ...two, discount: 50, vat: 0.2 }, async (w) => {
    // The second line carries no VAT and the discount is not split by rate: 50 was paid, 5 of it VAT.
    const zero = await w.db.taxRate.create({ data: { name: `zero ${randomUUID().slice(0, 8)}`, rate: 0, usedFor: 'SALES', accountingTaxType: `Z_${randomUUID().slice(0, 8)}`, active: true } })
    try {
      await w.db.salesOrderLine.update({ where: { id: w.lines[1]! }, data: { taxRateId: zero.id, taxForeign: 0, taxBase: 0 } })
      await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { taxForeign: 5, taxBase: 5, totalForeign: 50, totalBase: 50 } })
      await sent(w)
      // 45 agreed for units of the taxed line is 54 with VAT, and 50 was paid.
      const id = await caseOf(w, [5, 0], [], 45)
      const shown = await preview(w, id)
      assert.match(shown.warning ?? '', /With VAT this would pay back 4\.00 more than the customer paid\. Lower one of the amounts\./)
      await assert.rejects(() => w.request(id, early), /With VAT this would pay back 4\.00 more/)
      assert.equal(await w.db.salesOrderRefund.count({ where: { orderId: w.s.orderId } }), 0)
      // Lowered, it is requested: 40 is 48 with VAT.
      const made = await w.request(id, { ...early, amounts: { [shown.rows[0]!.key]: 40 } })
      assert.ok(made.refundId)
      // And what stands counts: 2 more net of the untaxed line is the most that is left.
      const rest = await caseOf(w, [0, 0], [goodwill(3, w.lines[1]!)])
      assert.match((await preview(w, rest)).warning ?? '', /pay back 1\.00 more/)
    } finally {
      await w.db.taxRate.update({ where: { id: zero.id }, data: { active: false } })
    }
  })
})

/**
 * 50 was paid, 5 of it VAT; the second line carries none. `rest` is a case for 3 of that line, after `before` has put an earlier refund
 * on the order: the warning of that case is what the check says of the two together.
 */
async function afterEarlier(before: (w: CaseRefundWorld, zeroRate: string) => Promise<void>) {
  let warning: string | undefined
  await withCaseRefunds({ ...two, discount: 50, vat: 0.2 }, async (w) => {
    const zero = await w.db.taxRate.create({ data: { name: `zero ${randomUUID().slice(0, 8)}`, rate: 0, usedFor: 'SALES', accountingTaxType: `Z_${randomUUID().slice(0, 8)}`, active: true } })
    try {
      await w.db.salesOrderLine.update({ where: { id: w.lines[1]! }, data: { taxRateId: zero.id, taxForeign: 0, taxBase: 0 } })
      await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { taxForeign: 5, taxBase: 5, totalForeign: 50, totalBase: 50 } })
      await sent(w)
      await before(w, zero.id)
      const rest = await caseOf(w, [0, 0], [goodwill(3, w.lines[1]!)])
      warning = (await preview(w, rest)).warning
    } finally {
      await w.db.taxRate.update({ where: { id: zero.id }, data: { active: false } })
    }
  })
  return warning
}

/** A case refund of 40 net (48 with VAT) whose stored rates are lost, with the payment recorded or not. */
const unpricedCaseRefund = (paidGross: number | null) => async (w: CaseRefundWorld) => {
  const made = await w.request(await caseOf(w, [5, 0], [], 40), early)
  await w.db.salesOrderRefundLine.updateMany({ where: { refundId: made.refundId }, data: { postedTaxRate: null } })
  await w.db.salesOrderRefund.update({ where: { id: made.refundId }, data: { paidGrossForeign: paidGross } })
}

/** A refund made outside the cases: 40, on the taxed line. */
const elsewhere = (data: Record<string, unknown> = {}, line: Record<string, unknown> = {}) => async (w: CaseRefundWorld) => {
  await w.db.salesOrderRefund.create({ data: {
    orderId: w.s.orderId, totalForeign: 40, totalBase: 40, totalsBasis: 'NET', ...data,
    lines: { create: [{ salesOrderLineId: w.lines[0]!, description: 'elsewhere', qty: 0, unitPriceBase: 0, totalForeign: 40, totalBase: 40, ...line }] },
  } })
}

test('the check with VAT counts an earlier case refund it cannot price at what was paid, never at nothing', { skip }, async () => {
  assert.match(await afterEarlier(unpricedCaseRefund(48)) ?? '', /pay back 1\.00 more/)
  assert.equal(await afterEarlier(unpricedCaseRefund(null)), undefined)
})

test('the check with VAT puts VAT on an earlier net refund without stored rates, and only where there was VAT', { skip }, async () => {
  assert.match(await afterEarlier(elsewhere()) ?? '', /pay back 1\.00 more/)
  // Already with VAT, stated by the shop, or reverse charged: taken as it stands.
  assert.equal(await afterEarlier(elsewhere({ totalsBasis: 'GROSS' })), undefined)
  assert.equal(await afterEarlier(elsewhere({ statedGrossForeign: 40 })), undefined)
  assert.equal(await afterEarlier(elsewhere({}, { reverseCharge: true })), undefined)
})

test('the check with VAT compares at least the net where the VAT of the new refund cannot be worked out', { skip }, async () => {
  const unknown = (paidGross: number) => async (w: CaseRefundWorld, zeroRate: string) => {
    await unpricedCaseRefund(paidGross)(w)
    await w.db.taxRate.update({ where: { id: zeroRate }, data: { accountingTaxType: null } })
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { taxRateName: null } })
  }
  assert.match(await afterEarlier(unknown(48)) ?? '', /pay back 1\.00 more/)
  assert.equal(await afterEarlier(unknown(47)), undefined)
})

test('the check with VAT lets an order be refunded unit by unit in full, half pennies and all', { skip }, async () => {
  await withCaseRefunds({ ...five, vat: 0.175, discount: 0.09 }, async (w) => {
    await sent(w)
    for (let unit = 0; unit < 5; unit++) assert.ok(await paid(w, await caseOf(w, [1])) > 0)
  })
})

/**
 * One unit per line at these net prices, the VAT of each line (and of shipping) rounded by itself, as the shop rounds it. `lineTax` is
 * for prices entered with VAT: 24.99 is 20.83 and 4.16.
 */
async function lineRounded(w: CaseRefundWorld, nets: number[], vat: number, digits: number, shippingNet = 0, lineTax?: number) {
  const round = (value: number) => Number(value.toFixed(digits))
  for (const [index, net] of nets.entries()) {
    const tax = lineTax ?? round(net * vat)
    await w.db.salesOrderLine.update({ where: { id: w.lines[index]! }, data: { unitPriceForeign: net, unitPriceBase: net, totalForeign: net, totalBase: net, taxForeign: tax, taxBase: tax } })
  }
  const net = round(nets.reduce((sum, value) => sum + value, 0))
  const tax = round(nets.reduce((sum, value) => sum + (lineTax ?? round(value * vat)), 0) + round(shippingNet * vat))
  const total = round(net + shippingNet + tax)
  await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: {
    subtotalForeign: net, subtotalBase: net, shippingForeign: shippingNet, shippingBase: shippingNet, taxForeign: tax, taxBase: tax, totalForeign: total, totalBase: total,
  } })
  await w.batch()
  await w.ship(nets.map(() => 1))
  await w.batch()
  return total
}

for (const [label, nets, vat, shippingNet, currency, paidTotal, lineTax] of [
  ['four lines at 24.99 with VAT', [20.83, 20.83, 20.83, 20.83], 0.2, 0, 'GBP', 99.96, 4.16],
  ['five lines at 10.02 net', [10.02, 10.02, 10.02, 10.02, 10.02], 0.2, 0, 'GBP', 60.1, undefined],
  ['three lines and shipping', [20.83, 20.83, 20.83], 0.2, 4.16, 'GBP', 79.96, 4.16],
  ['five yen lines', [104, 104, 104, 104, 104], 0.1, 0, 'JPY', 570, undefined],
] as const) {
  test(`everything is refunded at once although the VAT was rounded line by line: ${label}`, { skip }, async () => {
    await withCaseRefunds({ lines: nets.map(() => 1), layers: [{ wh: 'A', qty: nets.length, cost: 4 }], vat, currency, fx: currency === 'JPY' ? 190 : 1 }, async (w) => {
      assert.equal(await lineRounded(w, [...nets], vat, currency === 'JPY' ? 0 : 2, shippingNet, lineTax), paidTotal)
      const id = await caseOf(w, nets.map(() => 1), shippingNet ? [shipping(shippingNet)] : [])
      assert.equal((await preview(w, id)).warning, undefined)
      assert.ok((await w.request(id, early)).refundId)
    })
  })
}

test('the last of four units is refunded although the VAT was rounded line by line, and a penny more than the rounding can make is refused', { skip }, async () => {
  await withCaseRefunds({ lines: [1, 1, 1, 1], layers: [{ wh: 'A', qty: 4, cost: 4 }], vat: 0.2 }, async (w) => {
    await lineRounded(w, [20.83, 20.83, 20.83, 20.83], 0.2, 2, 0, 4.16)
    const one = (index: number) => [0, 1, 2, 3].map((line) => (line === index ? 1 : 0))
    for (let index = 0; index < 3; index += 1) assert.ok(await paid(w, await caseOf(w, one(index))) > 0)
    const last = await caseOf(w, one(3))
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { totalForeign: 99.95 } })
    assert.match((await preview(w, last)).warning ?? '', /pay back 0\.03 more/)
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { totalForeign: 99.96 } })
    assert.equal(await paid(w, last), 20.83)
  })
})

test('the "Refund in WooCommerce" task asks for the figure the case page shows, also on half pennies', { skip }, async () => {
  await withCaseRefunds(five, async (w) => {
    await sent(w)
    const orderNumber = String(Number.parseInt(randomUUID().replace(/\D/g, '').padEnd(8, '1').slice(0, 8), 10))
    await w.db.shoppingOrderLink.create({ data: { orderId: w.s.orderId, connector: 'woocommerce', externalOrderId: orderNumber } })
    const figures: Array<[string | null, string | null]> = []
    for (let i = 0; i < 2; i += 1) {
      const id = await caseOf(w, [0], [goodwill(8)])
      await w.stated(id, 8.425)
      const shown = (await preview(w, id)).grossForeign
      const { refundId } = await w.request(id)
      await w.post()
      const task = await w.db.wmsOperatorTask.findFirstOrThrow({ where: { externalOrderId: refundId, reason: 'SHOP_REFUND_DUE' }, select: { payload: true } })
      figures.push([shown, (task.payload as { shopRefund: { grossForeign: string } }).shopRefund.grossForeign])
    }
    assert.deepEqual(figures, [['8.43', '8.43'], ['8.42', '8.42']])
  })
})

for (const [currency, fx] of [['GBP', 1], ['JPY', 190]] as const) {
  test(`the list, the case page and the request show the same amount with an order discount (${currency})`, { skip }, async () => {
    await withCaseRefunds({ ...five, discount: 7, vat: 0.1, fx, currency }, async (w) => {
      await sent(w)
      const id = await caseOf(w, [1])
      const { readReturnCaseDetail } = await import('@/lib/domain/returns/detail')
      const { listReturnCasesOf, returnCaseContext } = await import('@/lib/domain/returns/list')
      const context = await returnCaseContext(w.db, new Date(), 'Europe/London')
      const detail = (await readReturnCaseDetail(w.db, id, context))!
      const listed = (await listReturnCasesOf(w.db, { orderId: w.s.orderId }, context)).rows[0]!
      const asked = Number((await preview(w, id)).grossForeign)
      assert.equal(asked, currency === 'JPY' ? 10 : 9.46)
      assert.deepEqual([Number(detail.total), Number(detail.items[0]!.amount), Number(listed.amount)], [asked, asked, asked])
    })
  })
}

test('withdrawing a request after the rest of the order was shipped warns that the units are not reserved again', { skip }, async () => {
  await withCaseRefunds(five, async (w) => {
    await w.batch()
    const caseId = await w.open('CANCEL', 2)
    const { refundId } = await w.request(caseId)
    await w.batch()
    await w.ship([3])
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { status: 'SHIPPED' } })
    const { withdrawCaseRefund } = await import('@/lib/domain/returns/case-refund-withdraw')
    const result = await withdrawCaseRefund({ caseId, refundId, actorId: null })
    assert.equal(result.warning, 'The order is already marked as shipped, so these units were not reserved again. Send them by hand, or cancel them in a new case.')
    const { completeOwedWithdrawalFollowUps } = await import('@/lib/domain/returns/case-refund-withdraw')
    assert.equal((await completeOwedWithdrawalFollowUps({ olderThanMs: 0 })).newlyOwed, 0)
    assert.equal(await w.db.activityLog.count({ where: { entityId: w.s.orderId, action: 'refund_withdraw_followup_failed' } }), 0)
  })
})

test('a case on a cancelled order says IMS cannot refund it from the case', { skip }, async () => {
  await withCaseRefunds(five, async (w) => {
    await w.batch()
    const id = await w.open('CANCEL', 2)
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { status: 'CANCELLED' } })
    await assert.rejects(() => w.request(id), /The order is cancelled, so IMS cannot refund it from this case\. If its invoice is already in the accounting system, credit it there by hand; the task on the order says how\./)
  })
})
