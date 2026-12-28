import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import type { BusinessIdFact } from '@/lib/domain/cart/quote/types'
import { couponFact, type DepsOptions } from '../helpers/cart-checkout-fixtures'
import { completionShop } from '../helpers/cart-completion-world'

/**
 * A PAID WEBSHOP ORDER THAT HAS NOT SHIPPED CAN BE REFUNDED AND THEN CANCELLED, from a basket through the real checkout, against a real database. Its invoice is
 * posted, so Cancel waits for a full refund; the order page offers Refund (`readRefundBeforeCancel`, `canRefundOrder`) and its dialog's own request is sent to the
 * app's refund and status actions. The queued credit note totals what the posted invoice totals, to the penny, and cancelling leaves nothing reserved.
 * While the invoice is not posted, Refund is not offered and Cancel is accepted instead.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-order-refund-before-cancel.test.ts would have been skipped')
}
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn } })
const STAFF = 'test-webshop-refund-staff'
// The duty step of a cross-border quote, stubbed: nothing is asked outside.
const CROSS_BORDER = {
  dutyConfig: { ddpCountries: ['US'], includeHandling: false, transportMode: 'courier' as const, preferentialRates: false, exportCountry: 'GB' }, euFeeConfig: {},
  duty: { ok: true as const, value: { state: 'usable' as const, duty: '10.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'GBP' } },
}

type Spec = { country: string; items: Array<{ price: string; quantity: number }>; codes?: string[]; deps?: Partial<DepsOptions>; patch?: { customerType: 'business'; vatNumber: string }; queuedOnly?: boolean; giftCard?: boolean }

test('a paid, unshipped webshop order is refunded and then cancelled', { skip }, async (t) => {
  const realAuth = await import('@/lib/auth/server')
  const session = { user: { id: STAFF, role: 'ADMIN' } }
  mock.module('@/lib/auth/server', {
    namedExports: { ...realAuth, requirePermission: async () => session, requireInternalUser: async () => session, requireRole: async () => session, requireApiAuth: async () => session, requireFreshPermission: async () => session, freshAuthFailureResult: () => null },
  })
  const shopping = await import('@/lib/shopping')
  mock.module('@/lib/shopping', { namedExports: { ...shopping, enqueueStockSync: async () => {}, scheduleShoppingOrderStatusPush: () => {} } })
  const world = await completionShop()
  const { shop, item } = world
  const { db, basket, deps } = shop

  // The total of every posted credit note printed: the writer's own planner on the queued payload, rounding line included.
  const printed: number[] = []
  const document = await import('@/lib/domain/sales/credit-note-document')
  mock.module('@/lib/domain/sales/credit-note-document', {
    namedExports: {
      ...document,
      postedCreditNoteModel: (input: Parameters<typeof document.postedCreditNoteModel>[0]) => {
        const model = document.postedCreditNoteModel(input)
        printed.push(model.total.gross)
        return model
      },
    },
  })

  const { startCheckout } = await import('@/lib/domain/cart/checkout/start')
  const { payCheckout } = await import('@/lib/domain/cart/checkout/pay')
  const { completeCheckout } = await import('@/lib/domain/cart/checkout/complete')
  const { getSalesOrder, createRefund, updateSalesOrderStatus } = await import('@/app/actions/sales')
  const { CANCELLED_ORDER_REFUND_REFUSAL } = await import('@/lib/domain/sales/cancelled-order-refund')
  const { readRefundBeforeCancel } = await import('@/lib/domain/sales/refund-before-cancel')
  const { canRefundOrder } = await import('@/lib/domain/sales/fulfilment-summary')
  const { buildRefundRequest } = await import('@/lib/domain/sales/sales-order-money-view')
  const { euCreditNoteSchemePostingRefusal, finalSchemeAndPolicyCheck } = await import('@/lib/connectors/xero/scheme-posting-check')
  const { buildSalesInvoicePayload } = await import('@/lib/connectors/xero/invoices')
  const { GET } = await import('@/app/api/credit-note/[id]/route')

  const [gb, de] = shop.made.rates
  const gbBefore = await db.taxRate.findUniqueOrThrow({ where: { id: gb! } })
  await db.taxRate.update({ where: { id: gb! }, data: { accountingTaxType: 'OUTPUT2' } })
  await db.taxRate.update({ where: { id: de! }, data: { reportingCategory: 'IOSS', schemePostingTaxType: 'ZERORATEDOUTPUT', accountingTaxType: 'OUTPUT2' } })
  const settingsBefore = await db.setting.findMany({ where: { key: { in: ['xero_sync_credit_note', 'return_cases_enabled'] } } })
  await db.setting.upsert({ where: { key: 'xero_sync_credit_note' }, create: { key: 'xero_sync_credit_note', value: 'draft' }, update: { value: 'draft' } })
  await db.setting.deleteMany({ where: { key: 'return_cases_enabled' } })
  await db.user.upsert({ where: { id: STAFF }, create: { id: STAFF, email: `${STAFF}@example.invalid`, name: 'staff', passwordHash: 'x' }, update: {} })
  t.after(async () => {
    const orders = await world.orderIds()
    const refunds = (await db.salesOrderRefund.findMany({ where: { orderId: { in: orders } }, select: { id: true } })).map((r) => r.id)
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: refunds } } })
    await db.salesOrderRefundLine.deleteMany({ where: { refundId: { in: refunds } } })
    await db.salesOrderRefund.deleteMany({ where: { id: { in: refunds } } })
    await db.taxRate.update({ where: { id: gb! }, data: { accountingTaxType: gbBefore.accountingTaxType } })
    await db.setting.deleteMany({ where: { key: { in: ['xero_sync_credit_note', 'return_cases_enabled'] } } })
    if (settingsBefore.length > 0) await db.setting.createMany({ data: settingsBefore.map(({ key, value }) => ({ key, value })) })
    await world.cleanUp()
  })

  /** An order made by the checkout: basket, start, payment, completion; then, unless `queuedOnly`, its queued invoice marked as the poster leaves a posted one. */
  async function postedOrder({ country, items, codes, deps: over = {}, patch = undefined, queuedOnly = false, giftCard = false }: Spec) {
    const bought = []
    for (const spec of items) bought.push({ ...(await item(spec.price, 1000)), quantity: spec.quantity })
    const card = giftCard ? await item('25.00', 0, { taxCategory: 'ZERO' }) : null
    if (card) bought.push({ ...card, quantity: 1 })
    const address = { country, postcode: '10115', city: 'Town', line1: '1 Test Street' }
    const cart = await basket(bought.map((p) => ({ productId: p.id, quantity: p.quantity })), { shipTo: address, contact: { name: 'Zebediah Quillfeather', email: world.email(), phone: null }, ...(codes ? { codes } : {}), ...patch })
    const { quote } = await import('@/lib/domain/cart/quote/gather-facts')
    const { cartToQuoteInput } = await import('@/lib/domain/cart/basket/service')
    const now = new Date()
    const using = deps({ overrides: CROSS_BORDER, ...(card ? { virtual: [card.id] } : {}), ...over })
    const priced = await quote(cartToQuoteInput(cart.view, now), using)
    assert.equal(priced.status, 'complete', JSON.stringify(priced))
    const started = await startCheckout({ cartId: cart.id, owner: cart.owner, expectedTotal: (priced as { amountDue: string }).amountDue, expectedCurrency: 'GBP', deps: using, now })
    assert.ok(started.ok, JSON.stringify(started))
    const provider = world.provider() as unknown as import('@/lib/domain/cart/providers/payment').PaymentProvider
    const paid = await payCheckout({ checkoutId: started.checkout.id, owner: cart.owner, returnUrl: null, now: new Date(), provider })
    assert.ok(paid.ok && paid.status === 'PAID', JSON.stringify(paid))
    const completed = await completeCheckout(started.checkout.id, new Date(), { provider })
    assert.ok(completed.ok, JSON.stringify(completed))
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: completed.orderId }, include: { lines: true, shoppingLinks: true } })
    assert.equal(order.shoppingLinks.length, 0)
    assert.ok(order.paidAt)
    assert.equal(await db.shipment.count({ where: { orderId: order.id, status: 'SHIPPED' } }), 0)

    const [created, ...more] = await db.accountingSyncLog.findMany({ where: { referenceId: order.id, type: 'SALES_INVOICE' } })
    assert.equal(more.length, 0)
    const invoice = created!.payload as Record<string, unknown> & { orderTotal?: number }
    assert.equal(invoice.orderTotal, order.totalForeign.toNumber(), 'the invoice is held to the order total')
    const invoiceId = `inv-${order.id}`
    if (!queuedOnly) {
      await db.accountingSyncLog.update({ where: { id: created!.id }, data: { status: 'SYNCED', externalTransactionId: invoiceId } })
      await db.salesOrder.update({ where: { id: order.id }, data: { accountingInvoiceId: invoiceId, accountingInvoiceConnector: 'xero' } })
    }
    const sent = buildSalesInvoicePayload(invoice as never, 'AUTHORISED', 'contact', new Set(), 'GBP', '860', (type: string) => (type === 'OUTPUT2' ? 20 : 0)) as { LineItems: Array<{ Description: string }> }
    const rounded = sent.LineItems.some((l) => l.Description === 'Rounding adjustment')
    return { order, invoice, invoiceRowId: created!.id, products: bought.map((p) => p.id), total: order.totalForeign.toNumber(), rounded, units: bought.reduce((sum, p) => sum + p.quantity, 0) }
  }
  type Made = Awaited<ReturnType<typeof postedOrder>>

  const held = async (made: Made) => ({
    reserved: (await db.stockLevel.findMany({ where: { productId: { in: made.products } } })).reduce((sum, level) => sum + level.reservedQty.toNumber(), 0),
    allocations: await db.orderAllocation.count({ where: { orderId: made.order.id } }),
  })

  /** What the order page reads and asks, and what its dialog would send (moneyViewOrderOf in so-detail-client.tsx). */
  async function page(made: Made) {
    const order = (await getSalesOrder(made.order.id))!
    const prior = order.refunds.flatMap((refund) => refund.lines)
    const offered = canRefundOrder({
      status: order.status, refundStatus: order.refundStatus, partlyShipped: order.partlyShipped === true, exchangeOffered: false,
      refundBeforeCancel: order.refundBeforeCancel, amountLeft: (order.refundAmountLeft ?? 0) > 0,
      booked: { hasPayment: order.payments.some((payment) => !payment.refundId), hasInvoice: Boolean(order.invoiceNumber), paidAt: order.paidAt ? new Date(order.paidAt) : null },
    })
    const shippingLeft = order.refundShippingLeft ?? 0
    const moneyOrder = {
      pricesIncludeVat: order.amountsIncludeVat, taxRatePercent: order.taxRatePercent, subtotalForeign: order.subtotalForeign, discountAmount: order.discountAmount,
      shippingForeign: order.shippingForeign, taxForeign: order.taxForeign, totalForeign: order.totalForeign, storeCreditForeign: order.storeCreditForeign, fxRateToBase: order.fxRateToBase,
      currencyMinorUnits: order.currencyMinorUnits, priorRefundLines: prior, discount: { amount: order.discountAmount, amountsIncludeVat: order.amountsIncludeVat, split: order.discountTaxSplit }, lines: order.lines,
    }
    /** `units`: how many of each line, at most what is left of it. */
    const request = (units: number, withShipping: boolean) => buildRefundRequest(moneyOrder, order.lines.map((line) => ({
      lineId: line.id,
      qty: Math.min(units, line.qty - prior.filter((p) => p.salesOrderLineId === line.id).reduce((sum, p) => sum + p.qty, 0)),
    })).filter((selection) => selection.qty > 0), withShipping ? shippingLeft : 0)
    return { order, offered, shippingLeft, request }
  }

  /** The refund the dialog sends, and the total of the credit note queued for it. */
  async function refund(made: Made, units: number, withShipping: boolean) {
    assert.equal(await readRefundBeforeCancel(db, made.order.id), true)
    const shown = await page(made)
    assert.equal(shown.order.refundBeforeCancel, true)
    assert.equal(shown.offered, true, 'the page offers Refund')
    const sent = shown.request(units, withShipping)
    const result = await createRefund(made.order.id, sent.lines, 'Customer refund')
    assert.ok(result.success, result.error)
    assert.equal(result.recordedNetForeign, sent.total.net, 'what was previewed is what was recorded')
    const row = await db.salesOrderRefund.findFirstOrThrow({ where: { orderId: made.order.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })
    const queued = await db.accountingSyncLog.findMany({ where: { referenceId: row.id, type: 'CREDIT_NOTE' } })
    assert.deepEqual(queued.map((r) => [r.status, r.errorMessage]), [['PENDING', null]])
    const note = queued[0]!.payload as Record<string, unknown> & { orderTotal?: number }
    assert.equal(await euCreditNoteSchemePostingRefusal(note), null)
    assert.deepEqual(await finalSchemeAndPolicyCheck(note, 'create')({ method: 'PUT', path: 'CreditNotes' } as never), { ok: true })
    printed.length = 0
    const response = await GET(new Request(`http://localhost/api/credit-note/${row.id}`) as never, { params: Promise.resolve({ id: row.id }) })
    assert.equal(response.status, 200)
    assert.equal(printed.length, 1)
    return { note, total: printed[0]! }
  }

  const cancel = (made: Made) => updateSalesOrderStatus(made.order.id, 'CANCELLED')
  const refused = async (made: Made) => {
    const result = await cancel(made)
    assert.equal(result.success, false)
    assert.match(result.error ?? '', /Refund the order in full first/)
  }
  async function cancelled(made: Made) {
    const result = await cancel(made)
    assert.ok(result.success, result.error)
    assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: made.order.id } })).status, 'CANCELLED')
    assert.deepEqual(await held(made), { reserved: 0, allocations: 0 })
    // The invoice was credited in full first, so no "credit this invoice by hand" task is raised.
    assert.equal(await db.wmsOperatorTask.count({ where: { orderId: made.order.id, reason: 'CANCELLED_POSTED_INVOICE' } }), 0)
  }

  async function inFull(spec: Spec) {
    const made = await postedOrder(spec)
    assert.equal((await held(made)).reserved, made.units, 'the order holds its stock')
    assert.ok(made.order.shippingForeign.toNumber() > 0, 'shipping is charged')
    await refused(made)
    assert.equal((await page(made)).shippingLeft, made.order.shippingForeign.toNumber(), 'the whole shipping charge is offered')
    const { note, total } = await refund(made, 1000, true)
    assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: made.order.id } })).refundStatus, 'FULL')
    assert.deepEqual([note.orderTotal, total], [made.total, made.total], 'the credit note totals what the posted invoice totals')
    await cancelled(made)
    return { made, note }
  }

  const COUPON: Spec = {
    country: 'GB', items: [{ price: '3.33', quantity: 3 }, { price: '1.99', quantity: 7 }], codes: ['TEN'],
    deps: { coupons: [couponFact(0, 'percent', '10')], shippingNet: '3.33' },
  }

  await t.test('a home order', async () => {
    await inFull({ country: 'GB', items: [{ price: '10.00', quantity: 2 }] })
  })

  await t.test('an order stamped IOSS', async () => {
    const { made, note } = await inFull({ country: 'DE', items: [{ price: '10.00', quantity: 2 }] })
    assert.equal(made.order.euVatRegime, 'IOSS')
    assert.equal((note._euVatTreatment as { document?: string } | undefined)?.document, 'credit-note')
  })

  await t.test('a DDP order, with its duty fee', async () => {
    const { made } = await inFull({ country: 'DE', items: [{ price: '200.00', quantity: 1 }] })
    assert.equal(made.order.euVatRegime, 'DDP')
    assert.ok(made.order.lines.some((l) => l.wclcFeeKind !== null), 'a duty fee was charged')
  })

  await t.test('an EU business order, reverse charged', async () => {
    const vatNumber = 'DE123456789'
    const { made } = await inFull({
      country: 'DE', items: [{ price: '10.00', quantity: 2 }], patch: { customerType: 'business', vatNumber },
      deps: { businessId: { state: 'valid', identifier: { kind: 'vat_number', value: vatNumber } } as BusinessIdFact },
    })
    assert.equal((made.invoice._euVatTreatment as { route?: string } | undefined)?.route, 'b2b_zero_rate')
    assert.equal(made.order.taxForeign.toNumber(), 0, 'no VAT is charged')
  })

  await t.test('an order with a coupon and shipping whose lines do not add up to the pinned total', async () => {
    const { made } = await inFull(COUPON)
    assert.ok(made.order.ledgerTotalPinned)
    assert.ok(made.order.lines.some((l) => Number(l.couponDiscountAmount ?? 0) > 0), 'the coupon took something off')
    assert.ok(made.rounded, 'the invoice needs a rounding line to reach the total')
  })

  await t.test('a partial refund leaves Cancel refused; after the rest it is accepted', async () => {
    const made = await postedOrder(COUPON)
    await refused(made)
    const first = await refund(made, 2, false)
    assert.equal(first.note.orderTotal, undefined)
    assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: made.order.id } })).refundStatus, 'PARTIAL')
    await refused(made)
    const rest = await refund(made, 1000, true)
    assert.equal(rest.note.orderTotal, undefined, 'neither of two notes is the whole invoice')
    // Neither note is held to the order total: the accounting system rounds each of its lines' net and VAT to the penny, and the order's own VAT
    // total is rounded once. The refund's cut of a part's net is rounded to the penny too (up to 0.5p), but the last refund takes the remainder, so
    // that cancels between the two notes. What is left is about 0.5p of VAT for each note line plus 0.5p for the order; the bound is wider.
    const noteLines = [first, rest].reduce((sum, { note }) => sum + (note.lines as unknown[]).length, 0)
    const apart = Math.abs(Math.round((first.total + rest.total - made.total) * 100))
    t.diagnostic(`invoice ${made.total.toFixed(2)}, credit notes ${first.total.toFixed(2)} + ${rest.total.toFixed(2)}: ${apart}p apart over ${noteLines} lines`)
    assert.ok(apart <= Math.floor(noteLines * 1.1), `${apart}p apart over ${noteLines} note lines`)
    await cancelled(made)
  })

  await t.test('an invoice staff recorded as posted by typing its id: Cancel waits for a refund made here, then is accepted', async () => {
    const made = await postedOrder({ country: 'GB', items: [{ price: '10.00', quantity: 2 }], queuedOnly: true })
    // As settling the failed row by hand leaves it: the typed document id is the only evidence, and the order names no invoice.
    await db.accountingSyncLog.update({ where: { id: made.invoiceRowId }, data: { status: 'SYNCED', externalTransactionId: `typed-${made.order.id}`, settlementBasis: 'OPERATOR_ASSERTION' } })
    const result = await cancel(made)
    assert.equal(result.success, false)
    assert.match(result.error ?? '', new RegExp(`An operator recorded this order's invoice as posted to xero \\(document typed-${made.order.id}\\)`))
    const { note } = await refund(made, 1000, true)
    // IMS never read that document, so nothing of it (its total included) is carried onto the credit note.
    assert.equal(note.orderTotal, undefined)
    assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: made.order.id } })).refundStatus, 'FULL')
    await cancelled(made)
  })

  await t.test('a hand-recorded invoice on an IOSS order with a gift card: the stamp still gives the credit note its treatment and the card No VAT', async () => {
    const made = await postedOrder({ country: 'DE', items: [{ price: '10.00', quantity: 2 }], giftCard: true, queuedOnly: true })
    assert.equal(made.order.euVatRegime, 'IOSS')
    await db.accountingSyncLog.update({ where: { id: made.invoiceRowId }, data: { status: 'SYNCED', externalTransactionId: `typed-${made.order.id}`, settlementBasis: 'OPERATOR_ASSERTION' } })
    assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: made.order.id }, select: { accountingInvoiceId: true } })).accountingInvoiceId, null)
    const result = await cancel(made)
    assert.equal(result.success, false)
    assert.match(result.error ?? '', new RegExp(`document typed-${made.order.id}`))
    const { note, total } = await refund(made, 1000, true)
    const treated = note as typeof note & { _euVatTreatment?: { document?: string }; lines: Array<{ quantity: number; unitAmount: number; taxType?: string; noTaxKind?: string }> }
    assert.equal(treated._euVatTreatment?.document, 'credit-note')
    assert.deepEqual(treated.lines.filter((l) => l.noTaxKind === 'gift-card-no-tax').map((l) => [l.quantity * l.unitAmount, l.taxType]), [[25, 'NONE']])
    assert.equal(note.orderTotal, undefined)
    assert.equal(total, made.total, 'the credit note totals the order')
    assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: made.order.id } })).refundStatus, 'FULL')
    await cancelled(made)
  })

  await t.test('while the invoice is not posted, Refund is not offered and Cancel stops the invoice', async () => {
    const made = await postedOrder({ country: 'GB', items: [{ price: '10.00', quantity: 2 }], queuedOnly: true })
    const sync = () => db.accountingSyncLog.findUniqueOrThrow({ where: { id: made.invoiceRowId } })
    for (const status of ['FAILED', 'PENDING'] as const) {
      await db.accountingSyncLog.update({ where: { id: made.invoiceRowId }, data: { status } })
      assert.equal(await readRefundBeforeCancel(db, made.order.id), false, status)
      assert.equal((await page(made)).offered, false, `${status}: the page offers no Refund`)
    }
    // Being sent at that moment: Cancel waits.
    await db.accountingSyncLog.update({ where: { id: made.invoiceRowId }, data: { status: 'PROCESSING', processingStartedAt: new Date() } })
    const early = await cancel(made)
    assert.equal(early.success, false)
    assert.match(early.error ?? '', /is being posted/)
    await db.accountingSyncLog.update({ where: { id: made.invoiceRowId }, data: { status: 'PENDING', processingStartedAt: null } })

    const later = (await page(made)).request(1000, false)
    await cancelled(made)
    assert.equal((await sync()).status, 'CANCELLED', 'the invoice will not be sent')
    const result = await createRefund(made.order.id, later.lines, 'Customer refund')
    assert.equal(result.success, false)
    assert.equal(result.error, CANCELLED_ORDER_REFUND_REFUSAL)
    assert.equal(await db.salesOrderRefund.count({ where: { orderId: made.order.id } }), 0)
    assert.equal(await db.accountingSyncLog.count({ where: { referenceId: made.order.id, type: 'CREDIT_NOTE' } }), 0)
  })
})
