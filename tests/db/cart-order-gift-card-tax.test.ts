import '../helpers/xero-attested.ts'
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import type { BusinessIdFact } from '@/lib/domain/cart/quote/types'
import { couponFact, type DepsOptions } from '../helpers/cart-checkout-fixtures'
import { completionShop } from '../helpers/cart-completion-world'

/**
 * A GIFT CARD SOLD IN THE WEBSHOP POSTS ON NO VAT, on its invoice and on every credit note, whatever the order's VAT treatment: from a basket through
 * the real completion and the real refund to the queued rows, against a real database. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-order-gift-card-tax.test.ts would have been skipped')
}
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)
process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = 'false'
const STAFF = 'test-webshop-card-staff'

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

const DUTY = { ok: true as const, value: { state: 'usable' as const, duty: '10.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'GBP' } }
const dutyConfig = (ddpCountries: string[]) => ({ ddpCountries, includeHandling: false, transportMode: 'courier' as const, preferentialRates: false, exportCountry: 'GB' })

type Line = { description: string; quantity: number; unitAmount: number; accountCode: string; taxType?: string; noTaxKind?: string; taxRateId?: string; taxRatePosted?: number }
type Payload = Record<string, unknown> & { lines: Line[]; _euVatTreatment?: { route: string; schemePostingTaxType: string | null } }

test('a gift card bought in the webshop posts on No VAT, invoice and credit note', { skip }, async (t) => {
  // A refund staff record themselves (the discount rules are asked of it, not of the shop's own): the signed-in person the action asks for.
  const realAuth = await import('@/lib/auth/server')
  const session = { user: { id: STAFF, role: 'ADMIN' } }
  mock.module('@/lib/auth/server', {
    namedExports: { ...realAuth, requirePermission: async () => session, requireInternalUser: async () => session, requireRole: async () => session, requireFreshPermission: async () => session, freshAuthFailureResult: () => null },
  })
  const world = await completionShop()
  const { shop, item } = world
  const { db, basket, deps } = shop
  const { startCheckout } = await import('@/lib/domain/cart/checkout/start')
  const { payCheckout } = await import('@/lib/domain/cart/checkout/pay')
  const { completeCheckout } = await import('@/lib/domain/cart/checkout/complete')
  const { createRefund } = await import('@/app/actions/sales')
  const { rememberGiftCardProducts } = await import('@/lib/domain/sales/gift-card-product')
  const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
  const { predictedUntaxedTotal } = await import('@/lib/domain/accounting/eu-vat-treatment')
  const { findSalesDocumentTaxTypeProblems } = await import('@/lib/domain/accounting/sales-document-tax-types')
  const { euCreditNoteSchemePostingRefusal, composeFinalBeforePost } = await import('@/lib/connectors/xero/scheme-posting-check')

  const { queueSalesInvoiceForOrder } = await import('@/lib/domain/sales/sales-invoice-queue')
  const { lockSalesOrder } = await import('@/lib/domain/sales/allocation-service')
  const { rebuildOrderInvoice } = await import('@/lib/domain/sales/invoice-rebuild')
  const { postedTaxCodesFromPayload, withStampedGiftCardLines } = await import('@/lib/domain/sales/posted-invoice-tax-codes')

  const { resolvePostedRefundTaxIdentity, buildTaxTypeRateIndex } = await import('@/lib/domain/sales/refund-posted-tax-identity')

  const [, de, no] = shop.made.rates
  await db.taxRate.update({ where: { id: shop.made.rates[0]! }, data: { accountingTaxType: 'OUTPUT2' } })
  await db.taxRate.update({ where: { id: de! }, data: { reportingCategory: 'IOSS', schemePostingTaxType: 'ZERORATEDOUTPUT', accountingTaxType: 'OUTPUT2' } })
  await db.taxRate.update({ where: { id: no! }, data: { reportingCategory: 'VOEC', schemePostingTaxType: 'ZERORATEDOUTPUT', accountingTaxType: 'OUTPUT2' } })
  await db.currency.upsert({ where: { code: 'NOK' }, create: { code: 'NOK', name: 'NOK', symbol: 'NOK' }, update: {} })
  const nok = await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: 'NOK', rate: 13.5, fetchedAt: new Date(), source: 'manual', manualOverride: true } })
  t.after(() => db.fxRate.deleteMany({ where: { id: nok.id } }))
  const updateSetting = await db.setting.findUnique({ where: { key: 'xero_sync_sales_invoice_update' } })
  await db.setting.upsert({ where: { key: 'xero_sync_sales_invoice_update' }, create: { key: 'xero_sync_sales_invoice_update', value: 'submitted' }, update: { value: 'submitted' } })
  const creditSetting = await db.setting.findUnique({ where: { key: 'xero_sync_credit_note' } })
  await db.setting.upsert({ where: { key: 'xero_sync_credit_note' }, create: { key: 'xero_sync_credit_note', value: 'draft' }, update: { value: 'draft' } })
  t.after(async () => {
    const orders = await world.orderIds()
    const refunds = await db.salesOrderRefund.findMany({ where: { orderId: { in: orders } }, select: { id: true } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: refunds.map((r) => r.id) } } })
    await db.accountingEvent.deleteMany({ where: { sourceEntityId: { in: refunds.map((r) => r.id) } } })
    await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: { in: orders } } } })
    await db.salesOrderRefund.deleteMany({ where: { orderId: { in: orders } } })
    await db.wmsOperatorTask.deleteMany({ where: { orderId: { in: orders } } })
    await db.returnCase.deleteMany({ where: { orderId: { in: orders } } })
    if (creditSetting) await db.setting.update({ where: { key: creditSetting.key }, data: { value: creditSetting.value } })
    else await db.setting.deleteMany({ where: { key: 'xero_sync_credit_note' } })
    if (updateSetting) await db.setting.update({ where: { key: updateSetting.key }, data: { value: updateSetting.value } })
    else await db.setting.deleteMany({ where: { key: 'xero_sync_sales_invoice_update' } })
    await world.cleanUp()
  })

  /** `goodsMark`: the Gift card answer of the goods. `posted`: the card is sent by post. */
  type Spec = { country: string; price?: string; ddp?: string[]; patch?: object; deps?: Partial<DepsOptions>; cardsOnly?: boolean; goodsMark?: boolean | null; posted?: boolean; beforeCompletion?: (ids: { goods: string; card: string }) => Promise<unknown> }
  /** A basket of goods and a card, priced, and what starting its checkout answers. */
  async function starting({ country, price = '10.00', ddp = [], patch = {}, deps: over = {}, cardsOnly = false, goodsMark = null, posted = false }: Spec) {
    const goods = await item(price, 1000, { giftCard: goodsMark })
    const card = await item('25.00', posted ? 1000 : 0, { taxCategory: 'ZERO', giftCard: true })
    const address = { country, postcode: '10115', city: 'Town', line1: '1 Test Street' }
    const cart = await basket([...(cardsOnly ? [] : [{ productId: goods.id, quantity: 2 }]), { productId: card.id, quantity: 2 }], { shipTo: address, contact: { name: 'Zebediah Quillfeather', email: world.email(), phone: null }, ...patch })
    const { quote } = await import('@/lib/domain/cart/quote/gather-facts')
    const { cartToQuoteInput } = await import('@/lib/domain/cart/basket/service')
    const now = new Date()
    const using = deps({ overrides: { dutyConfig: dutyConfig(ddp), euFeeConfig: {}, duty: DUTY }, virtual: posted ? [] : [card.id], ...over })
    const priced = await quote(cartToQuoteInput(cart.view, now), using)
    assert.equal(priced.status, 'complete', JSON.stringify(priced))
    const start = () => startCheckout({ cartId: cart.id, owner: cart.owner, expectedTotal: (priced as { amountDue: string }).amountDue, expectedCurrency: 'GBP', deps: using, now })
    return { goods, card, cart, start, started: await start() }
  }
  async function ordered(spec: Spec) {
    const { goods, card, cart, started } = await starting(spec)
    assert.ok(started.ok, JSON.stringify(started))
    const provider = world.provider() as unknown as import('@/lib/domain/cart/providers/payment').PaymentProvider
    const paid = await payCheckout({ checkoutId: started.checkout.id, owner: cart.owner, returnUrl: null, now: new Date(), provider })
    assert.ok(paid.ok && paid.status === 'PAID', JSON.stringify(paid))
    await spec.beforeCompletion?.({ goods: goods.id, card: card.id })
    const completed = await completeCheckout(started.checkout.id, new Date(), { provider })
    assert.ok(completed.ok, JSON.stringify(completed))
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: completed.orderId }, include: { lines: true } })
    const invoice = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: order.id, type: 'SALES_INVOICE' } })
    const lineOf = (productId: string) => order.lines.find((l) => l.productId === productId)!
    return { order, invoice, payload: invoice.payload as unknown as Payload, goods: lineOf(goods.id), card: lineOf(card.id) }
  }
  type Ordered = Awaited<ReturnType<typeof ordered>>

  /** The invoice as Xero confirmed it: a refund then reads its codes from the record. */
  async function post(made: Ordered) {
    const externalId = `inv-${made.order.id}`
    await db.accountingSyncLog.update({ where: { id: made.invoice.id }, data: { status: 'SYNCED', externalTransactionId: externalId, syncedAt: new Date() } })
    await db.salesOrder.update({ where: { id: made.order.id }, data: { accountingInvoiceId: externalId, accountingInvoiceConnector: 'xero' } })
  }

  const share = (line: Ordered['card'], qty: number) => ({
    lineId: line.id, productId: line.productId, description: line.description ?? 'Line', qty,
    totalBase: Number(line.totalBase) * qty / Number(line.qty), totalForeign: Number(line.totalForeign) * qty / Number(line.qty), lineKind: 'sale' as const,
  })
  async function refund(made: Ordered, lines: Parameters<typeof createRefund>[1], what: string, byStaff = false) {
    const before = await db.salesOrderRefund.findMany({ where: { orderId: made.order.id }, select: { id: true } })
    const result = await createRefund(made.order.id, lines, what, undefined, byStaff ? undefined : { internalBypassToken: INTERNAL_ACTION_BYPASS })
    assert.equal(result.success, true, `${what}: ${result.error}`)
    const row = await db.salesOrderRefund.findFirstOrThrow({ where: { orderId: made.order.id, id: { notIn: before.map((r) => r.id) } }, select: { id: true } })
    const note = await db.accountingSyncLog.findFirst({ where: { type: 'CREDIT_NOTE', referenceId: row.id }, select: { payload: true } })
    assert.ok(note, `${what}: a credit note was queued (${result.warning})`)
    return note.payload as unknown as Payload
  }
  /** What the poster asks of a queued credit note, on every route. */
  async function postableNote(payload: Payload) {
    assert.equal(await euCreditNoteSchemePostingRefusal(payload), null)
    assert.deepEqual(await composeFinalBeforePost(null, payload, 'create')({} as never), { ok: true })
  }
  const cardsOf = (payload: Payload) => payload.lines.filter((l) => l.noTaxKind === 'gift-card-no-tax')
  const onNoVat = (payload: Payload, amounts: number[]) => {
    assert.deepEqual(cardsOf(payload).map((l) => [l.quantity * l.unitAmount, l.accountCode, l.taxType, l.taxRateId]), amounts.map((a) => [a, '850', 'NONE', undefined]))
  }

  const business: Partial<Spec> = { patch: { customerType: 'business', vatNumber: 'DE123456789' }, deps: { businessId: { state: 'valid', identifier: { kind: 'vat_number', value: 'DE123456789' } } as BusinessIdFact } }
  const cases: Array<[string, Spec, boolean]> = [
    ['domestic, before the invoice is posted', { country: 'GB' }, false],
    ['domestic', { country: 'GB' }, true],
    ['export', { country: 'US' }, true],
    ['export, before the invoice is posted', { country: 'US' }, false],
    ['EU IOSS', { country: 'DE' }, true],
    ['EU business', { country: 'DE', ...business }, true],
    ['EU business, before the invoice is posted', { country: 'DE', ...business }, false],
    ['VOEC', { country: 'NO' }, true],
    ['EU DDP', { country: 'DE', price: '200.00' }, true],
  ]
  for (const [name, spec, posted] of cases) {
    await t.test(name, async () => {
      const made = await ordered(spec)
      const { order, payload } = made
      // The invoice: the card on No VAT, every amount the order's.
      onNoVat(payload, [50])
      assert.equal(predictedUntaxedTotal(payload as never)!.plus(payload._euVatTreatment ? 0 : order.taxForeign.toString()).toFixed(2), order.totalForeign.toFixed(2))
      const goodsType = payload.lines.find((l) => l.noTaxKind === undefined)!.taxType
      assert.ok(goodsType && goodsType !== 'NONE', 'the goods keep their code')
      // Nothing of the invoice lacks a code, so the poster takes it.
      assert.deepEqual(findSalesDocumentTaxTypeProblems(payload as never), [])
      if (spec.country === 'US') {
        assert.ok(Number(order.shippingForeign) > 0, 'there is shipping to code')
        assert.deepEqual([goodsType, payload.shippingTaxType], ['ZERORATEDOUTPUT', 'ZERORATEDOUTPUT'])
      }
      if (posted) await post(made)

      const cardOnly = await refund(made, [share(made.card, 1)], 'partial refund of the card')
      onNoVat(cardOnly, [25])
      assert.equal(cardOnly.lines.length, 1, 'no VAT line for a card')
      assert.equal(cardOnly.lines[0]!.taxRatePosted, 0)
      if (cardOnly._euVatTreatment) assert.equal(cardOnly._euVatTreatment.schemePostingTaxType, null)
      await postableNote(cardOnly)

      const goodsOnly = await refund(made, [share(made.goods, 1)], 'partial refund of the goods')
      assert.deepEqual(cardsOf(goodsOnly), [])
      await postableNote(goodsOnly)
      assert.equal(goodsOnly.lines.find((l) => l.noTaxKind === undefined)!.taxType, goodsType)

      const rest = await ordered(spec)
      if (posted) await post(rest)
      const shipping = Number(rest.order.shippingBase)
      const whole = await refund(rest, [
        ...rest.order.lines.map((line) => share(line, Number(line.qty))),
        ...(shipping > 0 ? [{ lineId: null, productId: null, description: 'Shipping refund', qty: 0, totalBase: shipping, totalForeign: Number(rest.order.shippingForeign), lineKind: 'shipping' as const }] : []),
      ], 'whole refund')
      onNoVat(whole, [50])
      await postableNote(whole)
      const net = predictedUntaxedTotal(whole as never)!
      assert.equal(net.plus(whole._euVatTreatment ? 0 : rest.order.taxForeign.toString()).toFixed(2), rest.order.totalForeign.toFixed(2), 'the credit note totals the order')
      if (spec.country === 'US') {
        assert.deepEqual(findSalesDocumentTaxTypeProblems(whole as never), [])
        // The goods' line and the shipping's, and no other but the card's.
        assert.deepEqual(whole.lines.filter((l) => l.noTaxKind === undefined).map((l) => l.taxType), ['ZERORATEDOUTPUT', 'ZERORATEDOUTPUT'])
      }
    })
  }

  // Orders of nothing but cards. (The treated scheme documents, whose marker the poster judges, are in cart-order-invoice-treatment.test.ts.)
  for (const [name, spec, posted] of cases) {
    await t.test(`cards only, ${name}`, async () => {
      const make = async () => { const made = await ordered({ ...spec, cardsOnly: true }); if (posted) await post(made); return made }
      const made = await make()
      assert.equal(made.order.lines.length, 1)
      onNoVat(made.payload, [50])
      const check = async (note: Payload, amount: number) => {
        onNoVat(note, [amount])
        assert.equal(note.lines.length, 1)
        assert.deepEqual(findSalesDocumentTaxTypeProblems(note as never), [])
        await postableNote(note)
      }
      await check(await refund(made, [share(made.card, 1)], 'partial refund of the only card'), 25)
      const whole = await make()
      await check(await refund(whole, [share(whole.card, 2)], 'whole refund of the cards'), 50)
      // An amount with no order line, which only a direct call can send: on an order of cards alone it is a card's.
      const amount = await make()
      await check(await refund(amount, [{ lineId: null, productId: null, description: 'Amount refund', qty: 0, totalBase: 10, totalForeign: 10, lineKind: 'sale' as const }], 'unlinked amount refund'), 10)
    })
  }

  await t.test('a part refund with the card of an order with a coupon is recorded: the card on No VAT, at what it was sold for', async (t) => {
    const made = await ordered({ country: 'GB', patch: { codes: ['TEN'] }, deps: { coupons: [couponFact(0, 'percent', '10')] } })
    assert.ok(Number(made.goods.couponDiscountAmount) + Number(made.card.couponDiscountAmount) > 0, 'the coupon took something off')
    assert.equal(Number(made.order.discountAmount), 0, 'it sits on the lines, not on the order')
    assert.deepEqual([made.goods.giftCard, made.card.giftCard], [null, true], 'the stored mark the reports read')
    await post(made)
    await db.user.upsert({ where: { id: STAFF }, create: { id: STAFF, email: `${STAFF}@example.invalid`, name: 'staff', passwordHash: 'x' }, update: {} })
    t.after(() => db.user.deleteMany({ where: { id: STAFF } }))
    const note = await refund(made, [share(made.goods, 1), share(made.card, 1)], 'part refund with the card', true)
    const half = (line: Ordered['card']) => Number(line.totalForeign) / Number(line.qty)
    onNoVat(note, [half(made.card)])
    assert.deepEqual(note.lines.filter((l) => l.noTaxKind === undefined).map((l) => [l.quantity * l.unitAmount, l.taxType]), [[half(made.goods), made.payload.lines.find((l) => l.noTaxKind === undefined)!.taxType]])
    assert.equal(note.lines.length, 2)
    await postableNote(note)
  })

  // Cancel with refund is the webshop's way out of an order (lib/domain/returns/cancel-with-refund.ts): a return case, its refund and the follow-ups of an
  // ordinary refund, on an order whose card carries no VAT by the stamp.
  await t.test('cancel with refund of a webshop order: the card on No VAT, the credit note totals the order', async (t) => {
    const { cancelWithRefund } = await import('@/lib/domain/returns/cancel-with-refund')
    const keys = ['return_cases_enabled', 'xero_round_to_order_total_enabled']
    for (const key of keys) await db.setting.upsert({ where: { key }, create: { key, value: 'true' }, update: { value: 'true' } })
    t.after(() => db.setting.deleteMany({ where: { key: { in: keys } } }))
    const { markCaseRefundPaid } = await import('@/lib/domain/returns/case-refund-payment')
    // A case refund in money waits to be paid, and its credit note is queued when somebody records the payment.
    const paidNote = async (caseId: string, refundId: string) => {
      const result = await markCaseRefundPaid({ caseId, refundId, day: new Date().toISOString().slice(0, 10), reference: 'BANK-1', actorId: null })
      assert.equal(result.warning, undefined)
      return (await db.accountingSyncLog.findFirstOrThrow({ where: { type: 'CREDIT_NOTE', referenceId: refundId } })).payload as unknown as Payload
    }
    const specs: Array<[string, Spec, boolean]> = [
      ['domestic', { country: 'GB' }, true],
      ['domestic, before the invoice is posted', { country: 'GB' }, false],
      ['EU IOSS', { country: 'DE' }, true],
      ['EU IOSS, before the invoice is posted', { country: 'DE' }, false],
      ['export', { country: 'US' }, true],
    ]
    for (const [name, spec, posted] of specs) {
      await t.test(name, async () => {
        const made = await ordered(spec)
        if (posted) await post(made)
        const total = Number(made.order.totalForeign)
        const shipping = Number(made.order.shippingForeign)
        const asked: string[] = []
        const done = await cancelWithRefund({
          orderId: made.order.id, lines: 'all', source: 'SHOP_CANCEL', key: `cwr-${made.order.id}`, actorId: null,
          amounts: shipping > 0 ? [{ kind: 'SHIPPING', agreedNet: made.order.shippingForeign }] : [],
          beforeRefund: async (_tx, refundAsked) => { asked.push(refundAsked.grossForeign) },
        })
        assert.deepEqual([done.next, done.refundIds.length, done.notCovered], ['none', 1, undefined], JSON.stringify(done))
        assert.deepEqual(asked, [total.toFixed(2)], 'the shop is told what was paid: no VAT on the card')
        const refunded = await db.salesOrder.findUniqueOrThrow({ where: { id: made.order.id }, select: { refundStatus: true } })
        assert.equal(refunded.refundStatus, 'FULL')
        const note = await paidNote(done.caseId, done.refundIds[0]!)
        onNoVat(note, [50])
        await postableNote(note)
        assert.equal(predictedUntaxedTotal(note as never)!.plus(note._euVatTreatment ? 0 : made.order.taxForeign.toString()).toFixed(2), total.toFixed(2))
        // An invoice posted to be rounded to the order total is cleared by a note rounded to the same figure.
        assert.equal(note.orderTotal, posted ? total : undefined)
      })
    }

    await t.test('partly as store credit: both halves come to what was paid', async () => {
      const made = await ordered({ country: 'DE' })
      await post(made)
      assert.equal(made.order.totalForeign.toFixed(2), '83.86')
      const issued: string[] = []
      const done = await cancelWithRefund({
        orderId: made.order.id, lines: 'all', source: 'SHOP_CANCEL', key: `cwr-${made.order.id}`, actorId: null,
        amounts: [{ kind: 'SHIPPING', agreedNet: made.order.shippingForeign }],
        beforeRefund: async () => ({ storeCreditGrossForeign: '10.00' }),
        issueStoreCredit: async (_tx, credit) => { issued.push(credit.grossForeign) },
      })
      assert.deepEqual(issued, ['10.00'])
      assert.deepEqual([done.next, done.refundIds.length, done.notCovered], ['none', 2, undefined], JSON.stringify(done))
      const rows = await db.salesOrderRefund.findMany({ where: { orderId: made.order.id }, orderBy: { storeCreditRefund: 'desc' } })
      assert.deepEqual(
        rows.map((r) => [r.storeCreditRefund, r.paymentState, r.statedGrossForeign?.toFixed(2), r.totalForeign.toString()]),
        [[true, 'SETTLED', '10.00', '9.3275'], [false, 'WAITING', '73.86', '68.8925']],
      )
      const refunded = await db.salesOrder.findUniqueOrThrow({ where: { id: made.order.id }, select: { refundStatus: true } })
      assert.equal(refunded.refundStatus, 'FULL')
      const { readOwedCaseRests } = await import('@/lib/domain/returns/case-shop-payment-rest')
      assert.deepEqual(await readOwedCaseRests(db, done.caseId), [])
      // Store credit is paid with the refund, so its credit note is queued at once; the money half's when its payment is recorded.
      const credit = (await db.accountingSyncLog.findFirstOrThrow({ where: { type: 'CREDIT_NOTE', referenceId: rows[0]!.id } })).payload as unknown as Payload
      const money = await paidNote(done.caseId, rows[1]!.id)
      // The card's 50.00, on No VAT, shared between the two notes.
      onNoVat(credit, [5.9624])
      onNoVat(money, [44.0376])
      for (const note of [credit, money]) {
        await postableNote(note)
        // A part is never rounded to the invoice's total.
        assert.equal(note.orderTotal, undefined)
      }
      assert.deepEqual([credit, money].map((note) => predictedUntaxedTotal(note as never)!.toFixed(2)), ['10.00', '73.86'])
    })
  })

  await t.test('a clone of a webshop order carries the mark and the stamp of its card together', async (t) => {
    const { cloneSalesOrder } = await import('@/app/actions/sales')
    const { isStampedGiftCardLine } = await import('@/lib/domain/accounting/gift-card-lines')
    await db.user.upsert({ where: { id: STAFF }, create: { id: STAFF, email: `${STAFF}@example.invalid`, name: 'staff', passwordHash: 'x' }, update: {} })
    t.after(() => db.user.deleteMany({ where: { id: STAFF } }))
    const made = await ordered({ country: 'GB' })
    const cloned = await cloneSalesOrder(made.order.id)
    assert.ok(cloned.success, cloned.error)
    try {
      const clone = await db.salesOrder.findUniqueOrThrow({ where: { id: cloned.newId! }, include: { lines: true } })
      const marks = clone.lines.map((l) => [l.productId, l.giftCard === true, isStampedGiftCardLine(clone.euVatRegimeBasis, l)])
      assert.deepEqual(marks.sort(), [[made.card.productId, true, true], [made.goods.productId, false, false]].sort())
      assert.deepEqual([clone.euVatRegime, clone.euVatRegimeStampedAt], [null, null], 'nothing of the VAT scheme is copied')
    } finally {
      await db.activityLog.deleteMany({ where: { entityId: cloned.newId! } })
      await db.salesOrderLine.deleteMany({ where: { orderId: cloned.newId! } })
      await db.salesOrder.delete({ where: { id: cloned.newId! } })
    }
  })

  // The mark has three values: a webshop order says yes of its card and nothing of goods nobody has marked, and the card is credited where its recorded invoice line was booked.
  await t.test('a refunded card goes back to the account of its invoice line whatever the setting says now, and nothing is said of goods', async () => {
    const { isStampedGiftCardLine } = await import('@/lib/domain/accounting/gift-card-lines')
    const key = 'xero_store_credit_sold_account'
    for (const [country, posted] of [['GB', true], ['US', false]] as const) {
      const made = await ordered({ country })
      if (posted) await post(made)
      const stored = made.order.lines.filter((l) => l.productId !== null)
      assert.deepEqual(stored.map((l) => [l.productId === made.card.productId, l.giftCard, isStampedGiftCardLine(made.order.euVatRegimeBasis, l)]).sort(), [[false, null, false], [true, true, true]], country)
      const before = (await db.setting.findUniqueOrThrow({ where: { key } })).value
      await db.setting.update({ where: { key }, data: { value: '855' } })
      try {
        onNoVat(await refund(made, [share(made.card, 1)], `${country}: card after the account moved`), [25])
        const goods = await refund(made, [share(made.goods, 1)], `${country}: goods after the account moved`)
        assert.deepEqual([cardsOf(goods), goods.lines.map((l) => l.accountCode).filter((code) => code === '850' || code === '855')], [[], []])
      } finally {
        await db.setting.update({ where: { key }, data: { value: before } })
      }
    }
  })

  await t.test('the revenue deferral leaves the card of a webshop order out: it was never in Sales', async () => {
    const { computeDailyBatchA1A2Preview } = await import('@/lib/domain/accounting/daily-batch-preview')
    const before = (await computeDailyBatchA1A2Preview()).groupA1.totalRevenue
    const made = await ordered({ country: 'GB' })
    await post(made)
    await db.salesOrder.update({ where: { id: made.order.id }, data: { paidAt: made.order.paidAt ?? new Date() } })
    const after = (await computeDailyBatchA1A2Preview()).groupA1.totalRevenue
    const expected = Number(made.order.totalBase) - Number(made.order.taxBase) - Number(made.card.totalBase)
    assert.equal((after - before).toFixed(2), expected.toFixed(2))
  })

  await t.test('the amount the batch defers for a webshop order with a coupon is its goods after the coupon, and its shipping', async () => {
    const { revenueDeferralGrossAmount } = await import('@/lib/domain/accounting/daily-batch-discount-fence')
    const made = await ordered({ country: 'GB', patch: { codes: ['TEN'] }, deps: { coupons: [couponFact(0, 'percent', '10')] } })
    assert.ok(Number(made.card.couponDiscountAmount) > 0 && Number(made.goods.couponDiscountAmount) > 0, 'PRECONDITION: the coupon took something off both')
    const stored = await db.salesOrder.findUniqueOrThrow({ where: { id: made.order.id }, include: { lines: true } })
    const expected = Number(made.goods.totalBase) + Number(made.order.shippingBase)
    assert.equal(revenueDeferralGrossAmount({ ...stored, refunds: [] } as never).toFixed(2), expected.toFixed(2))
  })

  await t.test('on a coupon-shaped invoice and its credit note the card stays at its price on its liability account, the coupon on the discount account', async (t) => {
    const keys = ['xero_coupon_discount_account_enabled', 'xero_coupon_discount_account_enabled_at']
    const before = await db.setting.findMany({ where: { key: { in: keys } } })
    await db.setting.deleteMany({ where: { key: { in: keys } } })
    await db.setting.createMany({ data: [{ key: keys[0]!, value: 'true' }, { key: keys[1]!, value: '2026-01-01T00:00:00Z' }] })
    await db.user.upsert({ where: { id: STAFF }, create: { id: STAFF, email: `${STAFF}@example.invalid`, name: 'staff', passwordHash: 'x' }, update: {} })
    t.after(async () => {
      await db.setting.deleteMany({ where: { key: { in: keys } } })
      if (before.length > 0) await db.setting.createMany({ data: before.map(({ key, value }) => ({ key, value })) })
      await db.user.deleteMany({ where: { id: STAFF } })
    })
    const { buildSalesInvoicePayload } = await import('@/lib/connectors/xero/invoices')
    const { planCreditNoteCouponLines } = await import('@/lib/connectors/xero/coupon-discount-lines')
    const rateOf = () => 20
    type Sent = { AccountCode: string; TaxType: string; Quantity: number; UnitAmount: number; DiscountAmount?: number; TaxAmount?: number; Description: string }

    const made = await ordered({ country: 'GB', patch: { codes: ['TEN'] }, deps: { coupons: [couponFact(0, 'percent', '10')] } })
    const payload = made.payload as Payload & { _couponDiscountToAccount?: boolean; discountAccountCode?: string }
    assert.deepEqual([payload._couponDiscountToAccount, payload.discountAccountCode], [true, '210'])
    const sent = buildSalesInvoicePayload({ ...payload, couponDiscountToAccount: true } as never, 'AUTHORISED', 'contact', new Set(), 'GBP', '860', rateOf) as { LineItems: Sent[] }
    const cardName = `${made.card.description}`
    const ofCard = sent.LineItems.filter((l) => l.Description === cardName || l.Description === `Coupon discount: ${cardName}`)
    assert.deepEqual(ofCard.map((l) => [l.AccountCode, l.TaxType, l.Quantity * l.UnitAmount, l.DiscountAmount, l.TaxAmount]), [['850', 'NONE', 50, undefined, undefined], ['210', 'NONE', -5, undefined, 0]])

    await post(made)
    const note = await refund(made, [share(made.goods, 1), share(made.card, 1)], 'part refund of a coupon-shaped order', true) as Payload & { _couponDiscountToAccount?: boolean; discountAccountCode?: string; lineAmountsIncludeTax?: boolean }
    assert.deepEqual([note._couponDiscountToAccount, note.discountAccountCode], [true, '210'])
    onNoVat(note, [22.5])
    const cardAt = note.lines.findIndex((l) => l.noTaxKind === 'gift-card-no-tax')
    const split = planCreditNoteCouponLines({ lines: note.lines as never, inclusive: Boolean(note.lineAmountsIncludeTax), discountAccountCode: '210', rateOf, what: 'Credit note' }).find((s) => s.lineIndex === cardAt)
    assert.ok(split, 'the card hands its share of the coupon back')
    assert.deepEqual([split.goods.Quantity * split.goods.UnitAmount, split.discountLine.AccountCode, split.discountLine.TaxType, split.discountLine.UnitAmount, split.discountLine.TaxAmount], [25, '210', 'NONE', -2.5, 0])
    await postableNote(note)
  })

  await t.test('a card is not sold while its account cannot be used: the start refuses before anything is paid, and staff are told once', async () => {
    const key = 'xero_store_credit_sold_account'
    const sales = (await db.setting.findUniqueOrThrow({ where: { key: 'xero_sales_account' } })).value
    const told = () => db.activityLog.findMany({ where: { action: 'cart_checkout_not_started_vat', entityId: { contains: 'gift_card' } } })
    // Only what this test writes is taken away again: another file's entries are not its own to delete.
    const before = (await db.activityLog.findMany({ where: { action: 'cart_checkout_not_started_vat' }, select: { id: true } })).map((row) => row.id)
    try {
      for (const value of [null, sales]) {
        await db.setting.deleteMany({ where: { key } })
        if (value !== null) await db.setting.create({ data: { key, value } })
        for (const country of ['GB', 'US', 'DE']) {
          const tried = await starting({ country })
          for (const answer of [tried.started, await tried.start()]) {
            assert.equal(answer.ok, false, `${country}: ${JSON.stringify(answer)}`)
            assert.ok(!answer.ok && answer.code === 'gift_card_unavailable', JSON.stringify(answer))
            assert.equal(!answer.ok && 'message' in answer && answer.message, 'Gift cards cannot be bought at the moment. Take the gift card out of the basket to buy the rest.')
          }
          assert.equal(await db.cartCheckout.count({ where: { cartId: tried.cart.id } }), 0, 'nothing is written to pay for')
        }
      }
      const entries = await told()
      assert.equal(entries.length, 1, 'one entry, however many baskets, countries and attempts')
      assert.match(entries[0]!.description, /Gift Card Sales \(gift cards sold\)/)
      // A basket with no card is not held up.
      await db.setting.deleteMany({ where: { key } })
      const goods = await item('10.00', 1000)
      const cart = await basket([{ productId: goods.id, quantity: 1 }], { shipTo: { country: 'GB', postcode: '10115', city: 'Town', line1: '1 Test Street' }, contact: { name: 'Zebediah Quillfeather', email: world.email(), phone: null } })
      const { quote } = await import('@/lib/domain/cart/quote/gather-facts')
      const { cartToQuoteInput } = await import('@/lib/domain/cart/basket/service')
      const now = new Date()
      const using = deps({ overrides: { dutyConfig: dutyConfig([]), euFeeConfig: {}, duty: DUTY } })
      const priced = await quote(cartToQuoteInput(cart.view, now), using)
      const started = await startCheckout({ cartId: cart.id, owner: cart.owner, expectedTotal: (priced as { amountDue: string }).amountDue, expectedCurrency: 'GBP', deps: using, now })
      assert.ok(started.ok, JSON.stringify(started))
    } finally {
      await db.setting.upsert({ where: { key }, create: { key, value: '850' }, update: { value: '850' } })
      // The entry names no run: left here, it would be read by the next file on the same database.
      await db.activityLog.deleteMany({ where: { action: 'cart_checkout_not_started_vat', id: { notIn: before } } })
    }
  })

  // The quote never taxes a card, so a taxed one is made at the database: the order's card line is written with a trace of VAT.
  await t.test('a card line with VAT is flagged at once under a code of its own, and is not offered another try', async () => {
    const { staffSentence } = await import('@/lib/domain/cart/checkout/staff-sentences')
    const drop = async () => {
      await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_taxed_gift_card ON sales_order_lines')
      await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS test_taxed_gift_card()')
    }
    await db.$executeRawUnsafe('CREATE FUNCTION test_taxed_gift_card() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW."taxForeign" := 0.0001; RETURN NEW; END $$')
    try {
      await db.$executeRawUnsafe('CREATE TRIGGER test_taxed_gift_card BEFORE INSERT ON sales_order_lines FOR EACH ROW WHEN (NEW.gift_card) EXECUTE FUNCTION test_taxed_gift_card()')
      let id = ''
      await assert.rejects(ordered({ country: 'GB', beforeCompletion: async () => { id = (await db.cartCheckout.findFirstOrThrow({ where: { status: 'PAID' }, orderBy: { createdAt: 'desc' } })).id } }))
      const waiting = await db.cartCheckout.findUniqueOrThrow({ where: { id } })
      assert.deepEqual([waiting.status, waiting.salesOrderId, waiting.lastErrorCode, waiting.needsAttentionAt !== null, waiting.completeAttempts], ['PAID', null, 'invoice_gift_card_taxed', true, 1])
      const sentence = staffSentence({ ...waiting, needsAttentionAt: waiting.needsAttentionAt } as never)
      assert.match(sentence, /gift card line carries VAT/)
    } finally {
      await drop()
    }
  })

  await t.test('with no gift card account, the paid checkout waits for staff under a code that names it, and the next try makes the order', async () => {
    const key = 'xero_store_credit_sold_account'
    try {
      await assert.rejects(ordered({ country: 'GB', beforeCompletion: async () => { await db.setting.deleteMany({ where: { key } }) } }))
    } finally {
      await db.setting.upsert({ where: { key }, create: { key, value: '850' }, update: { value: '850' } })
    }
    const waiting = await db.cartCheckout.findFirstOrThrow({ where: { lastErrorCode: { startsWith: 'invoice_' } }, orderBy: { createdAt: 'desc' } })
    assert.deepEqual([waiting.status, waiting.salesOrderId, waiting.lastErrorCode, waiting.needsAttentionAt !== null], ['PAID', null, 'invoice_gift_card_account_missing', true])
    const again = await completeCheckout(waiting.id, new Date(Date.now() + 100 * 3_600_000))
    assert.ok(again.ok, JSON.stringify(again))
    const invoice = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: again.orderId, type: 'SALES_INVOICE' } })
    onNoVat(invoice.payload as unknown as Payload, [50])
  })

  await t.test('the regimes of the VOEC and DDP cases are the ones named', async () => {
    for (const [regime, spec] of [['VOEC', { country: 'NO' }], ['DDP', { country: 'DE', price: '200.00' }]] as const) {
      const { payload } = await ordered(spec)
      assert.equal((payload._euVatTreatment as { regime?: string } | undefined)?.regime, regime)
    }
  })

  await t.test('an update of the invoice keeps the card on No VAT', async () => {
    for (const spec of [{ country: 'GB' }, { country: 'DE' }]) {
      const made = await ordered(spec)
      await post(made)
      await db.$transaction(async (tx) => {
        await lockSalesOrder(tx, made.order.id)
        await queueSalesInvoiceForOrder(made.order.id, { client: tx as unknown as typeof db, updateInTx: true })
      })
      const update = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: made.order.id, type: 'SALES_INVOICE_UPDATE' } })
      const payload = update.payload as unknown as Payload
      onNoVat(payload, [50])
      assert.deepEqual(findSalesDocumentTaxTypeProblems(payload as never), [], spec.country)
    }
  })

  await t.test('an edit saved through the order form keeps the card on No VAT on the order\'s invoice update', async (t) => {
    const { updateSalesOrder } = await import('@/app/actions/sales')
    await db.user.upsert({ where: { id: STAFF }, create: { id: STAFF, email: `${STAFF}@example.invalid`, name: 'staff', passwordHash: 'x' }, update: {} })
    t.after(() => db.user.deleteMany({ where: { id: STAFF } }))
    // The two routes without a fee line: an EU scheme order carries fee lines, which the order form refuses to edit. A domestic card names a zero rate, an export card none.
    for (const spec of [{ country: 'GB' }, { country: 'US' }]) {
      const made = await ordered(spec)
      await post(made)
      assert.equal(made.card.taxRateId === null, spec.country === 'US', `${spec.country}: PRECONDITION: the card's stored rate`)
      const goodsCode = made.payload.lines.find((l) => l.noTaxKind === undefined)!.taxType
      // Twice, the second with a name the invoice carries, so that it queues an update of its own.
      for (const customerName of [made.order.customerName!, 'Zebediah Second']) {
        const stored = await db.salesOrder.findUniqueOrThrow({ where: { id: made.order.id }, include: { lines: { orderBy: { id: 'asc' } } } })
        const address = { ...(stored.shippingAddress as Record<string, string>), line1: `${customerName} Street` }
        const saved = await updateSalesOrder(stored.id, {
          customerName, customerEmail: stored.customerEmail ?? undefined, currency: stored.currency, shipFromWarehouseId: stored.shipFromWarehouseId ?? undefined,
          billingAddress: address, shippingAddress: address, pricesIncludeVat: stored.pricesIncludeVat, isDraft: false, shippingForeign: Number(stored.shippingForeign),
          ...(stored.taxRateName ? { taxRateName: stored.taxRateName, taxRateValue: Number(stored.taxRatePercent) } : {}),
          lines: stored.lines.map((l) => ({ orderLineId: l.id, productId: l.productId!, sku: l.sku!, description: l.description, qty: Number(l.qty), unitPriceForeign: Number(l.unitPriceForeign), discountAmount: Number(l.discountAmount ?? 0), taxRateId: l.taxRateId })),
        } as never, stored.updatedAt.toISOString(), { acknowledgeShopDesync: true })
        const what = `${spec.country}, saved as ${customerName}`
        assert.equal(saved.success, true, `${what}: ${saved.error}`)
        const update = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: made.order.id, type: 'SALES_INVOICE_UPDATE', status: 'PENDING' } })
        const payload = update.payload as unknown as Payload
        assert.equal(payload.contactName, customerName, what)
        onNoVat(payload, [50])
        assert.deepEqual(findSalesDocumentTaxTypeProblems(payload as never), [], what)
        assert.deepEqual(payload.lines.filter((l) => l.noTaxKind === undefined).map((l) => l.taxType), [goodsCode], what)
        assert.equal(payload.shippingTaxType, made.payload.shippingTaxType, what)
        const after = await db.salesOrder.findUniqueOrThrow({ where: { id: made.order.id }, include: { lines: true } })
        assert.deepEqual([after.totalForeign.toFixed(2), after.taxForeign.toFixed(2)], [made.order.totalForeign.toFixed(2), made.order.taxForeign.toFixed(2)], what)
        assert.equal(after.lines.find((l) => l.productId === made.card.productId)!.taxRateId, made.card.taxRateId, `${what}: the card line's stored rate`)
        assert.equal(after.lines.find((l) => l.productId === made.goods.productId)!.giftCard, null, `${what}: nothing is made up for the goods`)
        // As the sync would confirm it.
        await db.accountingSyncLog.update({ where: { id: update.id }, data: { status: 'SYNCED', externalTransactionId: `inv-${made.order.id}`, syncedAt: new Date() } })
      }
      const card = await db.salesOrderLine.findFirstOrThrow({ where: { orderId: made.order.id, productId: made.card.productId } })
      const note = await refund(made, [share(card, 1)], `${spec.country}: refund of the card after the edits`)
      onNoVat(note, [25])
      await postableNote(note)
    }
  })

  await t.test('a second line of a card added in the order form is a card line too', async () => {
    const { updateSalesOrder } = await import('@/app/actions/sales')
    await db.user.upsert({ where: { id: STAFF }, create: { id: STAFF, email: `${STAFF}@example.invalid`, name: 'staff', passwordHash: 'x' }, update: {} })
    try {
      for (const spec of [{ country: 'GB' }, { country: 'US' }]) {
        const made = await ordered(spec)
        await post(made)
        const stored = await db.salesOrder.findUniqueOrThrow({ where: { id: made.order.id }, include: { lines: { orderBy: { id: 'asc' } } } })
        const address = stored.shippingAddress as Record<string, string>
        const asLine = (l: typeof stored.lines[number]) => ({ productId: l.productId!, sku: l.sku!, description: l.description, qty: Number(l.qty), unitPriceForeign: Number(l.unitPriceForeign), discountAmount: Number(l.discountAmount ?? 0), taxRateId: l.taxRateId })
        const cardLine = stored.lines.find((l) => l.productId === made.card.productId)!
        const goodsLine = stored.lines.find((l) => l.productId === made.goods.productId)!
        const saved = await updateSalesOrder(stored.id, {
          customerName: stored.customerName!, customerEmail: stored.customerEmail ?? undefined, currency: stored.currency, shipFromWarehouseId: stored.shipFromWarehouseId ?? undefined,
          billingAddress: address, shippingAddress: address, pricesIncludeVat: stored.pricesIncludeVat, isDraft: false, shippingForeign: Number(stored.shippingForeign),
          ...(stored.taxRateName ? { taxRateName: stored.taxRateName, taxRateValue: Number(stored.taxRatePercent) } : {}),
          // A paid order keeps its total, so each two-unit line becomes a line of one unit and a second, new line of one.
          lines: [...stored.lines.map((l) => ({ orderLineId: l.id, ...asLine(l), qty: 1 })), { ...asLine(cardLine), qty: 1 }, { ...asLine(goodsLine), qty: 1 }],
        } as never, stored.updatedAt.toISOString(), { acknowledgeShopDesync: true })
        assert.equal(saved.success, true, `${spec.country}: ${saved.error}`)
        const after = await db.salesOrder.findUniqueOrThrow({ where: { id: made.order.id }, include: { lines: { orderBy: { id: 'asc' } } } })
        assert.deepEqual(after.lines.filter((l) => l.productId === made.card.productId).map((l) => [l.giftCard, Number(l.taxForeign)]), [[true, 0], [true, 0]], spec.country)
        // A line of goods added beside a line of goods is what it was: no mark is made up for it.
        assert.deepEqual(after.lines.filter((l) => l.productId === made.goods.productId).map((l) => l.giftCard), [null, null], spec.country)
        const update = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: made.order.id, type: 'SALES_INVOICE_UPDATE', status: 'PENDING' } })
        const payload = update.payload as unknown as Payload
        onNoVat(payload, [25, 25])
        assert.deepEqual(findSalesDocumentTaxTypeProblems(payload as never), [], spec.country)
      }
    } finally {
      await db.user.deleteMany({ where: { id: STAFF } })
    }
  })

  await t.test('an edit of a webshop order with no invoice yet keeps its card line without a rate', async () => {
    const { updateSalesOrder } = await import('@/app/actions/sales')
    await db.user.upsert({ where: { id: STAFF }, create: { id: STAFF, email: `${STAFF}@example.invalid`, name: 'staff', passwordHash: 'x' }, update: {} })
    try {
      const made = await ordered({ country: 'US' })
      // As with invoice posting off: no invoice, and none waiting (a queued one refuses every edit).
      await db.accountingSyncLog.deleteMany({ where: { referenceId: made.order.id } })
      const stored = await db.salesOrder.findUniqueOrThrow({ where: { id: made.order.id }, include: { lines: { orderBy: { id: 'asc' } } } })
      assert.deepEqual([stored.accountingInvoiceId, made.card.taxRateId], [null, null], 'PRECONDITION: no invoice, and a card stored without a rate')
      const address = stored.shippingAddress as Record<string, string>
      const saved = await updateSalesOrder(stored.id, {
        customerName: stored.customerName!, customerEmail: stored.customerEmail ?? undefined, currency: stored.currency, shipFromWarehouseId: stored.shipFromWarehouseId ?? undefined,
        billingAddress: address, shippingAddress: address, pricesIncludeVat: stored.pricesIncludeVat, isDraft: false, shippingForeign: Number(stored.shippingForeign), notes: 'checked',
        ...(stored.taxRateName ? { taxRateName: stored.taxRateName, taxRateValue: Number(stored.taxRatePercent) } : {}),
        lines: stored.lines.map((l) => ({ orderLineId: l.id, productId: l.productId!, sku: l.sku!, description: l.description, qty: Number(l.qty), unitPriceForeign: Number(l.unitPriceForeign), discountAmount: Number(l.discountAmount ?? 0), taxRateId: l.taxRateId })),
      } as never, stored.updatedAt.toISOString(), { acknowledgeShopDesync: true })
      assert.equal(saved.success, true, saved.error)
      const after = await db.salesOrder.findUniqueOrThrow({ where: { id: made.order.id }, include: { lines: true } })
      const card = after.lines.find((l) => l.productId === made.card.productId)!
      assert.deepEqual([card.taxRateId, Number(card.taxForeign)], [null, 0])
      assert.deepEqual([after.totalForeign.toFixed(2), after.taxForeign.toFixed(2)], [made.order.totalForeign.toFixed(2), made.order.taxForeign.toFixed(2)])
    } finally {
      await db.user.deleteMany({ where: { id: STAFF } })
    }
  })

  await t.test('a line added beside one that was never recorded stays not recorded', async () => {
    const { updateSalesOrder } = await import('@/app/actions/sales')
    await db.user.upsert({ where: { id: STAFF }, create: { id: STAFF, email: `${STAFF}@example.invalid`, name: 'staff', passwordHash: 'x' }, update: {} })
    try {
      const made = await ordered({ country: 'GB' })
      await post(made)
      await db.salesOrderLine.updateMany({ where: { orderId: made.order.id, productId: made.goods.productId }, data: { giftCard: null } })
      const stored = await db.salesOrder.findUniqueOrThrow({ where: { id: made.order.id }, include: { lines: { orderBy: { id: 'asc' } } } })
      const address = stored.shippingAddress as Record<string, string>
      const asLine = (l: typeof stored.lines[number]) => ({ productId: l.productId!, sku: l.sku!, description: l.description, qty: Number(l.qty), unitPriceForeign: Number(l.unitPriceForeign), discountAmount: Number(l.discountAmount ?? 0), taxRateId: l.taxRateId })
      const goodsLine = stored.lines.find((l) => l.productId === made.goods.productId)!
      const saved = await updateSalesOrder(stored.id, {
        customerName: stored.customerName!, customerEmail: stored.customerEmail ?? undefined, currency: stored.currency, shipFromWarehouseId: stored.shipFromWarehouseId ?? undefined,
        billingAddress: address, shippingAddress: address, pricesIncludeVat: stored.pricesIncludeVat, isDraft: false, shippingForeign: Number(stored.shippingForeign),
        ...(stored.taxRateName ? { taxRateName: stored.taxRateName, taxRateValue: Number(stored.taxRatePercent) } : {}),
        lines: [...stored.lines.map((l) => ({ orderLineId: l.id, ...asLine(l), ...(l.id === goodsLine.id ? { qty: 1 } : {}) })), { ...asLine(goodsLine), qty: 1 }],
      } as never, stored.updatedAt.toISOString(), { acknowledgeShopDesync: true })
      assert.equal(saved.success, true, saved.error)
      const after = await db.salesOrderLine.findMany({ where: { orderId: made.order.id, productId: made.goods.productId }, orderBy: { id: 'asc' } })
      assert.deepEqual(after.map((l) => l.giftCard), [null, null])
    } finally {
      await db.user.deleteMany({ where: { id: STAFF } })
    }
  })

  // Whether a line is a gift card is decided when the checkout starts. What the product says by the time the order is written never overrules it.
  const answer = (which: 'goods' | 'card', giftCard: boolean | null) => (ids: { goods: string; card: string }) => db.product.update({ where: { id: ids[which] }, data: { giftCard } })
  const shopImportTicks = async (ids: { goods: string }) => rememberGiftCardProducts(db, [ids.goods])
  const told = (orderId: string) => db.activityLog.findMany({ where: { entityId: orderId, action: 'cart_order_gift_card_changed' }, select: { level: true, description: true } })

  /** The order, its lines, the stamp and the queued invoice say the same of both lines, and staff were told where a product's answer no longer does. */
  async function agree(made: Ordered, goodsLine: boolean | null, vatOnGoods: number, entry: 'ticked' | 'unticked' | null, which: string) {
    assert.deepEqual([made.goods.giftCard, Number(made.goods.taxForeign)], [goodsLine, vatOnGoods], `${which}: the goods line`)
    assert.deepEqual([made.card.giftCard, Number(made.card.taxForeign)], [true, 0], `${which}: the card line`)
    const basis = made.order.euVatRegimeBasis as { giftCardProductIds?: string[] }
    assert.deepEqual(basis.giftCardProductIds, [made.card.productId], `${which}: the stamp names the card and no other line`)
    onNoVat(made.payload, [50])
    assert.equal(made.payload.lines.filter((l) => l.noTaxKind === 'gift-card-no-tax').length, 1, `${which}: one line of the invoice is the card's`)
    assert.deepEqual(findSalesDocumentTaxTypeProblems(made.payload as never), [], which)
    const entries = await told(made.order.id)
    assert.deepEqual(entries.map((e) => e.level), entry ? ['WARNING'] : [], which)
    if (entry) {
      const line = entry === 'ticked' ? made.goods : made.card
      const { sku } = await db.product.findUniqueOrThrow({ where: { id: line.productId! }, select: { sku: true } })
      assert.match(entries[0]!.description!, entry === 'ticked' ? /was ticked as a gift card/ : /was answered as no gift card/, which)
      assert.ok(entries[0]!.description!.includes(sku), `${which}: the entry names the product`)
    }
  }

  // GB charges VAT on the goods (4.00 on two at 10.00), an export to the US charges none.
  const decided: [string, Partial<Spec>, boolean | null, 'ticked' | 'unticked' | null][] = [
    ['not marked, ticked since', { goodsMark: null, beforeCompletion: answer('goods', true) }, false, 'ticked'],
    ['not marked, ticked by a shop import since', { goodsMark: null, beforeCompletion: shopImportTicks }, false, 'ticked'],
    ['answered no, ticked since', { goodsMark: false, beforeCompletion: answer('goods', true) }, false, 'ticked'],
    ['a card, answered no since', { beforeCompletion: answer('card', false) }, null, 'unticked'],
    ['not marked and unchanged', { goodsMark: null }, null, null],
    ['answered no and unchanged', { goodsMark: false }, null, null],
    ['not marked, answered no since', { goodsMark: null, beforeCompletion: answer('goods', false) }, null, null],
    // As a checkout priced before this rule: its quote says card, and nobody has answered for the product.
    ['a card whose product is not answered', { beforeCompletion: answer('card', null) }, null, null],
  ]
  for (const [name, spec, goodsLine, entry] of decided) {
    for (const [country, vatOnGoods] of [['GB', 4], ['US', 0]] as const) {
      await t.test(`${name} (${country}): the order is made as it was priced`, async () => {
        await agree(await ordered({ country, ...spec }), goodsLine, vatOnGoods, entry, `${name} ${country}`)
      })
    }
  }

  await t.test('a goods line ticked since stays goods when its order is cloned and the draft is edited', async () => {
    const { cloneSalesOrder, updateSalesOrder } = await import('@/app/actions/sales')
    await db.user.upsert({ where: { id: STAFF }, create: { id: STAFF, email: `${STAFF}@example.invalid`, name: 'staff', passwordHash: 'x' }, update: {} })
    let cloneId = ''
    try {
      const made = await ordered({ country: 'GB', beforeCompletion: answer('goods', true) })
      const goodsOf = async (orderId: string) => (await db.salesOrderLine.findMany({ where: { orderId, productId: made.goods.productId } })).map((l) => [l.giftCard, Number(l.taxForeign)])
      assert.deepEqual(await goodsOf(made.order.id), [[false, 4]], 'PRECONDITION')
      const cloned = await cloneSalesOrder(made.order.id)
      assert.ok(cloned.success, cloned.error)
      cloneId = cloned.newId!
      assert.deepEqual(await goodsOf(cloneId), [[false, 4]], 'the clone')
      const stored = await db.salesOrder.findUniqueOrThrow({ where: { id: cloneId }, include: { lines: { orderBy: { id: 'asc' } } } })
      const address = stored.shippingAddress as Record<string, string>
      const saved = await updateSalesOrder(stored.id, {
        customerName: stored.customerName!, customerEmail: stored.customerEmail ?? undefined, currency: stored.currency, shipFromWarehouseId: stored.shipFromWarehouseId ?? undefined,
        billingAddress: address, shippingAddress: address, pricesIncludeVat: stored.pricesIncludeVat, isDraft: true, shippingForeign: Number(stored.shippingForeign),
        ...(stored.taxRateName ? { taxRateName: stored.taxRateName, taxRateValue: Number(stored.taxRatePercent) } : {}),
        lines: stored.lines.map((l) => ({ orderLineId: l.id, productId: l.productId!, sku: l.sku!, description: l.description, qty: Number(l.qty), unitPriceForeign: Number(l.unitPriceForeign), discountAmount: Number(l.discountAmount ?? 0), taxRateId: l.taxRateId })),
      } as never, stored.updatedAt.toISOString(), { acknowledgeShopDesync: true })
      assert.equal(saved.success, true, saved.error)
      assert.deepEqual(await goodsOf(cloneId), [[false, 4]], 'the edited draft')
    } finally {
      if (cloneId) {
        await db.activityLog.deleteMany({ where: { entityId: cloneId } })
        await db.salesOrderLine.deleteMany({ where: { orderId: cloneId } })
        await db.salesOrder.delete({ where: { id: cloneId } })
      }
      await db.user.deleteMany({ where: { id: STAFF } })
    }
  })

  await t.test('a card sent by post is no goods for customs: the order of a basket with goods, and of cards alone', async () => {
    for (const [country, ddp, shippingVat] of [['US', ['US'], 0], ['DE', [], 0.79]] as const) {
      const mixed = await ordered({ country, ddp: [...ddp], posted: true })
      assert.deepEqual([mixed.card.giftCard, Number(mixed.card.taxForeign)], [true, 0], country)
      assert.deepEqual(findSalesDocumentTaxTypeProblems(mixed.payload as never), [], country)
      assert.ok(mixed.order.lines.some((l) => l.productId === null), `${country}: PRECONDITION: the goods owe a duty or customs fee`)

      const alone = await ordered({ country, ddp: [...ddp], posted: true, cardsOnly: true })
      assert.deepEqual(alone.order.lines.map((l) => [l.productId === alone.card.productId, l.giftCard, Number(l.taxForeign)]), [[true, true, 0]], `${country}: no fee line`)
      assert.equal(Number(alone.order.taxForeign), shippingVat, `${country}: the shipping at the standard rate of the destination`)
      assert.deepEqual(findSalesDocumentTaxTypeProblems(alone.payload as never), [], country)
    }
    // To Norway the shipping bears its rate; an EU business is charged no VAT on it.
    for (const [which, spec, shippingVat] of [['NO', { country: 'NO' }, 0.79], ['EU business', { country: 'DE', ...business }, 0]] as const) {
      const alone = await ordered({ ...spec, posted: true, cardsOnly: true })
      assert.deepEqual(alone.order.lines.map((l) => [l.productId === alone.card.productId, l.giftCard, Number(l.taxForeign)]), [[true, true, 0]], `${which}: no fee line`)
      assert.equal(Number(alone.order.taxForeign), shippingVat, `${which}: the VAT of the shipping`)
      assert.deepEqual(findSalesDocumentTaxTypeProblems(alone.payload as never), [], which)
    }
  })

  await t.test('an invoice built again keeps the card on No VAT', async () => {
    for (const spec of [{ country: 'GB' }, { country: 'DE' }]) {
      const made = await ordered(spec)
      const failed = await db.accountingSyncLog.update({ where: { id: made.invoice.id }, data: { status: 'FAILED' } })
      const result = await rebuildOrderInvoice({ orderId: made.order.id, clicked: { syncLogId: failed.id, attemptRevision: failed.attemptRevision }, userId: null })
      assert.ok(result.ok, JSON.stringify(result))
      const fresh = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: made.order.id, type: 'SALES_INVOICE', id: { not: failed.id } } })
      const payload = fresh.payload as unknown as Payload
      onNoVat(payload, [50])
      assert.deepEqual(findSalesDocumentTaxTypeProblems(payload as never), [], spec.country)
    }
  })

  await t.test('a card whose line names a reverse-charged rate is recorded as No VAT, not as reverse-charged', async () => {
    const made = await ordered({ country: 'GB' })
    await post(made)
    const reverseCharged = await db.taxRate.create({ data: { name: `RC ${made.order.id}`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT', reverseCharge: true, usedFor: 'SALES' } })
    shop.made.rates.push(reverseCharged.id) // removed with the shop: a reverse-charge rate left behind changes what other files' edits come to
    await db.salesOrderLine.update({ where: { id: made.card.id }, data: { taxRateId: reverseCharged.id } })
    try {
      onNoVat(await refund(made, [share(made.card, 1)], 'refund of a card on a reverse-charged rate'), [25])
      const line = await db.salesOrderRefundLine.findFirstOrThrow({ where: { salesOrderLineId: made.card.id } })
      assert.deepEqual([line.accountingTaxType, line.reverseCharge], ['NONE', false])
      // What a parked storefront refund is checked against says the same.
      const identity = resolvePostedRefundTaxIdentity({ kind: 'sale', giftCard: true, lineTaxRate: reverseCharged as never, postedTaxType: 'NONE', chargedLine: { currency: 'GBP', netForeign: 25, taxForeign: 0 }, orderDefaultTaxType: 'OUTPUT2', rateByTaxType: buildTaxTypeRateIndex([{ accountingTaxType: 'NONE', rate: 0 }]), label: 'card' })
      assert.ok(identity.ok, JSON.stringify(identity))
      assert.deepEqual([identity.accountingTaxType, identity.reverseCharge], ['NONE', false])
    } finally {
      await db.salesOrderLine.update({ where: { id: made.card.id }, data: { taxRateId: made.card.taxRateId } })
      await db.salesOrderRefundLine.updateMany({ where: { salesOrderLineId: made.card.id }, data: { accountingTaxType: 'NONE' } })
    }
  })

  await t.test('an invoice that was posted with the card on another code is credited as it was posted', async () => {
    // Domestic, because there the card's line names a rate: a record can only be followed through the rate its line was posted from.
    const made = await ordered({ country: 'GB' })
    assert.ok(made.card.taxRateId, 'PRECONDITION: the card line names a rate')
    // The record as such an invoice would have left it: the card an ordinary line, on the code its rate had then.
    const old = { ...made.payload, lines: made.payload.lines.map((l) => { if (l.noTaxKind !== 'gift-card-no-tax') return l; const { noTaxKind: _kind, ...line } = l; void _kind; return { ...line, accountCode: '200', taxType: 'ZERORATEDOUTPUT', taxRateId: made.card.taxRateId!, taxRateBasis: 'sales_line' } }) }
    await db.accountingSyncLog.update({ where: { id: made.invoice.id }, data: { payload: old as never } })
    await post(made)
    const codes = postedTaxCodesFromPayload(old)!
    assert.equal(codes.giftCardsOnNoVat, false)
    assert.equal(await withStampedGiftCardLines(db, made.order.id, codes), codes, 'the record is followed')
    assert.deepEqual([...(await withStampedGiftCardLines(db, made.order.id, null))!.giftCardLineIds!], [made.card.id])
    const note = await refund(made, [share(made.card, 1)], 'partial refund of a card posted on another code')
    assert.deepEqual(cardsOf(note), [])
    assert.deepEqual(note.lines.map((l) => [l.quantity * l.unitAmount, l.taxType]), [[25, 'ZERORATEDOUTPUT']])
    await postableNote(note)
  })
})
