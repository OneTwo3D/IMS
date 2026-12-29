import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import './no-warehouse-connected'
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { canRefundOrder } from '@/lib/domain/sales/fulfilment-summary'
import { buildRefundRequest } from '@/lib/domain/sales/sales-order-money-view'
import { openShopRefundRig, shopRefundScenario, type ShopRefundScenario } from './shop-refund-fixtures'

/**
 * AN UNSHIPPED ORDER WITHOUT A SHOP LINK, ITS INVOICE POSTED: Cancel waits for a refund, so the order page offers one. Through the
 * page's own rule and request builder and the app's own refund and status actions: the refund (shipping included) and the cancel
 * leave the receivable, sales, VAT, 2100, 1210 and 1200 at zero and nothing reserved.
 * The same page gives the shipping charge back on any order that still has it to refund, shipped or marked fully refunded included.
 * 5 ordered at 10, cost 4, VAT 20%, discount 5, shipping 6: invoice net 51, gross 61.20. Real Postgres.
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

const session = { user: { id: '00000000-0000-4000-8000-0000000000c7', role: 'ADMIN' } }
const permitted = async () => session
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined, unstable_cache: (fn: unknown) => fn } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: permitted, requireInternalUser: permitted, requireRole: permitted, requireFreshPermission: permitted, requireAuth: permitted, freshAuthFailureResult: () => null } })
mock.module('@/lib/auth', { namedExports: { auth: async () => session } })

test.after(async () => {
  if (skip) return
  const { db } = await import('@/lib/db')
  await db.$disconnect()
})

const actions = () => import('@/app/actions/sales')
const VAT = 0.2
const round2 = (value: number) => Math.round(value * 100) / 100 + 0

type Options = { unpaid?: true; unpaidUnnumbered?: true; noInvoice?: true; link?: 'imported' | 'hand'; cases?: true; batchLater?: true; large?: true }

async function withOrder(options: Options, body: (s: ShopRefundScenario) => Promise<void>) {
  const s = await shopRefundScenario(await openShopRefundRig(), {})
  const db = s.db
  let rateId: string | undefined
  const casesBefore = await db.setting.findUnique({ where: { key: 'return_cases_enabled' } })
  try {
    await db.user.upsert({ where: { id: session.user.id }, create: { id: session.user.id, email: 'refund-before-cancel@example.invalid', name: 'refund before cancel', passwordHash: 'x' }, update: {} })
    const rate = await db.taxRate.create({ data: { name: `rbc ${s.orderId}`, rate: VAT, accountingTaxType: `RBC_${s.orderId.slice(-8)}`, usedFor: 'SALES' }, select: { id: true, name: true } })
    rateId = rate.id
    await db.salesOrderLine.updateMany({ where: { orderId: s.orderId }, data: { taxRateId: rate.id, taxForeign: 50 * VAT, taxBase: 50 * VAT } })
    const unpaid = options.unpaid || options.unpaidUnnumbered
    await db.salesOrder.update({
      where: { id: s.orderId },
      data: {
        taxRateName: rate.name, taxRatePercent: VAT, shippingForeign: 6, shippingBase: 6, discountAmount: 5,
        taxForeign: 10.2, taxBase: 10.2, totalForeign: 61.2, totalBase: 61.2,
        invoiceNumber: options.unpaidUnnumbered ? null : `INV-${s.orderId}`,
        ...(unpaid ? { paidAt: null, status: 'PENDING_PAYMENT' as const } : {}),
      },
    })
    // Goods 6,000.00 and shipping 5.99, no discount: VAT 1,201.20, gross 7,207.19. The shipping is under 0.1% of the order.
    if (options.large) {
      await db.salesOrderLine.updateMany({ where: { orderId: s.orderId }, data: { unitPriceForeign: 1200, unitPriceBase: 1200, totalForeign: 6000, totalBase: 6000, taxForeign: 1200, taxBase: 1200 } })
      await db.salesOrder.update({
        where: { id: s.orderId },
        data: {
          subtotalForeign: 6000, subtotalBase: 6000, shippingForeign: 5.99, shippingBase: 5.99, discountAmount: 0,
          taxForeign: 1201.2, taxBase: 1201.2, totalForeign: 7207.19, totalBase: 7207.19,
        },
      })
    }
    if (!options.noInvoice) {
      await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: s.orderId, payload: {} } })
    }
    if (options.link) {
      await db.shoppingOrderLink.create({ data: { orderId: s.orderId, connector: 'woocommerce', externalOrderId: s.orderId, handLinked: options.link === 'hand' } })
    }
    if (options.cases) await db.setting.upsert({ where: { key: 'return_cases_enabled' }, create: { key: 'return_cases_enabled', value: 'true' }, update: { value: 'true' } })
    else await db.setting.deleteMany({ where: { key: 'return_cases_enabled' } })
    if (!options.batchLater) await s.batch()
    await body(s)
  } finally {
    if (casesBefore) await db.setting.upsert({ where: { key: casesBefore.key }, create: { key: casesBefore.key, value: casesBefore.value }, update: { value: casesBefore.value } })
    else await db.setting.deleteMany({ where: { key: 'return_cases_enabled' } })
    await db.wmsOrderPushLink.deleteMany({ where: { orderId: s.orderId } })
    await db.shoppingOrderLink.deleteMany({ where: { orderId: s.orderId } })
    await db.accountingSyncLog.deleteMany({ where: { OR: [{ referenceId: s.orderId }, { type: 'ALLOCATION_REVERSAL' }] } })
    await s.clean()
    if (rateId) await db.taxRate.delete({ where: { id: rateId } })
    await db.user.deleteMany({ where: { id: session.user.id } })
  }
}

const post = (s: ShopRefundScenario) => s.db.accountingSyncLog.updateMany({ where: { status: 'PENDING' }, data: { status: 'SYNCED' } })

/** What the order page asks: whether it shows Refund, and what its dialog would send. */
async function page(s: ShopRefundScenario) {
  const order = (await (await actions()).getSalesOrder(s.orderId))!
  const prior = order.refunds.flatMap((refund) => refund.lines)
  return {
    order,
    offered: canRefundOrder({
      status: order.status, refundStatus: order.refundStatus, partlyShipped: order.partlyShipped === true, exchangeOffered: false,
      refundBeforeCancel: order.refundBeforeCancel,
      amountLeft: (order.refundAmountLeft ?? 0) > 0,
      booked: { hasPayment: order.payments.some((payment) => !payment.refundId), hasInvoice: Boolean(order.invoiceNumber), paidAt: order.paidAt ? new Date(order.paidAt) : null },
    }),
    shippingLeft: order.refundShippingLeft ?? 0,
    request: (qty: number, shippingNet: number) => {
      // Built as the page builds it (moneyViewOrderOf).
      const moneyOrder = {
        pricesIncludeVat: order.amountsIncludeVat, taxRatePercent: order.taxRatePercent, subtotalForeign: order.subtotalForeign, discountAmount: order.discountAmount,
        shippingForeign: order.shippingForeign, taxForeign: order.taxForeign, totalForeign: order.totalForeign, fxRateToBase: order.fxRateToBase,
        currencyMinorUnits: order.currencyMinorUnits, priorRefundLines: prior, discount: { amount: order.discountAmount, amountsIncludeVat: order.amountsIncludeVat }, lines: order.lines,
      }
      return buildRefundRequest(moneyOrder, [{ lineId: s.lineId, qty }], shippingNet)
    },
  }
}

async function refund(s: ShopRefundScenario, qty: number, withShipping: boolean) {
  const shown = await page(s)
  assert.equal(shown.offered, true, 'the page offers Refund')
  const request = shown.request(qty, withShipping ? shown.shippingLeft : 0)
  const result = await (await actions()).createRefund(s.orderId, request.lines, 'Customer refund')
  assert.equal(result.success, true, result.error)
  assert.equal(result.recordedNetForeign, request.total.net, 'what was previewed is what was recorded')
  await post(s)
  return request
}

const cancel = async (s: ShopRefundScenario) => (await actions()).updateSalesOrderStatus(s.orderId, 'CANCELLED')

type Line = { accountCode?: string; debit?: number; credit?: number; quantity?: number; unitAmount?: number; taxRatePosted?: number }

/** DR less CR over the invoice (net 51, VAT 10.20), every journal and every credit note; and what is still held. */
async function books(s: ShopRefundScenario) {
  const refundIds = (await s.db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, select: { id: true } })).map((row) => row.id)
  const rows = await s.db.accountingSyncLog.findMany({
    where: { status: 'SYNCED', type: { not: 'SALES_INVOICE' }, OR: [{ referenceId: { in: refundIds } }, { type: { in: ['DAILY_BATCH_REVENUE_DEFERRAL', 'DAILY_BATCH_INVENTORY_ALLOC', 'ALLOCATION_REVERSAL'] } }] },
    select: { type: true, payload: true },
  })
  const lines = (type: (value: string) => boolean) => rows.filter((row) => type(row.type)).flatMap((row) => (row.payload as { lines?: Line[] }).lines ?? [])
  const account = (code: string) => lines((type) => type !== 'CREDIT_NOTE').filter((line) => line.accountCode === code).reduce((sum, line) => sum + (line.debit ?? 0) - (line.credit ?? 0), 0)
  const credited = lines((type) => type === 'CREDIT_NOTE')
  const creditNet = credited.reduce((sum, line) => sum + line.quantity! * line.unitAmount!, 0)
  const creditVat = credited.reduce((sum, line) => sum + line.quantity! * line.unitAmount! * line.taxRatePosted!, 0)
  return {
    receivable: round2(61.2 - creditNet - creditVat),
    sales: round2(-51 + creditNet + account('4000')),
    vat: round2(-10.2 + creditVat),
    unearned: round2(account('2100')),
    allocated: round2(account('1210')),
    inventory: round2(account('1200')),
    reserved: (await s.stockNow())[0]!.reserved,
    allocations: await s.db.orderAllocation.count({ where: { orderId: s.orderId } }),
  }
}
const ZERO = { receivable: 0, sales: 0, vat: 0, unearned: 0, allocated: 0, inventory: 0, reserved: 0, allocations: 0 }

async function cancelAndClose(s: ShopRefundScenario) {
  const cancelled = await cancel(s)
  assert.equal(cancelled.success, true, cancelled.error)
  await s.batch()
  await post(s)
  assert.deepEqual(await books(s), ZERO)
}

type Situation = { name: string; options?: Options; prepare?: (s: ShopRefundScenario) => Promise<unknown> }
const move = (to: 'PENDING' | 'PICKING' | 'PACKED') => async (s: ShopRefundScenario) => {
  const id = await s.draft()
  if (to !== 'PENDING') await s.move(id, to === 'PICKING' ? ['PICKING'] : ['PICKING', 'PACKED'])
}
const SITUATIONS: Situation[] = [
  { name: 'allocated, the batch already run' },
  { name: 'allocated, the batch not yet run', options: { batchLater: true } },
  { name: 'on hold', prepare: async (s) => assert.equal((await (await actions()).updateSalesOrderStatus(s.orderId, 'ON_HOLD')).success, true) },
  { name: 'a draft parcel', prepare: move('PENDING') },
  { name: 'a parcel being picked', prepare: move('PICKING') },
  { name: 'a packed parcel', prepare: move('PACKED') },
  { name: 'unpaid, invoice posted', options: { unpaid: true } },
  { name: 'hand-linked to a shop order', options: { link: 'hand' } },
]

for (const situation of SITUATIONS) {
  test(`refund everything, then cancel: ${situation.name}`, { skip }, async () => {
    await withOrder(situation.options ?? {}, async (s) => {
      await situation.prepare?.(s)
      const refused = await cancel(s)
      assert.match(refused.error ?? '', /Refund the order in full first/)
      await refund(s, 5, true)
      const done = await page(s)
      assert.equal(done.offered, false, `a full refund leaves nothing to offer: ${done.order.refundStatus} ${done.order.refundAmountLeft} ${done.order.status}`)
      await cancelAndClose(s)
    })
  })
}

test('part of the goods, then the rest, then the shipping: cancelled only after the last', { skip }, async () => {
  await withOrder({}, async (s) => {
    await refund(s, 2, false)
    assert.match((await cancel(s)).error ?? '', /Refund the order in full first/)
    await refund(s, 3, false)
    // The goods are all refunded, the shipping charge is not: the dialog still offers it.
    assert.equal((await page(s)).shippingLeft, 6)
    assert.match((await cancel(s)).error ?? '', /Refund the order in full first/)
    await refund(s, 0, true)
    assert.equal((await page(s)).shippingLeft, 0)
    const again = await (await actions()).createRefund(s.orderId, [{ lineId: null, productId: null, description: 'Shipping', qty: 0, totalForeign: 6, totalBase: 6, lineKind: 'shipping' }], 'twice')
    assert.equal(again.success, false, 'the server gives the shipping back once')
    await cancelAndClose(s)
  })
})

test('a small shipping charge on a large order keeps it open: Cancel waits for it, and the page offers it', { skip }, async () => {
  await withOrder({ large: true }, async (s) => {
    await refund(s, 5, false)
    const shown = await page(s)
    assert.equal(shown.order.refundStatus, 'PARTIAL', 'the goods alone are not a full refund')
    assert.equal(shown.offered, true)
    assert.equal(shown.shippingLeft, 5.99)
    assert.match((await cancel(s)).error ?? '', /Refund the order in full first/)
    await refund(s, 0, true)
    assert.equal((await page(s)).order.refundStatus, 'FULL')
    const cancelled = await cancel(s)
    assert.equal(cancelled.success, true, cancelled.error)
  })
})

test('unchanged by the threshold (passes with the old one too): a return case still gives the shipping back after the goods', { skip }, async () => {
  await withOrder({ large: true }, async (s) => {
    await refund(s, 5, false)
    await s.db.setting.upsert({ where: { key: 'return_cases_enabled' }, create: { key: 'return_cases_enabled', value: 'true' }, update: { value: 'true' } })
    const service = await import('@/lib/domain/returns/service')
    const { previewCaseRefund } = await import('@/lib/domain/returns/case-refund')
    const opened = await service.openReturnCase({ orderId: s.orderId, kind: 'REFUND_ONLY', idempotencyKey: `ship-${s.orderId}`, amounts: [{ kind: 'SHIPPING', agreedNet: 5.99 }] }, 'SUPPORT', new Date())
    try {
      await service.approveReturnCase(opened.id, { actorId: null }, new Date())
      assert.equal((await page(s)).shippingLeft, 5.99, 'the order page still offers it with return cases on')
      const proposal = await previewCaseRefund(opened.id)
      assert.deepEqual([proposal.totalForeign, proposal.rows.map((row) => row.kind)], [5.99, ['shipping']])
    } finally {
      await s.db.returnCaseEvent.deleteMany({ where: { caseId: opened.id } })
      await s.db.returnCaseAmount.deleteMany({ where: { caseId: opened.id } })
      await s.db.returnCase.deleteMany({ where: { id: opened.id } })
    }
  })
})

test('an order at the warehouse: the refund raises the task to stop it there', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.db.wmsOrderPushLink.create({ data: { orderId: s.orderId, connector: 'mintsoft', state: 'SYNCED', externalOrderId: `E-${s.orderId}`, externalOrderNumber: 'E1' } })
    await refund(s, 5, true)
    assert.equal(await s.db.wmsOperatorTask.count({ where: { orderId: s.orderId, reason: 'REFUND_NOTE' } }), 1)
  })
})

const NOT_OFFERED: Situation[] = [
  { name: 'an imported shop order (refunded in the shop)', options: { link: 'imported' } },
  { name: 'return cases on', options: { cases: true } },
  { name: 'no posted invoice (Cancel is open)', options: { noInvoice: true } },
  { name: 'something already dispatched', prepare: (s) => s.ship(2) },
]
for (const situation of NOT_OFFERED) {
  test(`no refund before cancel: ${situation.name}`, { skip }, async () => {
    await withOrder(situation.options ?? {}, async (s) => {
      await situation.prepare?.(s)
      assert.equal((await page(s)).order.refundBeforeCancel, false)
    })
  })
}

test('waiting for payment with no payment, receipt or invoice number: the page and the server both refuse', { skip }, async () => {
  await withOrder({ unpaidUnnumbered: true }, async (s) => {
    const shown = await page(s)
    assert.equal(shown.offered, false)
    const result = await (await actions()).createRefund(s.orderId, shown.request(5, 6).lines, 'Customer refund')
    assert.match(result.error ?? '', /still waiting for payment/)
  })
})

const shippingRow = (amount: number) => [{ lineId: null, productId: null, description: 'Shipping', qty: 0, totalForeign: amount, totalBase: amount, lineKind: 'shipping' as const }]

for (const link of [undefined, 'imported' as const]) {
  test(`a shipped order${link ? ' from a shop' : ''}: the dialog offers the shipping left, and the server gives no more than that`, { skip }, async () => {
    await withOrder({ link }, async (s) => {
      // A shop order without a discount: shipping VAT on a discounted imported order is a rule of its own, not under test here.
      if (link) await s.db.salesOrder.update({ where: { id: s.orderId }, data: { discountAmount: 0, taxForeign: 11.2, taxBase: 11.2, totalForeign: 67.2, totalBase: 67.2 } })
      await s.ship(5)
      await s.db.salesOrder.update({ where: { id: s.orderId }, data: { status: 'SHIPPED' } })
      const actionsNow = await actions()
      await refund(s, 5, false)
      const shown = await page(s)
      assert.deepEqual([shown.order.refundStatus, shown.offered, shown.shippingLeft], ['PARTIAL', true, 6])
      const over = await actionsNow.createRefund(s.orderId, shippingRow(6.5), 'more than was charged')
      assert.deepEqual([over.success, over.error], [false, 'Refund total would exceed order total'])
      await refund(s, 0, true)
      const after = await page(s)
      assert.deepEqual([after.order.refundStatus, after.offered, after.shippingLeft], ['FULL', false, 0])
      const twice = await actionsNow.createRefund(s.orderId, shippingRow(6), 'twice')
      assert.deepEqual([twice.success, twice.error], [false, 'Refund total would exceed order total'])
    })
  })
}

test('the server caps the shipping charge at what is left of it, while the order still has more to give', { skip }, async () => {
  await withOrder({}, async (s) => {
    const result = await (await actions()).createRefund(s.orderId, shippingRow(8), 'more than the shipping')
    assert.equal(result.success, false)
    assert.match(result.error ?? '', /shipping/)
  })
})

test('marked fully refunded by the old ratio rule, with the shipping left: the page shows Refund and nothing stored is changed', { skip }, async () => {
  await withOrder({ large: true }, async (s) => {
    await refund(s, 5, false)
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { refundStatus: 'FULL' } })
    const shown = await page(s)
    assert.deepEqual([shown.offered, shown.shippingLeft, shown.order.refundAmountLeft], [true, 5.99, 5.99])
    assert.equal((await s.db.salesOrder.findUniqueOrThrow({ where: { id: s.orderId } })).refundStatus, 'FULL', 'reading the page changes nothing')
    await refund(s, 0, true)
    const after = await page(s)
    assert.deepEqual([after.order.refundStatus, after.offered, after.shippingLeft, after.order.refundAmountLeft], ['FULL', false, 0, 0])
  })
})

test('an order a penny short of its parts: the whole shipping charge is offered and taken', { skip }, async () => {
  await withOrder({}, async (s) => {
    // Goods 50.00 and shipping 6.00 on a net of 55.99: rounding, so the parts may all be refunded.
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { discountAmount: 0, taxForeign: 11.2, taxBase: 11.2, totalForeign: 67.19, totalBase: 67.19 } })
    await refund(s, 5, false)
    assert.equal((await page(s)).shippingLeft, 6)
    await refund(s, 0, true)
  })
})

test('an order short of its parts by more than rounding: the shipping the page offers is what the server takes', { skip }, async () => {
  await withOrder({}, async (s) => {
    // A net of 55.96 against parts of 56.00 is not rounding.
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { discountAmount: 0, taxForeign: 11.2, taxBase: 11.2, totalForeign: 67.16, totalBase: 67.16 } })
    await refund(s, 5, false)
    assert.equal((await page(s)).shippingLeft, 5.96)
    const full = await (await actions()).createRefund(s.orderId, shippingRow(6), 'the whole charge')
    assert.deepEqual([full.success, full.error], [false, 'Refund total would exceed order total'])
    await refund(s, 0, true)
  })
})
