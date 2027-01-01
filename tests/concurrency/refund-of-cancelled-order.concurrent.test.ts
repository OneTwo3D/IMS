import './scratch-database-setup'
import assert from 'node:assert/strict'
import test, { mock, type TestContext } from 'node:test'
import { BATCH_TYPES, openShopRefundRig, shopRefundScenario, type ShopRefundScenario } from './shop-refund-fixtures'

/**
 * A REFUND OF A CANCELLED ORDER, against a real Postgres, through the app's own actions, the WooCommerce import and the automatic retry.
 *
 * The refund is refused ("Cannot refund a cancelled order"). A refusal must leave NOTHING behind: no refund, no lines, no credit note number
 * that a later run could post from. A WooCommerce refund that is refused must stay visible to a person, not read as "already in IMS".
 *
 * Order: 4 units at 10.00, cost 4.00 each (no VAT). Every test prints what it measured.
 */
const session = { user: { id: '00000000-0000-4000-8000-0000000000ca', role: 'ADMIN', name: 'cancelled', email: 'cancelled@example.invalid' } }
const permitted = async () => session
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: permitted, requireInternalUser: permitted, requireRole: permitted, requireFreshPermission: permitted, requireApiAuth: permitted, requireAuth: permitted } })
mock.module('@/lib/auth', { namedExports: { auth: async () => session } })
/** What the (mocked, read-only) Xero lookup answers for a credit note number. */
const xeroCreditNotes = new Map<string, { total: number | null; reference: string; currency?: string | null; status?: string }>()
/** What the (mocked) WooCommerce read of an order's refunds answers, by its path. */
const shopRefunds = new Map<string, unknown[]>()
let mocked: Promise<void> | undefined
/** Called before anything that imports these is imported. */
const mockRemotes = () => (mocked ??= (async () => {
  const creditNotes = await import('../../lib/connectors/xero/order-credit-notes.ts')
  mock.module('@/lib/connectors/xero/order-credit-notes', {
    namedExports: {
      ...creditNotes,
      lookupSalesCreditNoteByNumber: async (number: string) => {
        const found = xeroCreditNotes.get(number)
        return { ok: true, found: found ? [{ creditNoteId: `id-${number}`, status: 'AUTHORISED', currency: 'GBP', ...found }] : [] }
      },
    },
  })
  const api = await import('../../lib/connectors/woocommerce/api.ts')
  mock.module('@/lib/connectors/woocommerce/api', {
    namedExports: {
      ...api,
      wcFetch: async (path: string, params?: { page?: string }) => {
        const data = params?.page && params.page !== '1' ? [] : shopRefunds.get(path)
        return data ? { data, totalItems: data.length } : { error: `offline: ${path}` }
      },
    },
  })
})())

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'
const r2 = (value: number) => Math.round(value * 100) / 100
let nextExternalId = 800_000_000 + Math.floor(Math.random() * 100_000_000)

test.after(async () => {
  if (skip) return
  const { db } = await import('@/lib/db')
  await db.activityLog.deleteMany({ where: { userId: session.user.id } })
  await db.user.deleteMany({ where: { id: session.user.id } })
  await db.$disconnect()
})

type Line = { accountCode?: string; debit?: number; credit?: number }
type World = Awaited<ReturnType<typeof world>>

/** This order's accounting rows: its own, its refunds', and the daily batch journals made since this order was (the batch names no order). */
async function ownRows(db: ShopRefundScenario['db'], orderId: string, startedAt: Date) {
  const refunds = await db.salesOrderRefund.findMany({ where: { orderId }, select: { id: true } })
  return { OR: [{ type: { in: [...BATCH_TYPES] }, createdAt: { gte: startedAt } }, { referenceId: { in: [orderId, ...refunds.map((refund) => refund.id)] } }] }
}

/** `asserted`: an operator settled the invoice as posted with a typed document id; `asserted-not-posted`: as not posted. Both through the settlement action. */
type InvoicePosted = boolean | 'asserted' | 'asserted-not-posted'
const typedDocument = (orderId: string) => `DOC-${orderId}`

async function world(s: ShopRefundScenario, options: { invoicePosted: InvoicePosted }) {
  const { db } = s
  await mockRemotes()
  const startedAt = new Date()
  await db.user.upsert({ where: { id: session.user.id }, create: { id: session.user.id, email: session.user.email, name: 'cancelled', passwordHash: 'x' }, update: {} })
  const zero = await db.taxRate.create({ data: { name: `zero ${s.orderId}`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' }, select: { id: true } })
  await db.salesOrderLine.updateMany({ where: { orderId: s.orderId }, data: { taxRateId: zero.id } })
  const externalOrderId = String(nextExternalId++)
  await db.shoppingOrderLink.create({ data: { orderId: s.orderId, connector: 'woocommerce', externalOrderId } })
  if (typeof options.invoicePosted === 'string') {
    await db.salesOrder.update({ where: { id: s.orderId }, data: { accountingInvoiceId: null } })
    const row = await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE', status: 'FAILED', attemptRevision: 1, referenceType: 'SalesOrder', referenceId: s.orderId, payload: { invoiceNumber: 'posted', lines: [] } }, select: { id: true } })
    const { settleAccountingSyncRow } = await import('@/app/actions/accounting-settlement')
    const settled = await settleAccountingSyncRow(row.id, {
      observedAttemptRevision: 1, observedStatus: 'FAILED',
      ...(options.invoicePosted === 'asserted' ? { outcome: 'POSTED', externalTransactionId: typedDocument(s.orderId) } : { outcome: 'NOT_POSTED', reason: 'not in the ledger' }),
    })
    assert.equal(settled.success, true, JSON.stringify(settled))
  } else if (options.invoicePosted) {
    await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: s.orderId, payload: { invoiceNumber: 'posted', lines: [] } } })
  } else {
    await db.salesOrder.update({ where: { id: s.orderId }, data: { accountingInvoiceId: null } })
  }

  const actions = await import('@/app/actions/sales')
  const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
  const { INTERNAL_STATUS_TRANSITION_BYPASS } = await import('@/lib/sales/status-transition-bypass')
  const { syncWcRefund } = await import('@/lib/connectors/woocommerce/sync/refund-sync')
  const { retryWaitingRefundAccounting } = await import('@/lib/domain/sales/waiting-refund-retry')

  const post = async () => db.accountingSyncLog.updateMany({ where: { status: 'PENDING', ...(await ownRows(db, s.orderId, startedAt)) }, data: { status: 'SYNCED' } })
  const nightly = async () => { await post(); await s.batch(); await post() }
  /** As WooCommerce does it: the shop cancels, the webhook applies it with the status bypass. */
  const cancelByShop = async () => {
    const result = await actions.applySalesOrderStatusTransition(s.orderId, 'CANCELLED', undefined, { pushStatusToWooCommerce: false, internalBypassToken: INTERNAL_STATUS_TRANSITION_BYPASS })
    assert.equal(result.success, true, `cancel: ${JSON.stringify(result)}`)
    assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: s.orderId } })).status, 'CANCELLED')
  }
  const refundLines = [{ lineId: s.lineId, productId: s.productId, description: 'sh', qty: 4, totalBase: 40, totalForeign: 40 }]
  const operatorRefund = (externalRefundId?: number) => actions.createRefund(s.orderId, refundLines, 'Customer refund', undefined, { internalBypassToken: INTERNAL_ACTION_BYPASS, ...(externalRefundId ? { externalRefundId } : {}) })
  const externalLineId = 501
  await db.salesOrderLine.update({ where: { id: s.lineId }, data: { externalLineItemId: externalLineId } })
  const shopRefundId = nextExternalId++
  const shopRefund = {
    id: shopRefundId, parent_id: Number(externalOrderId), date_created: '2026-11-17T10:00:00', date_created_gmt: '2026-11-17T10:00:00', amount: '40.00', reason: '', refunded_by: 1, refunded_payment: true,
    meta_data: [], shipping_lines: [], fee_lines: [],
    line_items: [{ id: 9001, name: 'sh', product_id: 1, variation_id: 0, quantity: -4, total: '-40.00', total_tax: '0.00', subtotal: '-40.00', subtotal_tax: '0.00', sku: '', price: 10, meta_data: [{ id: 1, key: '_refunded_item_id', value: String(externalLineId) }], taxes: [] }],
  } as never
  const deliverShopRefund = () => syncWcRefund(Number(externalOrderId), shopRefund)
  const parks = () => db.shoppingSyncLog.findMany({ where: { entityId: s.orderId, externalId: String(shopRefundId) }, select: { status: true, errorMessage: true } })
  /** The release job's automatic retry, run as if ten minutes had passed. */
  const releaseJob = () => retryWaitingRefundAccounting(undefined, new Date(Date.now() + 10 * 60_000))

  const measure = async () => {
    const refunds = await db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, include: { lines: true } })
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: s.orderId } })
    const rows = await db.accountingSyncLog.findMany({ where: { status: { not: 'CANCELLED' }, ...(await ownRows(db, s.orderId, startedAt)) }, select: { type: true, referenceId: true, payload: true } })
    const journal = rows.filter((row) => row.type !== 'CREDIT_NOTE' && row.type !== 'SALES_INVOICE').flatMap((row) => (row.payload as { lines?: Line[] }).lines ?? [])
    const net = (code: string) => r2(journal.filter((line) => line.accountCode === code).reduce((sum, line) => sum + (line.debit ?? 0) - (line.credit ?? 0), 0))
    const creditNotes = rows.filter((row) => row.type === 'CREDIT_NOTE')
    const credited = r2(creditNotes.flatMap((row) => (row.payload as { lines?: Array<{ quantity?: number; unitAmount?: number }> }).lines ?? []).reduce((sum, line) => sum + (line.quantity ?? 0) * (line.unitAmount ?? 0), 0))
    const invoiced = options.invoicePosted ? 40 : 0
    return {
      orderStatus: order.status, refundStatus: order.refundStatus,
      refunds: refunds.length, refundLines: refunds.reduce((sum, refund) => sum + refund.lines.length, 0),
      numbers: refunds.filter((refund) => refund.creditNoteNumber).length,
      retryRequired: refunds.filter((refund) => refund.accountingRetryRequired).length,
      creditNotes: creditNotes.length, credited,
      // DR - CR. Receivable: the invoice less the credit notes (the customer's payment and the money paid back net to nothing).
      receivableDocuments: r2(invoiced - credited), sales: r2(-invoiced + credited + net('4000')), unearned: net('2100'), allocated: net('1210'), inventory: net('1200'),
    }
  }
  return { s, db, startedAt, externalOrderId, actions, INTERNAL_ACTION_BYPASS, nightly, cancelByShop, operatorRefund, deliverShopRefund, shopRefundId, parks, releaseJob, measure, zeroId: zero.id }
}

async function withOrder(options: { invoicePosted: InvoicePosted }, body: (w: World) => Promise<void>) {
  const rig = await openShopRefundRig()
  const s = await shopRefundScenario(rig, { ordered: 4 })
  const { db } = s
  let failure: unknown
  let zeroId: string | undefined
  try {
    const w = await world(s, options)
    zeroId = w.zeroId
    await body(w)
  } catch (error) {
    failure = error
  }
  try {
    await db.shoppingSyncLog.deleteMany({ where: { entityId: s.orderId } })
    await db.invoiceDocumentFetchState.deleteMany({ where: { orderId: s.orderId } })
    await db.paymentRemovalReconciliation.deleteMany({ where: { orderId: s.orderId } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: s.orderId } })
    await s.clean()
    if (zeroId) await db.taxRate.deleteMany({ where: { id: zeroId } })
  } catch (error) {
    throw failure ?? error
  }
  if (failure) throw failure
}

const say = (t: TestContext, label: string, value: unknown) => t.diagnostic(`${label}: ${JSON.stringify(value)}`)
const NOTHING_SAVED = { refunds: 0, refundLines: 0, numbers: 0, retryRequired: 0, creditNotes: 0 }
function assertNothingSaved(measured: Awaited<ReturnType<World['measure']>>, why: string) {
  const { refunds, refundLines, numbers, retryRequired, creditNotes } = measured
  assert.deepEqual({ refunds, refundLines, numbers, retryRequired, creditNotes }, NOTHING_SAVED, why)
}

for (const deferred of [false, true]) {
  const when = deferred ? 'after its nightly batch' : 'before its first nightly batch'

  test(`an operator refund of an order cancelled ${when} is refused and saves nothing, and the release job posts nothing for it`, { skip, timeout: 300_000 }, async (t) => {
    await withOrder({ invoicePosted: true }, async (w) => {
      if (deferred) await w.nightly()
      await w.cancelByShop()
      const before = await w.measure()
      const refused = await w.operatorRefund()
      const after = await w.measure()
      const job = await w.releaseJob()
      const later = await w.measure()
      say(t, 'before', before); say(t, 'answer', refused); say(t, 'after', after); say(t, 'release job', job); say(t, 'after the release job', later)
      assert.equal(refused.success, false)
      assertNothingSaved(after, 'a refused refund is not saved')
      assert.deepEqual(later, before, 'nothing is posted for a refund that was refused')
    })
  })

  test(`a WooCommerce refund of an order cancelled ${when} is not half saved: it is parked for a person, and a second delivery changes nothing`, { skip, timeout: 300_000 }, async (t) => {
    await withOrder({ invoicePosted: true }, async (w) => {
      if (deferred) await w.nightly()
      await w.cancelByShop()
      const before = await w.measure()
      const first = await w.deliverShopRefund()
      const after = await w.measure()
      const parked = await w.parks()
      const second = await w.deliverShopRefund()
      const job = await w.releaseJob()
      const later = await w.measure()
      say(t, 'before', before); say(t, 'first delivery', first); say(t, 'parks', parked); say(t, 'after', after); say(t, 'second delivery', second); say(t, 'release job', job); say(t, 'after the release job', later)
      assertNothingSaved(after, 'a refused refund is not saved')
      assert.deepEqual(parked.map((park) => park.status), ['QUARANTINED'], 'the refund is visible to a person')
      assert.equal(first.outcome, 'quarantined-refusal')
      assert.equal(second.outcome, 'handled-unapplied-resolvable', 'a second delivery is held on the parked row, not reported as recorded')
      assert.deepEqual(later, before, 'nothing is posted for a refund that was refused')
    })
  })
}

test('the writer asked twice with the same WooCommerce refund id does not answer success the second time', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    await w.cancelByShop()
    const first = await w.operatorRefund(w.shopRefundId)
    const second = await w.operatorRefund(w.shopRefundId)
    const after = await w.measure()
    say(t, 'first', first); say(t, 'second', second); say(t, 'after', after)
    assert.equal(first.success, false)
    assert.equal(second.success, false, 'the same refund is refused again')
    assertNothingSaved(after, 'neither attempt is saved')
  })
})

test('a refund of a cancelled order whose invoice was never posted saves nothing and raises no credit note', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: false }, async (w) => {
    await w.nightly()
    await w.cancelByShop()
    const before = await w.measure()
    const refused = await w.operatorRefund()
    const after = await w.measure()
    const job = await w.releaseJob()
    const later = await w.measure()
    say(t, 'before', before); say(t, 'answer', refused); say(t, 'after', after); say(t, 'release job', job); say(t, 'after the release job', later)
    assertNothingSaved(after, 'a refused refund is not saved')
    assert.deepEqual(later, before, 'there is no invoice to credit')
  })
})

test('a chargeback of a cancelled order saves nothing and is handed to a person', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    await w.nightly()
    await w.cancelByShop()
    const ask = () => w.actions.raiseChargebackForReversedOrder(w.s.orderId, { internalBypassToken: w.INTERNAL_ACTION_BYPASS })
    const first = await ask()
    const after = await w.measure()
    const second = await ask()
    const job = await w.releaseJob()
    const third = await ask()
    const later = await w.measure()
    say(t, 'first', first); say(t, 'after', after); say(t, 'second', second); say(t, 'release job', job); say(t, 'third', third); say(t, 'after the release job', later)
    assertNothingSaved(after, 'a refused chargeback is not saved')
    assert.equal(first.raised, false)
    assert.equal(first.manualResolutionRequired, true, 'asking again cannot help, so the poller must not wait for it')
  })
})

test('a removal credit note on a cancelled order saves nothing and the removal is left to a person', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    const { db, s } = w
    const { PARTIAL_REMOVAL_CREDIT_NOTE_SETTING_KEY, PARTIAL_REMOVAL_CREDIT_NOTE_ENABLED_AT_KEY } = await import('@/lib/domain/accounting/partial-payment-removal-credit-note')
    const wanted: Array<[string, string]> = [[PARTIAL_REMOVAL_CREDIT_NOTE_SETTING_KEY, 'true'], [PARTIAL_REMOVAL_CREDIT_NOTE_ENABLED_AT_KEY, new Date(Date.now() - 3_600_000).toISOString()]]
    const previous = await db.setting.findMany({ where: { key: { in: wanted.map(([key]) => key) } } })
    try {
      for (const [key, value] of wanted) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
      await w.nightly()
      await w.cancelByShop()
      await db.salesOrder.update({ where: { id: s.orderId }, data: { paymentRemovedForeign: '10', paymentRemovedAt: new Date() } })
      const { accountingInvoiceId } = await db.salesOrder.findUniqueOrThrow({ where: { id: s.orderId } })
      const record = await db.paymentRemovalReconciliation.create({
        data: { orderId: s.orderId, connector: 'xero', accountingInvoiceId: accountingInvoiceId!, kind: 'REMOVED', amountForeign: '10', recordedPaidForeign: '40', ledgerPaidForeign: '30', documentTotalForeign: '40', shortfallBeforeForeign: '0', shortfallAfterForeign: '10', currency: 'GBP' },
        select: { id: true },
      })
      const answer = await w.actions.raisePartialPaymentRemovalCreditNote(s.orderId, record.id, { internalBypassToken: w.INTERNAL_ACTION_BYPASS })
      const after = await w.measure()
      const stored = await db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: record.id }, select: { refundId: true, ledgerAction: true } })
      const job = await w.releaseJob()
      const later = await w.measure()
      say(t, 'answer', answer); say(t, 'after', after); say(t, 'record', stored); say(t, 'release job', job); say(t, 'after the release job', later)
      assertNothingSaved(after, 'a refused credit note is not saved')
      assert.deepEqual(stored, { refundId: null, ledgerAction: 'MANUAL_CREDIT_NOTE' })
    } finally {
      await db.setting.deleteMany({ where: { key: { in: wanted.map(([key]) => key) } } })
      for (const row of previous) await db.setting.create({ data: { key: row.key, value: row.value } })
    }
  })
})

test('for comparison: the same full refund recorded BEFORE the shop cancels leaves every account at nothing', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    await w.nightly()
    const made = await w.operatorRefund(w.shopRefundId)
    assert.equal(made.success, true, JSON.stringify(made))
    const after = await w.measure()
    say(t, 'after', after)
    const { refundStatus, receivableDocuments, sales, unearned, allocated, inventory } = after
    assert.deepEqual({ refundStatus, receivableDocuments, sales, unearned, allocated, inventory }, { refundStatus: 'FULL', receivableDocuments: 0, sales: 0, unearned: 0, allocated: 0, inventory: 0 })
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------
// THE PERSON'S TWO WAYS OUT OF THE PARK, on Sync > Exceptions: "Record manually" (posted invoice only) and "Settled outside IMS".
// ---------------------------------------------------------------------------------------------------------------------------------------

type Shape = { unit: number; vat: number; shipping: number; currency: string; fx: number }
const PLAIN: Shape = { unit: 10, vat: 0, shipping: 0, currency: 'GBP', fx: 1 }
const SHAPES: Record<string, Shape> = {
  plain: PLAIN,
  'with VAT': { ...PLAIN, vat: 0.2 },
  'in a foreign currency': { ...PLAIN, currency: 'EUR', fx: 1.25 },
  'sold at a discount': { ...PLAIN, unit: 9 },
  'with shipping and VAT': { ...PLAIN, vat: 0.2, shipping: 6 },
}

/** Re-prices the order, then describes a shop refund of `qty` units (and the shipping, when every unit is refunded). */
async function priced(w: World, shape: Shape, qty: number) {
  const { db, s } = w
  const { Prisma } = s.rig
  const D = (value: number) => new Prisma.Decimal(value.toFixed(4))
  const { unit, vat, shipping, fx, currency } = shape
  let taxRateId = w.zeroId
  let taxRateName: string | null = null
  if (vat > 0) {
    const rate = await db.taxRate.create({ data: { name: `vat ${s.orderId}`, rate: vat, accountingTaxType: `T${s.orderId.slice(-8)}` }, select: { id: true, name: true } })
    taxRateId = rate.id
    taxRateName = rate.name
  }
  const goods = unit * 4
  await db.salesOrderLine.update({ where: { id: s.lineId }, data: { unitPriceForeign: D(unit), unitPriceBase: D(unit / fx), totalForeign: D(goods), totalBase: D(goods / fx), taxForeign: D(goods * vat), taxBase: D((goods * vat) / fx), taxRateId } })
  const net = goods + shipping
  await db.salesOrder.update({
    where: { id: s.orderId },
    data: {
      currency, fxRateToBase: D(fx), taxRateName, taxRatePercent: D(vat), pricesIncludeVat: false,
      subtotalForeign: D(goods), subtotalBase: D(goods / fx), shippingForeign: D(shipping), shippingBase: D(shipping / fx),
      taxForeign: D(net * vat), taxBase: D((net * vat) / fx), totalForeign: D(net * (1 + vat)), totalBase: D((net * (1 + vat)) / fx),
    },
  })
  const refundedShipping = qty === 4 ? shipping : 0
  const goodsGross = unit * qty * (1 + vat)
  const gross = goodsGross + refundedShipping * (1 + vat)
  const money = (value: number) => (-value).toFixed(2)
  const id = nextExternalId++
  const refund = {
    id, parent_id: 0, date_created: '2026-11-17T10:00:00', date_created_gmt: '2026-11-17T10:00:00', amount: gross.toFixed(2), reason: '', refunded_by: 1, refunded_payment: true, meta_data: [], fee_lines: [],
    shipping_lines: refundedShipping > 0 ? [{ id: 9100, method_title: 'Post', method_id: 'flat_rate', total: money(refundedShipping), total_tax: money(refundedShipping * vat), taxes: [], meta_data: [] }] : [],
    line_items: [{ id: 9001, name: 'sh', product_id: 1, variation_id: 0, quantity: -qty, total: money(unit * qty), total_tax: money(unit * qty * vat), subtotal: money(unit * qty), subtotal_tax: money(unit * qty * vat), sku: '', price: unit, meta_data: [{ id: 1, key: '_refunded_item_id', value: '501' }], taxes: [] }],
  } as never
  const link = await db.shoppingOrderLink.findFirstOrThrow({ where: { orderId: s.orderId }, select: { externalOrderId: true } })
  const { syncWcRefund } = await import('@/lib/connectors/woocommerce/sync/refund-sync')
  const allocations = [
    { lineId: s.lineId, lineKind: 'sale' as const, grossAmountForeign: Number(goodsGross.toFixed(2)) },
    ...(refundedShipping > 0 ? [{ lineId: null, lineKind: 'shipping' as const, grossAmountForeign: Number((refundedShipping * (1 + vat)).toFixed(2)) }] : []),
  ]
  return { id, gross, net, allocations, refund, deliver: () => syncWcRefund(Number(link.externalOrderId), refund) }
}

async function ledger(w: World) {
  const { db, s } = w
  const rows = await db.accountingSyncLog.findMany({ where: { status: { not: 'CANCELLED' }, ...(await ownRows(db, s.orderId, w.startedAt)) }, select: { type: true, payload: true } })
  const journal = rows.filter((row) => row.type !== 'CREDIT_NOTE' && row.type !== 'SALES_INVOICE').flatMap((row) => (row.payload as { lines?: Line[] }).lines ?? [])
  const net = (code: string) => r2(journal.filter((line) => line.accountCode === code).reduce((sum, line) => sum + (line.debit ?? 0) - (line.credit ?? 0), 0))
  const credited = r2(rows.filter((row) => row.type === 'CREDIT_NOTE').flatMap((row) => (row.payload as { lines?: Array<{ quantity?: number; unitAmount?: number }> }).lines ?? []).reduce((sum, line) => sum + (line.quantity ?? 0) * (line.unitAmount ?? 0), 0))
  return { credited, sales4000: net('4000'), unearned: net('2100'), allocated: net('1210'), inventory: net('1200') }
}

const task = (w: World) => w.db.wmsOperatorTask.findMany({ where: { orderId: w.s.orderId, reason: 'CANCELLED_POSTED_INVOICE' }, select: { status: true, queryText: true } })
const exceptions = () => import('@/app/actions/sync-exceptions')
const parkRow = async (w: World) => {
  const rows = await w.db.shoppingSyncLog.findMany({ where: { entityId: w.s.orderId, status: 'QUARANTINED' }, select: { id: true, errorMessage: true } })
  assert.equal(rows.length, 1, `one held refund: ${JSON.stringify(rows)}`)
  return rows[0]!
}
const stock = async (w: World) => ({
  onHand: (await w.db.stockLevel.findMany({ where: { productId: w.s.productId } })).reduce((sum, level) => sum + Number(level.quantity), 0),
  reserved: (await w.db.stockLevel.findMany({ where: { productId: w.s.productId } })).reduce((sum, level) => sum + Number(level.reservedQty), 0),
})

async function recordByHand(t: TestContext, shape: Shape, qty: number, deferred: boolean, cancelFirst: boolean) {
  let result: { books: Awaited<ReturnType<typeof ledger>>; stock: Awaited<ReturnType<typeof stock>>; tasks: Awaited<ReturnType<typeof task>>; net: number } | undefined
  await withOrder({ invoicePosted: true }, async (w) => {
    const extraRate = () => w.db.taxRate.deleteMany({ where: { name: `vat ${w.s.orderId}` } })
    try {
      const shop = await priced(w, shape, qty)
      if (deferred) await w.nightly()
      if (cancelFirst) {
        await w.cancelByShop()
        assert.equal((await shop.deliver()).outcome, 'quarantined-refusal')
        const park = await parkRow(w)
        const { recordRefundParkManually } = await exceptions()
        const unconfirmed = await recordRefundParkManually(park.id, shop.allocations, 'refunded in the shop')
        assert.equal(unconfirmed.success, false, 'it needs the confirmation')
        const recorded = await recordRefundParkManually(park.id, shop.allocations, 'refunded in the shop', { confirmNotAlreadyCredited: true })
        assert.equal(recorded.success, true, JSON.stringify(recorded))
        assert.equal((await shop.deliver()).outcome, 'already-applied', 'a redelivery answers that it is recorded')
      } else {
        const delivered = await shop.deliver()
        assert.equal(delivered.outcome, 'applied', JSON.stringify(delivered))
        await w.cancelByShop()
        assert.equal((await shop.deliver()).outcome, 'already-applied', 'recorded before the cancel: still answers that it is recorded')
      }
      await w.releaseJob()
      await w.nightly()
      result = { books: await ledger(w), stock: await stock(w), tasks: await task(w), net: shop.net }
      say(t, cancelFirst ? 'recorded after the cancel' : 'recorded before the cancel', result)
    } finally {
      await w.db.salesOrderLine.updateMany({ where: { orderId: w.s.orderId }, data: { taxRateId: w.zeroId } })
      await extraRate()
    }
  })
  return result!
}

for (const [name, shape] of Object.entries(SHAPES)) {
  for (const deferred of [false, true]) {
    for (const qty of [4, 2]) {
      test(`Record manually, ${qty === 4 ? 'full' : 'partial'}, order ${name}, cancelled ${deferred ? 'after' : 'before'} the nightly batch: the books are those of a refund recorded before the cancel`, { skip, timeout: 300_000 }, async (t) => {
        const byHand = await recordByHand(t, shape, qty, deferred, true)
        const before = await recordByHand(t, shape, qty, deferred, false)
        // A PART refund after the batch: the cancel deleted the allocation rows a part refund reverses from, so the whole allocation debit stays
        // (the cancellation records it as standing) until a further refund completes the order. Recorded before the cancel, half is reversed first.
        const standing = deferred && qty === 2
        assert.deepEqual(byHand.books, standing ? { ...before.books, allocated: 16, inventory: -16 } : before.books)
        if (standing) assert.deepEqual([before.books.allocated, before.books.inventory], [8, -8])
        assert.deepEqual(byHand.stock, before.stock)
        assert.equal(byHand.stock.reserved, 0)
        assert.equal(byHand.stock.onHand, 4, 'nothing is restocked: the goods never left')
        const [open] = byHand.tasks
        if (qty === 4) {
          const { credited, sales4000, unearned, allocated, inventory } = byHand.books
          assert.equal(credited, byHand.net, 'the whole invoice is credited (net)')
          assert.deepEqual({ unearned, allocated, inventory, sales: r2((credited - byHand.net) / shape.fx + sales4000) }, { unearned: 0, allocated: 0, inventory: 0, sales: 0 })
          assert.equal(open!.status, 'DONE', 'the "credit this invoice" task is closed')
        } else {
          assert.equal(open!.status, 'OPEN')
          // Stated including VAT, so that what was settled outside IMS (known only with VAT) can be counted too.
          assert.match(open!.queryText, new RegExp(`Still to credit: ${((byHand.net - shape.unit * 2) * (1 + shape.vat)).toFixed(2)} ${shape.currency} including VAT`))
        }
      })
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// AN INVOICE AN OPERATOR RECORDED AS POSTED, by typing its document id. The document is claimed to exist, so a cancellation must not orphan it.
// ---------------------------------------------------------------------------------------------------------------------------------------

const cancelByHand = (w: World) => w.actions.applySalesOrderStatusTransition(w.s.orderId, 'CANCELLED', undefined, { pushStatusToWooCommerce: false })
const statusOf = async (w: World) => (await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId } })).status

test('a manual cancel is refused for an invoice recorded as posted by an operator, and works after a full refund', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: 'asserted' }, async (w) => {
    const before = await statusOf(w)
    const refused = await cancelByHand(w)
    say(t, 'refused', refused)
    assert.equal(refused.success, false)
    const document = typedDocument(w.s.orderId)
    assert.match((refused as { error: string }).error, new RegExp(`operator recorded .*xero.*document ${document}.*If it stands there, refund the order in full.*allocate it to ${document}.*do not refund for that reason alone.*cannot correct the recorded id yet`))
    assert.equal(await statusOf(w), before, 'nothing changed')
    // The step the refusal names: offered on an order with no shop, and it raises the credit note.
    const { readRefundBeforeCancel } = await import('@/lib/domain/sales/refund-before-cancel')
    // A hand-linked order is handled outside the import, as an order with no shop is.
    await w.db.shoppingOrderLink.updateMany({ where: { orderId: w.s.orderId }, data: { handLinked: true } })
    assert.equal(await readRefundBeforeCancel(w.db, w.s.orderId), true, 'the order page offers Refund')
    await w.db.shoppingOrderLink.updateMany({ where: { orderId: w.s.orderId }, data: { handLinked: false } })
    const made = await w.operatorRefund()
    assert.equal(made.success, true, JSON.stringify(made))
    const after = await w.measure()
    say(t, 'refunded', after)
    assert.deepEqual([after.creditNotes, after.credited, after.refundStatus], [1, 40, 'FULL'])
    const cancelled = await cancelByHand(w)
    assert.equal(cancelled.success, true, JSON.stringify(cancelled))
    assert.equal(await statusOf(w), 'CANCELLED')
    assert.deepEqual(await task(w), [])
  })
})

test('a shop cancel follows the shop and asks for the operator-recorded invoice to be credited; "Record manually" credits it', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: 'asserted' }, async (w) => {
    await w.cancelByShop()
    const [open] = await task(w)
    say(t, 'task', open)
    assert.equal(open?.status, 'OPEN')
    assert.match(open!.queryText, new RegExp(`operator recorded .*xero.*document ${typedDocument(w.s.orderId)}.*allocate.*raise no credit note.*cannot correct the recorded id yet`))
    assert.equal((await w.deliverShopRefund()).outcome, 'quarantined-refusal')
    const park = await parkRow(w)
    const { recordRefundParkManually, getExceptionInboxData } = await exceptions()
    const row = (await getExceptionInboxData()).refundSyncParks.find((r) => r.id === park.id)!
    assert.equal(row.noCreditNoteAllowed, false, 'a credit note must be named: the ledger may hold the invoice')
    const recorded = await recordRefundParkManually(park.id, [{ lineId: w.s.lineId, lineKind: 'sale', grossAmountForeign: 40 }], 'refunded in the shop', { confirmNotAlreadyCredited: true })
    assert.equal(recorded.success, true, JSON.stringify(recorded))
    const books = await ledger(w)
    say(t, 'books', books)
    assert.equal(books.credited, 40)
    assert.equal((await task(w))[0]!.status, 'DONE')
  })
})

test('an invoice an operator recorded as NOT posted does not block a manual cancel and raises no task', { skip, timeout: 300_000 }, async () => {
  await withOrder({ invoicePosted: 'asserted-not-posted' }, async (w) => {
    const cancelled = await cancelByHand(w)
    assert.equal(cancelled.success, true, JSON.stringify(cancelled))
    assert.deepEqual(await task(w), [])
  })
})

test('Record manually is refused without a posted invoice; "Settled outside IMS" closes the refund with no credit note', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: false }, async (w) => {
    await w.cancelByShop()
    await w.deliverShopRefund()
    const park = await parkRow(w)
    const { recordRefundParkManually, acknowledgeRefundParkSettledOutsideIms, getExceptionInboxData } = await exceptions()
    const row = (await getExceptionInboxData()).refundSyncParks.find((r) => r.id === park.id)!
    say(t, 'row', row)
    assert.deepEqual([row.manuallyRecordable, row.settledOutsideAcknowledgeable, row.orderCancelled, row.noCreditNoteAllowed], [true, true, true, true])
    const refused = await recordRefundParkManually(park.id, [{ lineId: w.s.lineId, lineKind: 'sale', grossAmountForeign: 40 }], 'refunded', { confirmNotAlreadyCredited: true })
    say(t, 'refused', refused)
    assert.equal(refused.success, false)
    assert.match((refused as { error: string }).error, /holds no posted invoice/)
    assertNothingSaved(await w.measure(), 'nothing is saved')
    const settled = await acknowledgeRefundParkSettledOutsideIms(park.id, 'no invoice was ever raised', null, { noCreditNoteNeeded: true })
    assert.equal(settled.success, true, JSON.stringify(settled))
    assert.equal((await w.deliverShopRefund()).outcome, 'handled-unapplied-terminal')
    assertNothingSaved(await w.measure(), 'nothing is saved')
    assert.deepEqual(await w.parks().then((parks) => parks.map((p) => p.status)), ['SYNCED'])
  })
})

test('with a posted invoice, "Settled outside IMS" asks for the credit note', { skip, timeout: 300_000 }, async () => {
  await withOrder({ invoicePosted: true }, async (w) => {
    await w.cancelByShop()
    await w.deliverShopRefund()
    const park = await parkRow(w)
    const { acknowledgeRefundParkSettledOutsideIms, getExceptionInboxData } = await exceptions()
    assert.equal((await getExceptionInboxData()).refundSyncParks.find((r) => r.id === park.id)!.noCreditNoteAllowed, false)
    const refused = await acknowledgeRefundParkSettledOutsideIms(park.id, 'credited by hand', null, { noCreditNoteNeeded: true })
    assert.equal(refused.success, false)
    assert.match((refused as { error: string }).error, /name the Xero credit note/)
    assert.equal((await w.parks())[0]!.status, 'QUARANTINED')
  })
})

test('two deliveries of the refund at the same time leave one held refund and nothing saved', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    await w.cancelByShop()
    const results = await Promise.all([w.deliverShopRefund(), w.deliverShopRefund()])
    say(t, 'results', results)
    assert.deepEqual((await w.parks()).map((p) => p.status), ['QUARANTINED'])
    assertNothingSaved(await w.measure(), 'nothing is saved')
  })
})

test('an exchange on a cancelled order is refused and saves nothing, and the public action cannot ask to record on one', { skip, timeout: 300_000 }, async () => {
  await withOrder({ invoicePosted: true }, async (w) => {
    await w.cancelByShop()
    const lines = [{ lineId: w.s.lineId, productId: w.s.productId, description: 'sh', qty: 4, totalBase: 40, totalForeign: 40 }]
    const exchange = await w.s.rig.createSalesOrderRefund(w.db, {
      orderId: w.s.orderId, lines, reason: 'swap', creditNotePrefix: 'X-', externalRefundId: nextExternalId++, recordOnCancelledOrder: { parkId: 'none' },
      exchange: { check: async () => null, apply: async () => { throw new Error('must not be reached') } } as never,
    })
    assert.equal(exchange.success, false)
    const forged = await w.actions.createRefund(w.s.orderId, lines, 'forged', undefined, { recordOnCancelledOrder: { parkId: 'none' } })
    assert.equal(forged.success, false)
    assertNothingSaved(await w.measure(), 'nothing is saved')
  })
})

for (const chargeback of [false, true]) {
  test(`a ${chargeback ? 'chargeback' : 'shop refund'} row an earlier fault saved on a cancelled order without its books is not reported as recorded`, { skip, timeout: 300_000 }, async (t) => {
    await withOrder({ invoicePosted: true }, async (w) => {
      const { db, s } = w
      assert.equal((await w.deliverShopRefund()).outcome, 'applied')
      await w.cancelByShop()
      // What the fault left: the refund rows, and neither the order's refund status nor any accounting.
      const { id } = await db.salesOrderRefund.findFirstOrThrow({ where: { orderId: s.orderId } })
      await db.accountingSyncLog.deleteMany({ where: { referenceId: id } })
      await db.shoppingSyncLog.deleteMany({ where: { entityId: s.orderId } })
      await db.salesOrderRefund.update({ where: { id }, data: { accountingRetryRequired: false, accountingRetrySyncs: s.rig.Prisma.DbNull, reversalStagingState: 'NOT_STAGED', accountingWarning: null, accountingCreditNoteId: null, chargeback } })
      await db.salesOrder.update({ where: { id: s.orderId }, data: { refundStatus: 'NONE' } })
      if (chargeback) {
        const answer = await w.actions.raiseChargebackForReversedOrder(s.orderId, { internalBypassToken: w.INTERNAL_ACTION_BYPASS })
        say(t, 'chargeback', answer)
        assert.equal(answer.manualResolutionRequired, true)
        return
      }
      const writer = await w.operatorRefund(w.shopRefundId)
      say(t, 'writer', writer)
      assert.equal(writer.success, false)
      assert.match(writer.error ?? '', /unfinished record of this refund/)
      const first = await w.deliverShopRefund()
      const second = await w.deliverShopRefund()
      say(t, 'first', first); say(t, 'second', second)
      assert.equal(first.outcome, 'quarantined-refusal')
      assert.equal(second.outcome, 'handled-unapplied-resolvable')
      const park = await parkRow(w)
      const { getExceptionInboxData, acknowledgeRefundParkSettledOutsideIms } = await exceptions()
      const row = (await getExceptionInboxData()).refundSyncParks.find((r) => r.id === park.id)!
      assert.deepEqual([row.manuallyRecordable, row.settledOutsideAcknowledgeable], [false, true])
      // An order that never had an invoice: no row, and no invoice id on it.
      await db.accountingSyncLog.deleteMany({ where: { type: 'SALES_INVOICE', referenceId: s.orderId } })
      await db.salesOrder.update({ where: { id: s.orderId }, data: { accountingInvoiceId: null } })
      assert.equal((await acknowledgeRefundParkSettledOutsideIms(park.id, 'credited by hand', null, { noCreditNoteNeeded: true })).success, true)
      assert.equal((await w.deliverShopRefund()).outcome, 'handled-unapplied-terminal')
    })
  })
}

test('the texts: the cancellation task names Record manually, and the chargeback is reported once', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    await w.cancelByShop()
    const [open] = await task(w)
    say(t, 'task', open)
    assert.match(open!.queryText, /use "Record manually" there instead/)
    for (let i = 0; i < 3; i++) await w.actions.raiseChargebackForReversedOrder(w.s.orderId, { internalBypassToken: w.INTERNAL_ACTION_BYPASS })
    const told = await w.db.activityLog.findMany({ where: { entityId: w.s.orderId, action: 'chargeback_requires_manual_handling' }, select: { description: true } })
    say(t, 'told', told)
    assert.equal(told.length, 1)
    assert.match(told[0]!.description ?? '', /The payment was taken back on a cancelled order\. IMS recorded nothing; credit the invoice by hand\./)
    const refused = await w.operatorRefund()
    assert.match(refused.error ?? '', /This order is cancelled, so IMS cannot refund it\. Nothing was saved\. If its invoice is in the accounting system, credit there by hand whatever is not credited yet; if the order has a task for that under Sync > Exceptions, the task says how\. If the customer paid and has not had all of it back, return the rest the way it was paid \(in the shop, for an order from a shop\)\./)
  })
})

test('two part refunds recorded by hand that add up to the whole order leave every account at nothing', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    const first = await priced(w, PLAIN, 2)
    const second = await priced(w, PLAIN, 2)
    await w.nightly()
    await w.cancelByShop()
    const { recordRefundParkManually } = await exceptions()
    for (const shop of [first, second]) {
      await shop.deliver()
      const park = await parkRow(w)
      const recorded = await recordRefundParkManually(park.id, shop.allocations, 'refunded in the shop', { confirmNotAlreadyCredited: true })
      assert.equal(recorded.success, true, JSON.stringify(recorded))
      say(t, 'books', await ledger(w))
      say(t, 'task', await task(w))
    }
    await w.releaseJob()
    await w.nightly()
    const { credited, sales4000, unearned, allocated, inventory } = await ledger(w)
    assert.deepEqual({ credited, sales: r2(credited - 40 + sales4000), unearned, allocated, inventory }, { credited: 40, sales: 0, unearned: 0, allocated: 0, inventory: 0 })
    assert.equal((await task(w))[0]!.status, 'DONE')
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------
// THE SAME MONEY NOT TWICE, and not lost: the two ways out against each other, against what is already settled, and against the cancel.
// ---------------------------------------------------------------------------------------------------------------------------------------

type Shop = Awaited<ReturnType<typeof priced>>
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const rowOf = async (w: World, shop: Shop) => w.db.shoppingSyncLog.findFirstOrThrow({ where: { entityId: w.s.orderId, externalId: String(shop.id), status: 'QUARANTINED' }, select: { id: true } })
const record = async (w: World, shop: Shop, parkId: string) => (await exceptions()).recordRefundParkManually(parkId, shop.allocations, 'refunded in the shop', { confirmNotAlreadyCredited: true })
const settle = async (parkId: string, number: string | null) => (await exceptions()).acknowledgeRefundParkSettledOutsideIms(parkId, 'credited by hand', number, number ? {} : { noCreditNoteNeeded: true })
const inXero = (number: string, total: number, shop: Shop) => xeroCreditNotes.set(number, { total, reference: String(shop.id) })
const creditedOnce = async (w: World) => ({ refunds: await w.db.salesOrderRefund.count({ where: { orderId: w.s.orderId, deletedAt: null } }), credited: (await ledger(w)).credited })

/** Holds the order's row lock while `first` and then `second` are started, so that they take it in that order. */
async function inOrder<A, B>(w: World, first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
  const { lockSalesOrder } = await import('@/lib/domain/sales/allocation-service')
  let started: [Promise<A>, Promise<B>] | undefined
  await w.db.$transaction(async (tx) => {
    await lockSalesOrder(tx, w.s.orderId)
    const a = first()
    await sleep(2_000)
    const b = second()
    await sleep(2_000)
    started = [a, b]
  }, { timeout: 60_000, maxWait: 20_000 })
  return Promise.all(started!)
}

for (const settleFirst of [false, true]) {
  test(`Record manually and "Settled outside IMS" at the same time, ${settleFirst ? 'settle' : 'record'} first: exactly one succeeds`, { skip, timeout: 300_000 }, async (t) => {
    await withOrder({ invoicePosted: true }, async (w) => {
      const shop = await priced(w, PLAIN, 4)
      await w.cancelByShop()
      await shop.deliver()
      const { id } = await rowOf(w, shop)
      inXero('CN-RACE', 40, shop)
      const byHand = () => record(w, shop, id)
      const outside = () => settle(id, 'CN-RACE')
      const [first, second] = settleFirst ? await inOrder(w, outside, byHand) : await inOrder(w, byHand, outside)
      say(t, 'first', first); say(t, 'second', second)
      assert.deepEqual([first.success, second.success], [true, false])
      assert.deepEqual(await creditedOnce(w), settleFirst ? { refunds: 0, credited: 0 } : { refunds: 1, credited: 40 })
    })
  })
}

test('Record manually twice at once records one refund and one credit note', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    const shop = await priced(w, PLAIN, 2)
    await w.cancelByShop()
    await shop.deliver()
    const { id } = await rowOf(w, shop)
    const results = await inOrder(w, () => record(w, shop, id), () => record(w, shop, id))
    say(t, 'results', results)
    assert.deepEqual(await creditedOnce(w), { refunds: 1, credited: 20 })
    assert.equal((await w.db.accountingSyncLog.count({ where: { type: 'CREDIT_NOTE', referenceId: { in: (await w.db.salesOrderRefund.findMany({ where: { orderId: w.s.orderId } })).map((r) => r.id) } } })), 1)
  })
})

for (const settledFirst of [true, false]) {
  test(`the task counts a refund settled outside IMS, ${settledFirst ? 'before' : 'after'} one recorded by hand, and closes when nothing is left`, { skip, timeout: 300_000 }, async (t) => {
    await withOrder({ invoicePosted: true }, async (w) => {
      const a = await priced(w, PLAIN, 2)
      const b = await priced(w, PLAIN, 2)
      await w.cancelByShop()
      await a.deliver()
      await b.deliver()
      inXero('CN-1', 20, a)
      const outside = async () => assert.equal((await settle((await rowOf(w, a)).id, 'CN-1')).success, true)
      const byHand = async () => assert.equal((await record(w, b, (await rowOf(w, b)).id)).success, true)
      await (settledFirst ? outside() : byHand())
      const [half] = await task(w)
      say(t, 'task after one', half)
      assert.equal(half!.status, 'OPEN')
      assert.match(half!.queryText, /Still to credit: 20\.00 GBP including VAT/)
      if (settledFirst) assert.match(half!.queryText, new RegExp(`WooCommerce refund ${a.id} of 20\\.00 was settled with CN-1`))
      await (settledFirst ? byHand() : outside())
      assert.equal((await task(w))[0]!.status, 'DONE')
    })
  })
}

/** What the old fault left of a shop refund: the rows, on a cancelled order, without its books. */
async function halfSave(w: World, shop: Shop, waiting: boolean) {
  assert.equal((await shop.deliver()).outcome, 'applied')
  await w.cancelByShop()
  const { id } = await w.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: w.s.orderId, externalRefundId: shop.id } })
  await w.db.accountingSyncLog.deleteMany({ where: { referenceId: id } })
  await w.db.shoppingSyncLog.deleteMany({ where: { entityId: w.s.orderId } })
  await w.db.salesOrderRefund.update({ where: { id }, data: { accountingRetryRequired: waiting, accountingRetrySyncs: w.s.rig.Prisma.DbNull, reversalStagingState: 'NOT_STAGED', accountingWarning: null, accountingCreditNoteId: null } })
  await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { refundStatus: 'NONE' } })
  return id
}

test('a half-saved row still waiting for its accounting is never completed, by the release job or "Retry Accounting"', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    const shop = await priced(w, PLAIN, 4)
    const id = await halfSave(w, shop, true)
    const job = await w.releaseJob()
    const retried = await w.actions.retryRefundAccounting(id, { internalBypassToken: w.INTERNAL_ACTION_BYPASS })
    say(t, 'job', job); say(t, 'retry', retried)
    assert.equal(retried.success, false)
    assert.match((retried as { error: string }).error, /cancelled/)
    assert.equal((await ledger(w)).credited, 0)
    assert.equal(await w.db.accountingSyncLog.count({ where: { type: 'CREDIT_NOTE', referenceId: id } }), 0)
  })
})

test('Record manually is refused while the order holds an unfinished refund, which the refusal names', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    const broken = await priced(w, PLAIN, 2)
    const next = await priced(w, PLAIN, 2)
    await halfSave(w, broken, false)
    await next.deliver()
    const refused = await record(w, next, (await rowOf(w, next)).id)
    say(t, 'refused', refused)
    assert.equal(refused.success, false)
    assert.match((refused as { error: string }).error, new RegExp(`unfinished record of WooCommerce refund ${broken.id}`))
    assert.deepEqual(await creditedOnce(w), { refunds: 1, credited: 0 })
    assert.equal((await task(w))[0]!.status, 'OPEN')
  })
})

test('"Settled outside IMS" checks the credit note\'s amount, and its reuse between two refunds of one order', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    const a = await priced(w, PLAIN, 2)
    const b = await priced(w, PLAIN, 2)
    await w.cancelByShop()
    await a.deliver()
    await b.deliver()
    const link = w.externalOrderId
    const name = (number: string, total: number | null) => xeroCreditNotes.set(number, { total, reference: link })
    name('CN-SMALL', 10); name('CN-NONE', null); name('CN-A', 20); name('CN-BOTH', 40); name('CN-B', 20)
    const first = (await rowOf(w, a)).id
    const second = (await rowOf(w, b)).id
    for (const number of ['CN-SMALL', 'CN-NONE']) assert.equal((await settle(first, number)).success, false, number)
    assert.equal((await settle(first, 'CN-A')).success, true)
    const reused = await settle(second, 'cn-a')
    say(t, 'reused', reused)
    assert.equal(reused.success, false)
    assert.equal((await settle(second, 'CN-B')).success, true)
    assert.equal((await task(w))[0]!.status, 'DONE')
  })
})

test('one credit note large enough for both refunds closes both', { skip, timeout: 300_000 }, async () => {
  await withOrder({ invoicePosted: true }, async (w) => {
    const a = await priced(w, PLAIN, 2)
    const b = await priced(w, PLAIN, 2)
    await w.cancelByShop()
    await a.deliver()
    await b.deliver()
    xeroCreditNotes.set('CN-BOTH', { total: 40, reference: w.externalOrderId })
    for (const shop of [a, b]) assert.equal((await settle((await rowOf(w, shop)).id, 'CN-BOTH')).success, true)
    assert.equal((await task(w))[0]!.status, 'DONE')
  })
})

test('"Settled outside IMS" cannot name the credit note IMS raised for another refund of the order', { skip, timeout: 300_000 }, async () => {
  await withOrder({ invoicePosted: true }, async (w) => {
    const a = await priced(w, PLAIN, 2)
    const b = await priced(w, PLAIN, 2)
    await w.cancelByShop()
    await a.deliver()
    await b.deliver()
    assert.equal((await record(w, a, (await rowOf(w, a)).id)).success, true)
    const { creditNoteNumber } = await w.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: w.s.orderId } })
    xeroCreditNotes.set(creditNoteNumber!, { total: 20, reference: w.externalOrderId })
    assert.equal((await settle((await rowOf(w, b)).id, creditNoteNumber)).success, false)
  })
})

const INVOICE_ROWS = {
  'none': null,
  'still pending': { status: 'PENDING' as const },
  'failed': { status: 'FAILED' as const },
  'voided': { status: 'SYNCED' as const, settlementBasis: 'VERIFIED_REVERSAL' },
}
for (const [name, invoice] of Object.entries(INVOICE_ROWS)) {
  for (const known of [false, true]) {
    // With an invoice id on the order and nothing to say it is gone, Xero may hold the invoice.
    const offered = !known || name === 'voided'
    test(`invoice ${name}, ${known ? 'an' : 'no'} invoice id on the order: Record manually is refused and "no credit note needed" is ${offered ? '' : 'not '}offered`, { skip, timeout: 300_000 }, async (t) => {
      await withOrder({ invoicePosted: false }, async (w) => {
        if (known) await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { accountingInvoiceId: `XERO-${w.s.orderId}` } })
        await w.cancelByShop()
        await w.deliverShopRefund()
        if (invoice) await w.db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: w.s.orderId, payload: { lines: [] }, ...invoice } as never })
        const park = await parkRow(w)
        const { recordRefundParkManually, getExceptionInboxData } = await exceptions()
        assert.equal((await getExceptionInboxData()).refundSyncParks.find((r) => r.id === park.id)!.noCreditNoteAllowed, offered)
        const refused = await recordRefundParkManually(park.id, [{ lineId: w.s.lineId, lineKind: 'sale', grossAmountForeign: 40 }], 'refunded', { confirmNotAlreadyCredited: true })
        say(t, 'record', refused)
        assert.equal(refused.success, false)
        const closed = await settle(park.id, null)
        say(t, 'settle', closed)
        assert.equal(closed.success, offered)
        assertNothingSaved(await w.measure(), 'nothing is saved')
      })
    })
  }
}

test('a refund recorded properly before the cancel and still waiting for its accounting is answered as recorded', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    const shop = await priced(w, PLAIN, 2)
    assert.equal((await shop.deliver()).outcome, 'applied')
    await w.cancelByShop()
    const { id } = await w.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: w.s.orderId } })
    await w.db.accountingSyncLog.deleteMany({ where: { referenceId: id } })
    await w.db.salesOrderRefund.update({ where: { id }, data: { accountingRetryRequired: true, accountingRetrySyncs: w.s.rig.Prisma.DbNull, reversalStagingState: 'NOT_STAGED', accountingWarning: null, accountingCreditNoteId: null } })
    const again = await shop.deliver()
    say(t, 'again', again)
    assert.equal(again.outcome, 'already-applied')
  })
})

test('the task raised after a part refund says what is already credited', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    const shop = await priced(w, PLAIN, 2)
    assert.equal((await shop.deliver()).outcome, 'applied')
    await w.cancelByShop()
    const [open] = await task(w)
    say(t, 'task', open)
    const { creditNoteNumber } = await w.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: w.s.orderId } })
    assert.match(open!.queryText, new RegExp(`credit note ${creditNoteNumber} of 20\\.00`))
    assert.match(open!.queryText, /Still to credit: 20\.00 GBP including VAT/)
    assert.doesNotMatch(open!.queryText, /cannot refund a cancelled order, so the invoice must be credited/)
  })
})

for (const cancelFirst of [false, true]) {
  test(`a cancel against a refund, the ${cancelFirst ? 'cancel' : 'refund'} winning: the books are whole either way`, { skip, timeout: 300_000 }, async (t) => {
    await withOrder({ invoicePosted: true }, async (w) => {
      const refund = () => w.operatorRefund()
      const cancel = () => w.cancelByShop()
      const [a, b] = cancelFirst ? await inOrder(w, cancel, refund) : await inOrder(w, refund, cancel)
      const answer = (cancelFirst ? b : a) as { success: boolean; error?: string }
      say(t, 'refund', answer)
      assert.equal(answer.success, !cancelFirst)
      if (cancelFirst) assertNothingSaved(await w.measure(), 'nothing is saved')
      else assert.deepEqual(await creditedOnce(w), { refunds: 1, credited: 40 })
      assert.equal((await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId } })).status, 'CANCELLED')
      assert.deepEqual((await task(w)).map((row) => row.status), cancelFirst ? ['OPEN'] : [])
    })
  })
}

test('with credit note posting switched off, Record manually on a cancelled order saves nothing', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    const key = 'xero_sync_credit_note'
    const previous = await w.db.setting.findUnique({ where: { key } })
    try {
      await w.cancelByShop()
      await w.deliverShopRefund()
      await w.db.setting.upsert({ where: { key }, create: { key, value: 'off' }, update: { value: 'off' } })
      const park = await parkRow(w)
      const { recordRefundParkManually } = await exceptions()
      const refused = await recordRefundParkManually(park.id, [{ lineId: w.s.lineId, lineKind: 'sale', grossAmountForeign: 40 }], 'refunded', { confirmNotAlreadyCredited: true })
      say(t, 'refused', refused)
      assert.match((refused as { error: string }).error, /credit note posting is switched off/)
      assertNothingSaved(await w.measure(), 'nothing is saved')
    } finally {
      if (previous) await w.db.setting.update({ where: { key }, data: { value: previous.value } })
      else await w.db.setting.deleteMany({ where: { key } })
    }
  })
})

test('one "order updated" delivery carrying both the cancel and the refund, through the webhook handler, parks the refund', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    const wanted: Array<[string, string]> = [['wc_initial_import_completed', 'true'], ['wc_sync_enabled', 'true'], ['wc_url', 'https://shop.example.invalid'], ['plugin_woocommerce_enabled', 'true']]
    const previous = await w.db.setting.findMany({ where: { key: { in: wanted.map(([key]) => key) } } })
    const shop = await priced(w, PLAIN, 4)
    const path = `/orders/${w.externalOrderId}/refunds`
    try {
      for (const [key, value] of wanted) await w.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
      shopRefunds.set(path, [shop.refund])
      const order = {
        id: Number(w.externalOrderId), number: w.externalOrderId, status: 'cancelled', currency: 'GBP', total: '40.00', total_tax: '0.00', shipping_total: '0.00', discount_total: '0.00',
        date_created: '2026-11-16T10:00:00', date_created_gmt: '2026-11-16T10:00:00', date_modified: '2026-11-17T10:00:00', date_modified_gmt: '2026-11-17T10:00:00', date_paid_gmt: '2026-11-16T10:00:00',
        billing: {}, shipping: {}, line_items: [], shipping_lines: [], fee_lines: [], coupon_lines: [], tax_lines: [], meta_data: [], refunds: [{ id: shop.id, total: '-40.00' }], customer_note: '', payment_method: '', prices_include_tax: false,
      }
      const { handleWcOrderDeliveryForTest } = await webhook()
      const response = await handleWcOrderDeliveryForTest(order)
      say(t, 'response', response)
      assert.equal(response.status, 200, JSON.stringify(response.body))
      assert.equal((await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId } })).status, 'CANCELLED')
      assert.deepEqual((await w.db.shoppingSyncLog.findMany({ where: { entityId: w.s.orderId, externalId: String(shop.id) } })).map((row) => row.status), ['QUARANTINED'])
      assertNothingSaved(await w.measure(), 'nothing is saved')
    } finally {
      shopRefunds.delete(path)
      await w.db.setting.deleteMany({ where: { key: { in: wanted.map(([key]) => key) } } })
      for (const row of previous) await w.db.setting.create({ data: { key: row.key, value: row.value } })
    }
  })
})

/** The real handler of an order delivery, as the inbox calls it. */
async function webhook() {
  const { processWcWebhookPayload } = await import('@/lib/connectors/woocommerce/webhooks')
  return {
    handleWcOrderDeliveryForTest: async (order: unknown) => {
      const response = await processWcWebhookPayload({ resource: 'orders', topic: 'order.updated', payload: order, originAttestation: 'store:shop.example.invalid' })
      return { status: response.status, body: await response.json() as unknown }
    },
  }
}

test('an operator\'s reason that names a credit note does not change which one the settlement is recorded against', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    const a = await priced(w, PLAIN, 2)
    const b = await priced(w, PLAIN, 2)
    await w.cancelByShop()
    await a.deliver()
    await b.deliver()
    for (const number of ['CN-REAL', 'CN-WORDS']) xeroCreditNotes.set(number, { total: 20, reference: w.externalOrderId })
    const { acknowledgeRefundParkSettledOutsideIms } = await exceptions()
    const reason = 'see (settled with Xero credit note CN-WORDS). Nothing was created in IMS'
    assert.equal((await acknowledgeRefundParkSettledOutsideIms((await rowOf(w, a)).id, reason, 'CN-REAL')).success, true)
    const [open] = await task(w)
    say(t, 'task', open)
    assert.match(open!.queryText, /was settled with CN-REAL/)
    assert.equal((await settle((await rowOf(w, b)).id, 'CN-REAL')).success, false, 'CN-REAL is used up')
    assert.equal((await settle((await rowOf(w, b)).id, 'CN-WORDS')).success, true, 'CN-WORDS was only mentioned')
  })
})

const UNFIT: Array<[string, { currency?: string | null; status?: string }, RegExp]> = [
  ['in another currency', { currency: 'EUR' }, /is in EUR, not GBP/],
  ['with no currency', { currency: null }, /states no currency/],
  ['still a draft', { status: 'DRAFT' }, /is not posted/],
  ['submitted for approval', { status: 'SUBMITTED' }, /is not posted/],
  ['of unknown status', { status: 'UNKNOWN' }, /is not posted/],
]
for (const [what, facts, said] of UNFIT) {
  test(`"Settled outside IMS" refuses a credit note ${what} on a cancelled order`, { skip, timeout: 300_000 }, async (t) => {
    await withOrder({ invoicePosted: true }, async (w) => {
      await w.cancelByShop()
      await w.deliverShopRefund()
      const park = await parkRow(w)
      xeroCreditNotes.set('CN-UNFIT', { total: 40, reference: w.externalOrderId, ...facts })
      const refused = await settle(park.id, 'CN-UNFIT')
      say(t, 'answer', refused)
      assert.equal(refused.success, false)
      assert.match((refused as { error: string }).error, said)
      assert.equal((await w.parks())[0]!.status, 'QUARANTINED')
      xeroCreditNotes.set('CN-UNFIT', { total: 40, reference: w.externalOrderId, status: 'PAID' })
      assert.equal((await settle(park.id, 'CN-UNFIT')).success, true, 'posted and paid')
    })
  })
}

for (const legacy of [false, true]) {
  test(`a credit note already naming another refund ${legacy ? 'in an older settlement note' : 'whose amount IMS does not know'} is not used again`, { skip, timeout: 300_000 }, async (t) => {
    await withOrder({ invoicePosted: true }, async (w) => {
      const a = await priced(w, PLAIN, 2)
      const b = await priced(w, PLAIN, 2)
      await w.cancelByShop()
      await a.deliver()
      await b.deliver()
      xeroCreditNotes.set('CN-BIG', { total: 400, reference: w.externalOrderId })
      const first = (await rowOf(w, a)).id
      assert.equal((await settle(first, 'CN-BIG')).success, true)
      const row = await w.db.shoppingSyncLog.findUniqueOrThrow({ where: { id: first }, select: { payload: true } })
      const payload = { ...(row.payload as Record<string, unknown>) }
      // Either the amount is gone from the settled row, or (a settlement made before the number was stored) only its note names the number.
      delete payload[legacy ? '_imsSettledOutside' : 'amount']
      await w.db.shoppingSyncLog.update({ where: { id: first }, data: { payload: payload as never } })
      const refused = await settle((await rowOf(w, b)).id, 'CN-BIG')
      say(t, 'answer', refused)
      assert.equal(refused.success, false)
      assert.match((refused as { error: string }).error, /IMS does not know/)
    })
  })
}

/** A held fee repayment (a refund parity hold), as the import words it: it refunds no goods and names the first refund's credit note. */
async function feeRepaymentPark(w: World, amount: string) {
  const { feeRepaymentHold } = await import('@/lib/domain/sales/refund-cn-parity')
  const externalId = String(nextExternalId++)
  const errorMessage = feeRepaymentHold({
    refundId: externalId, amount, currency: 'GBP',
    breakdown: { goods: 0, otherFees: 0, markedFees: 0, feeGrossMinor: 0 } as never,
    earlier: [{ label: 'the first refund', carriedMarkedFee: true, owedMinor: Math.round(Number(amount) * 100) }] as never,
  })!
  return w.db.shoppingSyncLog.create({
    data: { connector: 'woocommerce', direction: 'FROM_CONNECTOR', status: 'QUARANTINED', entityType: 'SalesOrder', entityId: w.s.orderId, externalId, recordKind: 'WC_REFUND_PARK', errorMessage, payload: { amount }, syncedAt: new Date() },
    select: { id: true },
  })
}
const namedCreditNote = (w: World, number: string, total: number | null, facts: { status?: string; currency?: string } = {}) => xeroCreditNotes.set(number, { total, reference: w.externalOrderId, ...facts })
const creditNoteOf = async (w: World) => (await w.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: w.s.orderId } })).creditNoteNumber!

test('a held fee repayment on a cancelled order is settled with the first refund\'s credit note, which must still be posted and in the order\'s currency', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    const shop = await priced(w, PLAIN, 4)
    await w.cancelByShop()
    await shop.deliver()
    assert.equal((await record(w, shop, (await rowOf(w, shop)).id)).success, true)
    const number = await creditNoteOf(w)
    const park = await feeRepaymentPark(w, '5.00')
    namedCreditNote(w, number, 40, { status: 'DRAFT' })
    assert.equal((await settle(park.id, number)).success, false, 'a draft')
    namedCreditNote(w, number, 40, { currency: 'EUR' })
    assert.equal((await settle(park.id, number)).success, false, 'another currency')
    namedCreditNote(w, number, 40)
    const settled = await settle(park.id, number)
    say(t, 'settled', settled)
    assert.equal(settled.success, true, JSON.stringify(settled))
  })
})

for (const total of [40, 30]) {
  test(`a credit note named for a 20.00 refund counts at its total of ${total}.00: the task says what is left, and Record manually credits no more than that`, { skip, timeout: 300_000 }, async (t) => {
    await withOrder({ invoicePosted: true }, async (w) => {
      const a = await priced(w, PLAIN, 2)
      const b = await priced(w, PLAIN, 2)
      await w.cancelByShop()
      await a.deliver()
      await b.deliver()
      namedCreditNote(w, 'CN-ALL', total)
      assert.equal((await settle((await rowOf(w, a)).id, 'CN-ALL')).success, true)
      const [open] = await task(w)
      say(t, 'task', open)
      if (total === 40) assert.equal(open!.status, 'DONE')
      else assert.match(open!.queryText, /Still to credit: 10\.00 GBP including VAT/)
      const second = (await rowOf(w, b)).id
      const refused = await record(w, b, second)
      say(t, 'record', refused)
      assert.equal(refused.success, false)
      assert.match((refused as { error: string }).error, new RegExp(`Only ${(40 - total).toFixed(2)} GBP of this order's invoice is left to credit`))
      assert.deepEqual(await creditedOnce(w), { refunds: 0, credited: 0 })
      // The way out, where the note covers this refund too.
      if (total === 40) assert.equal((await settle(second, 'CN-ALL')).success, true)
    })
  })
}

for (const total of [20, null]) {
  test(`a repayment settled with IMS's own credit note (total ${total ?? 'not stated'}) does not count that note twice at the cancel`, { skip, timeout: 300_000 }, async (t) => {
    await withOrder({ invoicePosted: true }, async (w) => {
      const shop = await priced(w, PLAIN, 2)
      assert.equal((await shop.deliver()).outcome, 'applied')
      const number = await creditNoteOf(w)
      const park = await feeRepaymentPark(w, '5.00')
      namedCreditNote(w, number, total)
      assert.equal((await settle(park.id, number)).success, true)
      await w.cancelByShop()
      const [open] = await task(w)
      say(t, 'task', open)
      assert.match(open!.queryText, /Still to credit: 20\.00 GBP including VAT/)
    })
  })
}

test('a cancel after everything is already credited raises no task to credit the invoice', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    const park = await feeRepaymentPark(w, '5.00')
    namedCreditNote(w, 'CN-WHOLE', 40)
    assert.equal((await settle(park.id, 'CN-WHOLE')).success, true)
    await w.cancelByShop()
    const tasks = await task(w)
    say(t, 'tasks', tasks)
    assert.deepEqual(tasks, [])
    assert.equal(await w.db.activityLog.count({ where: { entityId: w.s.orderId, action: 'cancelled_with_posted_invoice' } }), 0)
  })
})

/** Runs `body` with IMS's Sales Invoices posting switched off, as it is while another tool raises the invoices: the action then sends no stated gross. */
async function withSalesInvoicesOff(w: World, body: () => Promise<void>) {
  const key = 'xero_sync_sales_invoice'
  const previous = await w.db.setting.findUnique({ where: { key } })
  try {
    await w.db.setting.upsert({ where: { key }, create: { key, value: 'off' }, update: { value: 'off' } })
    await body()
  } finally {
    if (previous) await w.db.setting.update({ where: { key }, data: { value: previous.value } })
    else await w.db.setting.deleteMany({ where: { key } })
  }
}
/** As a settlement made before the credit note was stored beside it: only its note names the number. */
async function forgetStoredNote(w: World, parkId: string) {
  const row = await w.db.shoppingSyncLog.findUniqueOrThrow({ where: { id: parkId }, select: { payload: true } })
  const payload = { ...(row.payload as Record<string, unknown>) }
  delete payload._imsSettledOutside
  await w.db.shoppingSyncLog.update({ where: { id: parkId }, data: { payload: payload as never } })
}

test('with Sales Invoices posting off, Record manually still credits no more than the named credit notes leave', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    await withSalesInvoicesOff(w, async () => {
      const a = await priced(w, PLAIN, 2)
      const b = await priced(w, PLAIN, 2)
      await w.cancelByShop()
      await a.deliver()
      await b.deliver()
      namedCreditNote(w, 'CN-ALL', 40)
      assert.equal((await settle((await rowOf(w, a)).id, 'CN-ALL')).success, true)
      const refused = await record(w, b, (await rowOf(w, b)).id)
      say(t, 'record', refused)
      assert.equal(refused.success, false)
      assert.match((refused as { error: string }).error, /Only 0\.00 GBP of this order's invoice is left to credit/)
      assert.deepEqual(await creditedOnce(w), { refunds: 0, credited: 0 })
    })
  })
})

test('the writer refuses to record a held refund whose amount it cannot read, rather than skip the check', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    await w.cancelByShop()
    await w.deliverShopRefund()
    const park = await parkRow(w)
    await w.db.shoppingSyncLog.update({ where: { id: park.id }, data: { payload: {} } })
    const result = await w.s.rig.createSalesOrderRefund(w.db, {
      orderId: w.s.orderId, lines: [{ lineId: w.s.lineId, productId: w.s.productId, description: 'sh', qty: 4, totalBase: 40, totalForeign: 40 }],
      reason: 'by hand', creditNotePrefix: 'X-', externalRefundId: w.shopRefundId, recordOnCancelledOrder: { parkId: park.id },
    })
    say(t, 'result', result)
    assert.equal(result.success, false)
    assert.match((result as { error: string }).error, /carries no amount/)
    assertNothingSaved(await w.measure(), 'nothing is saved')
  })
})

for (const units of [3, 2]) {
  test(`where a settled credit note's total is unknown, a refund of ${units} units ${units === 3 ? 'above what can be left is refused' : 'that fits what can be left is recorded'}`, { skip, timeout: 300_000 }, async (t) => {
    await withOrder({ invoicePosted: true }, async (w) => {
      const a = await priced(w, PLAIN, 2)
      const b = await priced(w, PLAIN, units)
      await w.cancelByShop()
      await a.deliver()
      await b.deliver()
      namedCreditNote(w, 'CN-OLD', 20)
      const first = (await rowOf(w, a)).id
      assert.equal((await settle(first, 'CN-OLD')).success, true)
      await forgetStoredNote(w, first)
      const answer = await record(w, b, (await rowOf(w, b)).id)
      say(t, 'record', answer)
      assert.equal(answer.success, units === 2, JSON.stringify(answer))
    })
  })
}

test('a settled fee repayment whose credit note total is unknown does not count its own amount against the invoice', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    const shop = await priced(w, PLAIN, 4)
    await w.cancelByShop()
    await shop.deliver()
    const own = (await rowOf(w, shop)).id
    const fee = await feeRepaymentPark(w, '25.00')
    namedCreditNote(w, 'CN-FIRST', 5)
    assert.equal((await settle(fee.id, 'CN-FIRST')).success, true)
    await forgetStoredNote(w, fee.id)
    const recorded = await record(w, shop, own)
    say(t, 'record', recorded)
    assert.equal(recorded.success, true, JSON.stringify(recorded))
  })
})

test('a repayment settled with IMS\'s own credit note does not stop that note covering another refund', { skip, timeout: 300_000 }, async (t) => {
  await withOrder({ invoicePosted: true }, async (w) => {
    const a = await priced(w, PLAIN, 2)
    const b = await priced(w, PLAIN, 2)
    await w.cancelByShop()
    await a.deliver()
    await b.deliver()
    assert.equal((await record(w, a, (await rowOf(w, a)).id)).success, true)
    const number = await creditNoteOf(w)
    namedCreditNote(w, number, 40)
    assert.equal((await settle((await feeRepaymentPark(w, '5.00')).id, number)).success, true)
    const settled = await settle((await rowOf(w, b)).id, number)
    say(t, 'settled', settled)
    assert.equal(settled.success, true, JSON.stringify(settled))
  })
})

for (const [what, facts] of [['a draft', { status: 'DRAFT' }], ['in another currency', { currency: 'EUR' }]] as const) {
  test(`a repayment settled before the cancel with a credit note that is ${what} does not hide the invoice still to be credited`, { skip, timeout: 300_000 }, async (t) => {
    await withOrder({ invoicePosted: true }, async (w) => {
      const park = await feeRepaymentPark(w, '40.00')
      namedCreditNote(w, 'CN-UNFIT', 40, facts)
      assert.equal((await settle(park.id, 'CN-UNFIT')).success, true, 'an order that is not cancelled refuses nothing new')
      await w.cancelByShop()
      const [open] = await task(w)
      say(t, 'task', open)
      assert.equal(open?.status, 'OPEN')
      assert.match(open!.queryText, /Still to credit: at most 40\.00 GBP including VAT/)
      assert.match(open!.queryText, /not counted/)
    })
  })
}

// Before a cancel only a refund parity hold can be settled outside IMS, so that is where an unposted note can have been named.
for (const [what, facts, counts] of [
  ['a draft', { status: 'DRAFT', total: 20 }, true],
  ['submitted for approval', { status: 'SUBMITTED', total: 20 }, true],
  ['voided', { status: 'VOIDED', total: 20 }, false],
  ['deleted', { status: 'DELETED', total: 20 }, false],
] as const) {
  test(`a credit note that was ${what} when it was named before the cancel ${counts ? 'still counts against Record manually, as it can be posted later' : 'counts for nothing: it can never be posted'}`, { skip, timeout: 300_000 }, async (t) => {
    await withOrder({ invoicePosted: true }, async (w) => {
      const first = await feeRepaymentPark(w, '5.00')
      namedCreditNote(w, 'CN-LATER', facts.total, { status: facts.status })
      const named = await settle(first.id, 'CN-LATER')
      assert.equal(named.success, true, JSON.stringify(named))
      const whole = await priced(w, PLAIN, 4)
      await w.cancelByShop()
      // The task stays cautious the other way: the note is not certainly a credit, so the whole invoice is still asked for.
      const [open] = await task(w)
      assert.equal(open?.status, 'OPEN')
      assert.match(open!.queryText, /Still to credit: at most 40\.00 GBP/)
      await whole.deliver()
      const park = (await rowOf(w, whole)).id
      const answer = await record(w, whole, park)
      say(t, 'record', answer)
      assert.equal(answer.success, !counts, JSON.stringify(answer))
      if (!counts) return
      const { error } = answer as { error: string }
      assert.match(error, /Only 20\.00 GBP/)
      assert.match(error, /credit note CN-LATER, which was not a posted one .*check it in Xero/)
      // The way forward where that note turns out not to cover it: credit by hand and name the new note.
      namedCreditNote(w, 'CN-HAND', 40)
      assert.equal((await settle(park, 'CN-HAND')).success, true)
    })
  })
}
