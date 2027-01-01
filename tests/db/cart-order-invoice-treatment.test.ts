import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import type { BusinessIdFact } from '@/lib/domain/cart/quote/types'
import { couponFact, type DepsOptions } from '../helpers/cart-checkout-fixtures'
import { completionShop } from '../helpers/cart-completion-world'
import { readStoredXeroList } from '@/lib/tax/purchase-tax-import'

/**
 * THE SALES INVOICE OF A WEBSHOP ORDER ACROSS A BORDER, from a basket to the queued row, against a real database: the EU VAT treatment the WooCommerce import
 * gives its invoices, then the poster's own checks on what was queued. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-order-invoice-treatment.test.ts would have been skipped')
}
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
// Staff editing an order or recording an exchange: the signed-in person the actions ask for.
const STAFF = 'test-webshop-staff'

const DUTY_CONFIG = { ddpCountries: ['US'], includeHandling: false, transportMode: 'courier' as const, preferentialRates: false, exportCountry: 'GB' }
const DUTY = { ok: true as const, value: { state: 'usable' as const, duty: '10.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'GBP' } }

type Line = { description: string; quantity: number; unitAmount: number; accountCode: string; taxType: string; noTaxKind?: string; taxRateId?: string }
type Payload = Record<string, unknown> & { lines: Line[]; shippingTaxType?: string; _euVatTreatment?: { route: string; regime: string | null; orderTotal: string; regimePolicy: Record<string, string> } }

test('the sales invoice of a webshop order across a border', { skip }, async (t) => {
  const realAuth = await import('@/lib/auth/server')
  const session = { user: { id: STAFF, role: 'ADMIN' } }
  mock.module('@/lib/auth/server', {
    namedExports: { ...realAuth, requirePermission: async () => session, requireInternalUser: async () => session, requireRole: async () => session, requireApiAuth: async () => session, requireFreshPermission: async () => session, freshAuthFailureResult: () => null },
  })
  const world = await completionShop()
  const { shop, item } = world
  const { db, basket, deps } = shop
  // Every read of the regime settings made while an invoice is built, and whether it went through the caller's transaction. Mocked before the queue is first imported.
  const policy = await import('@/lib/domain/accounting/eu-vat-regime-policy')
  const policyReads: boolean[] = []
  mock.module('@/lib/domain/accounting/eu-vat-regime-policy', {
    namedExports: {
      ...policy,
      currentRegimePolicy: (options?: Parameters<typeof policy.currentRegimePolicy>[0]) => {
        policyReads.push(options?.client !== undefined)
        return policy.currentRegimePolicy(options)
      },
    },
  })
  const { startCheckout } = await import('@/lib/domain/cart/checkout/start')
  const { payCheckout } = await import('@/lib/domain/cart/checkout/pay')
  const { completeCheckout } = await import('@/lib/domain/cart/checkout/complete')
  const { euSchemePostingRefusal, euCreditNoteSchemePostingRefusal, finalSchemeAndPolicyCheck, missingSchemeTreatmentRefusal } = await import('@/lib/connectors/xero/scheme-posting-check')
  const { retiredTaxCodesInPayload } = await import('@/lib/tax/retired-tax-code-guard')
  const { buildSalesInvoicePayload } = await import('@/lib/connectors/xero/invoices')
  const { predictedUntaxedTotal } = await import('@/lib/domain/accounting/eu-vat-treatment')

  // The total of every posted credit note printed. Mocked before the PDF route is imported.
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
  t.after(() => world.cleanUp())
  const [, de, no] = shop.made.rates
  const onScheme = (id: string, category: 'IOSS' | 'VOEC') => db.taxRate.update({ where: { id }, data: { reportingCategory: category, schemePostingTaxType: 'ZERORATEDOUTPUT', accountingTaxType: 'OUTPUT2' } })
  await onScheme(de!, 'IOSS')
  await onScheme(no!, 'VOEC')
  await db.currency.upsert({ where: { code: 'NOK' }, create: { code: 'NOK', name: 'NOK', symbol: 'NOK' }, update: {} })
  const nok = await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: 'NOK', rate: 13.5, fetchedAt: new Date(), source: 'manual', manualOverride: true } })
  t.after(() => db.fxRate.deleteMany({ where: { id: nok.id } }))

  const address = (country: string) => ({ country, postcode: '10115', city: 'Town', line1: '1 Test Street' })
  const options = (over: Partial<DepsOptions> = {}): DepsOptions => ({ overrides: { dutyConfig: DUTY_CONFIG, euFeeConfig: {}, duty: DUTY }, ...over })

  type Spec = { country: string; items?: Array<{ price?: string; product?: object; virtual?: boolean; quantity?: number }>; patch?: object; deps?: Partial<DepsOptions> }
  /** A basket to the country, priced, and its checkout asked for. */
  async function start({ country, items = [{}], patch = {}, deps: over = {} }: Spec) {
    const bought = []
    for (const spec of items) bought.push({ ...(await item(spec.price ?? '10.00', spec.virtual ? 0 : 1000, spec.product ?? {})), virtual: spec.virtual, quantity: spec.quantity ?? 1 })
    const cart = await basket(bought.map((p) => ({ productId: p.id, quantity: p.quantity })), { shipTo: address(country), contact: { name: 'Zebediah Quillfeather', email: world.email(), phone: null }, ...patch })
    const { quote } = await import('@/lib/domain/cart/quote/gather-facts')
    const { cartToQuoteInput } = await import('@/lib/domain/cart/basket/service')
    const now = new Date()
    const using = deps(options({ virtual: bought.filter((p) => p.virtual).map((p) => p.id), ...over }))
    const priced = await quote(cartToQuoteInput(cart.view, now), using)
    assert.equal(priced.status, 'complete', JSON.stringify(priced))
    const started = await startCheckout({ cartId: cart.id, owner: cart.owner, expectedTotal: (priced as { amountDue: string }).amountDue, expectedCurrency: 'GBP', deps: using, now })
    return { cart, bought, started }
  }
  /** As above, started and paid. */
  async function paid(spec: Spec) {
    const { cart, bought, started } = await start(spec)
    assert.ok(started.ok, JSON.stringify(started))
    const provider = world.provider() as unknown as import('@/lib/domain/cart/providers/payment').PaymentProvider
    const result = await payCheckout({ checkoutId: started.checkout.id, owner: cart.owner, returnUrl: null, now: new Date(), provider })
    assert.ok(result.ok && result.status === 'PAID', JSON.stringify(result))
    return { id: started.checkout.id, provider, products: bought }
  }
  const row = (id: string) => db.cartCheckout.findUniqueOrThrow({ where: { id } })
  const invoices = (orderId: string) => db.accountingSyncLog.findMany({ where: { referenceId: orderId, type: 'SALES_INVOICE' } })
  async function ordered(spec: Spec) {
    const checkout = await paid(spec)
    const result = await completeCheckout(checkout.id, new Date(), { provider: checkout.provider })
    assert.ok(result.ok, JSON.stringify([result, (await row(checkout.id)).lastErrorCode]))
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: result.orderId }, include: { lines: true } })
    const queued = await invoices(order.id)
    assert.equal(queued.length, 1, 'one SALES_INVOICE')
    // The poster's test for a missing treatment passes every invoice built here: treated, built as it stands, or with a gift card.
    assert.equal(await missingSchemeTreatmentRefusal(db, { orderId: order.id, payload: queued[0]!.payload as Record<string, unknown>, kind: 'create' }), null)
    return { order, payload: queued[0]!.payload as unknown as Payload, products: checkout.products }
  }

  /** What the poster asks of a queued invoice before it sends it, and what the Xero document holds. */
  async function postable(payload: Payload) {
    assert.equal(await euSchemePostingRefusal(payload), null)
    assert.deepEqual(await finalSchemeAndPolicyCheck(payload, 'create')({ method: 'PUT', path: 'Invoices' } as never), { ok: true })
    assert.deepEqual(await db.$transaction((tx) => retiredTaxCodesInPayload(tx, { type: 'SALES_INVOICE', payload })), [])
    assert.equal(payload.orderTotalRequired, true, 'held to what was paid')
    const sent = buildSalesInvoicePayload(payload as never, 'AUTHORISED', 'contact', new Set(), 'GBP', '860', () => 0) as { LineItems: Array<{ Description: string }> }
    assert.ok(sent.LineItems.filter((l) => l.Description === 'Rounding adjustment').length <= 1, 'one rounding line at most')
  }
  const treatedOn = (payload: Payload, order: { totalForeign: { toFixed(n: number): string } }, type: string) => {
    assert.equal(predictedUntaxedTotal(payload as never)!.toFixed(2), order.totalForeign.toFixed(2))
    assert.equal(payload._euVatTreatment!.orderTotal, order.totalForeign.toString())
    assert.deepEqual(payload.lines.filter((l) => l.noTaxKind === undefined).map((l) => [l.taxType, l.taxRateId]), payload.lines.filter((l) => l.noTaxKind === undefined).map(() => [type, undefined]))
    assert.equal(payload.shippingTaxType, type)
  }
  const vatLines = (payload: Payload) => payload.lines.filter((l) => l.noTaxKind === 'eu-vat-recovery').map((l) => [l.description, l.unitAmount.toFixed(2), l.accountCode, l.taxType])
  const business = (value: string): Partial<Spec> => ({ patch: { customerType: 'business', vatNumber: value }, deps: { businessId: { state: 'valid', identifier: { kind: 'vat_number', value } } as BusinessIdFact } })

  await t.test('IOSS', async () => {
    const { order, payload } = await ordered({ country: 'DE' })
    assert.deepEqual([payload._euVatTreatment?.route, payload._euVatTreatment?.regime], ['scheme', 'IOSS'])
    treatedOn(payload, order, 'ZERORATEDOUTPUT')
    assert.deepEqual(vatLines(payload), [['IOSS VAT collected — DE 20%', order.taxForeign.toFixed(2), '820', 'NONE']])
    await postable(payload)
  })

  await t.test('VOEC', async () => {
    const { order, payload } = await ordered({ country: 'NO' })
    assert.equal(payload._euVatTreatment?.regime, 'VOEC')
    treatedOn(payload, order, 'ZERORATEDOUTPUT')
    assert.deepEqual(vatLines(payload).map((l) => l.slice(1)), [[order.taxForeign.toFixed(2), '820', 'NONE']])
    assert.match(vatLines(payload)[0]![0]!, /^VOEC VAT collected — NO/)
    await postable(payload)
  })

  await t.test('DDP, with its duty fee on the fee account', async () => {
    const { order, payload } = await ordered({ country: 'DE', items: [{ price: '200.00' }] })
    assert.equal(payload._euVatTreatment?.regime, 'DDP')
    treatedOn(payload, order, 'ZERORATEDOUTPUT')
    assert.deepEqual(vatLines(payload).map((l) => l.slice(1)), [[order.taxForeign.toFixed(2), '821', 'NONE']])
    const fees = payload.lines.filter((l) => l.noTaxKind === 'fee-no-tax')
    assert.equal(fees.length, order.lines.filter((l) => l.wclcFeeKind !== null).length)
    assert.ok(fees.length > 0)
    assert.deepEqual(fees.map((l) => [l.accountCode, l.taxType]), fees.map(() => ['232', 'NONE']))
    await postable(payload)
  })

  await t.test('an EU business order', async () => {
    const { order, payload } = await ordered({ country: 'DE', ...business('DE123456789') })
    assert.deepEqual([payload._euVatTreatment?.route, payload._euVatTreatment?.regime], ['b2b_zero_rate', null])
    treatedOn(payload, order, 'ZERORATEDOUTPUT')
    assert.deepEqual(vatLines(payload), [])
    await postable(payload)
  })

  await t.test('a gift card bought with goods stays on No VAT', async () => {
    const { order, payload, products } = await ordered({ country: 'DE', items: [{}, { price: '25.00', product: { taxCategory: 'ZERO', giftCard: true }, virtual: true }] })
    assert.deepEqual((order.euVatRegimeBasis as { giftCardProductIds?: string[] }).giftCardProductIds, [products[1]!.id])
    const card = payload.lines.filter((l) => l.noTaxKind === 'gift-card-no-tax')
    assert.deepEqual(card.map((l) => [l.unitAmount, l.taxType, l.taxRateId]), [[25, 'NONE', undefined]])
    assert.equal(predictedUntaxedTotal(payload as never)!.toFixed(2), order.totalForeign.toFixed(2))
    await postable(payload)
  })

  await t.test('with the round-to-order-total setting on, the document still has at most one rounding line', async () => {
    await db.setting.create({ data: { key: 'xero_round_to_order_total_enabled', value: 'true' } })
    try {
      const { payload } = await ordered({ country: 'DE', items: [{ price: '3.33', quantity: 3 }] })
      assert.equal(typeof payload.orderTotal, 'number')
      await postable(payload)
    } finally {
      await db.setting.deleteMany({ where: { key: 'xero_round_to_order_total_enabled' } })
    }
  })

  await t.test('a domestic order is queued as it was built: no treatment, the rate\'s own code', async () => {
    const { payload } = await ordered({ country: 'GB' })
    assert.equal(payload._euVatTreatment, undefined)
    assert.deepEqual(payload.lines.map((l) => [l.noTaxKind, typeof l.taxRateId]), [[undefined, 'string']])
  })

  await t.test('a setting changed after the invoice was queued: the poster refuses it', async () => {
    const { payload } = await ordered({ country: 'DE' })
    await db.setting.update({ where: { key: 'xero_eu_fee_account' }, data: { value: '999' } })
    try {
      assert.match((await euSchemePostingRefusal(payload)) ?? '', /regime settings changed/)
    } finally {
      await db.setting.update({ where: { key: 'xero_eu_fee_account' }, data: { value: '232' } })
    }
    assert.equal(await euSchemePostingRefusal(payload), null)
  })

  /** A paid checkout whose completion is tried with a setting taken away. */
  async function completedWithout(spec: Spec, key: string, value: string | null) {
    const checkout = await paid(spec)
    const was = await db.setting.findUnique({ where: { key } })
    if (value === null) await db.setting.deleteMany({ where: { key } })
    else await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
    const before = [await db.salesOrder.count(), await db.accountingSyncLog.count()]
    try {
      const result = await completeCheckout(checkout.id, new Date(), { provider: checkout.provider })
      return { result, before, after: [await db.salesOrder.count(), await db.accountingSyncLog.count()], checkout: await row(checkout.id) }
    } finally {
      if (was) await db.setting.upsert({ where: { key }, create: { key, value: was.value }, update: { value: was.value } })
      else await db.setting.deleteMany({ where: { key } })
    }
  }

  await t.test('a setting that went after payment: the order is rolled back, the checkout stays paid under a code that names it, and the next try heals it', async () => {
    const cases: Array<[Spec, string, string, boolean]> = [
      [{ country: 'DE', items: [{ price: '200.00' }] }, 'xero_eu_fee_account', 'invoice_fee_account_missing', true],
      [{ country: 'DE' }, 'xero_eu_vat_ioss_account', 'invoice_vat_account_missing', true],
      [{ country: 'DE', items: [{ price: '200.00' }] }, 'xero_eu_vat_ddp_account', 'invoice_vat_account_missing', true],
      [{ country: 'GB' }, 'xero_shipping_account', 'invoice_shipping_account_missing', true],
    ]
    for (const [spec, key, code, flagged] of cases) {
      const out = await completedWithout(spec, key, null)
      assert.equal(out.result.ok, false, JSON.stringify(out.result))
      assert.deepEqual(out.after, out.before)
      assert.deepEqual([out.checkout.status, out.checkout.salesOrderId, out.checkout.lastErrorCode, out.checkout.needsAttentionAt !== null], ['PAID', null, code, flagged])
      // The setting is back: trying again makes the order and its one invoice.
      const again = await completeCheckout(out.checkout.id, new Date(Date.now() + 100 * 3_600_000))
      assert.ok(again.ok, JSON.stringify([again, (await row(out.checkout.id)).lastErrorCode]))
      assert.equal((await invoices(again.orderId)).length, 1)
    }
  })

  await t.test('a Xero tax-rate list that can prove nothing: the order waits, unflagged, for the next try', async () => {
    const checkout = await paid({ country: 'DE' })
    const type = await db.xeroTaxRate.findFirstOrThrow({ where: { taxType: 'ZERORATEDOUTPUT' } })
    await db.xeroTaxRate.update({ where: { id: type.id }, data: { status: 'ARCHIVED' } })
    try {
      const result = await completeCheckout(checkout.id, new Date(), { provider: checkout.provider })
      assert.equal(result.ok, false)
      const after = await row(checkout.id)
      assert.deepEqual([after.status, after.lastErrorCode, after.needsAttentionAt], ['PAID', 'invoice_tax_type_unproven', null])
    } finally {
      await db.xeroTaxRate.update({ where: { id: type.id }, data: { status: 'ACTIVE' } })
    }
    const again = await completeCheckout(checkout.id, new Date(Date.now() + 100 * 3_600_000), { provider: checkout.provider })
    assert.ok(again.ok, JSON.stringify(again))
  })

  await t.test('the poster tells a stored Xero list that proves nothing from a tax type Xero shows inactive', async () => {
    const { payload } = await ordered({ country: 'DE' })
    const creditNote = { creditNoteNumber: 'CN-TEST', _euVatTreatment: { ...payload._euVatTreatment, document: 'credit-note' } } as unknown as Record<string, unknown>
    const { euCreditNoteSchemePostingRefusal } = await import('@/lib/connectors/xero/scheme-posting-check')
    const { DEFAULT_PARALLEL_DRAFT_PREFIX } = await import('@/lib/domain/accounting/parallel-draft-invoice')
    const asked = async () => ({
      create: String(await euSchemePostingRefusal(payload)),
      update: String(await euSchemePostingRefusal({ ...payload, accountingInvoiceId: 'x' }, new Date(), 'update')),
      last: JSON.stringify(await finalSchemeAndPolicyCheck(payload, 'create')({ method: 'PUT', path: 'Invoices' } as never)),
      lastUpdate: JSON.stringify(await finalSchemeAndPolicyCheck(payload, 'update')({ method: 'POST', path: 'Invoices' } as never)),
      creditNote: String(await euCreditNoteSchemePostingRefusal(creditNote)),
      lastCreditNote: JSON.stringify(await finalSchemeAndPolicyCheck(creditNote, 'create')({ method: 'PUT', path: 'CreditNotes' } as never)),
    })
    const type = await db.xeroTaxRate.findFirstOrThrow({ where: { taxType: 'ZERORATEDOUTPUT' } })
    /** What works where the type itself was wrong: never Build again, which takes the type from the order's stamp (cart-invoice-rebuild.test.ts). */
    const wrongType = (where: string, text: string) => {
      assert.match(text, /keeps the type it was built with, so retrying it cannot succeed: correct the type on the IMS tax rate, which helps later orders only, then /, where)
      assert.match(text, /by hand in Xero and record it on this row with the settle action on \/sync\./, where)
      assert.doesNotMatch(text, /Build again/, where)
      if (/creditnote/i.test(where)) assert.match(text, /on \/sync\. Use the tax type that the posted invoice carries\./, where)
      else assert.doesNotMatch(text, /tax type that the posted invoice carries/, where)
      if (/by hand/.test(text)) assert.match(text, /BEFORE acting on this: check whether the current version is already in the accounting system/, where)
    }

    // A row changed without its digest: the list proves nothing about any type.
    await db.xeroTaxRate.update({ where: { id: type.id }, data: { status: 'ARCHIVED' } })
    try {
      for (const [where, text] of Object.entries(await asked())) {
        assert.match(text, /hourly by the job Xero Tax Rate Drift Detection .*retry this row on \/sync/, where)
        assert.doesNotMatch(text, /make the tax type active|fix the Xero tax type/i, where)
        assert.doesNotMatch(text, /scheme posting type on the IMS tax rate/, where)
        assert.doesNotMatch(text, /keeps the type it was built with|Build again/, where)
      }
    } finally {
      await db.xeroTaxRate.update({ where: { id: type.id }, data: { status: 'ACTIVE' } })
    }

    // A list that is current and shows the type archived.
    const { replaceXeroTaxRateList } = await import('@/lib/connectors/xero/tax-rate-store')
    const stored = await readStoredXeroList(db as never, new Date(), 'tenant-cart-test')
    assert.ok(stored.ok, JSON.stringify(stored))
    const store = (status: 'ACTIVE' | 'ARCHIVED') => db.$transaction((tx) => replaceXeroTaxRateList(tx, {
      tenantId: stored.list.tenantId, fetchedAt: stored.list.fetchedAt, rows: stored.list.rows.map((r) => (r.taxType === 'ZERORATEDOUTPUT' ? { ...r, status } : r)),
    }))
    // A list that is current and does not hold the type: waiting may help, and never does with a mistyped or removed type.
    await db.$transaction((tx) => replaceXeroTaxRateList(tx, { tenantId: stored.list.tenantId, fetchedAt: stored.list.fetchedAt, rows: stored.list.rows.filter((r) => r.taxType !== 'ZERORATEDOUTPUT') }))
    try {
      for (const [where, text] of Object.entries(await asked())) {
        assert.match(text, /not in the stored Xero tax-rate list/, where)
        assert.match(text, /hourly by the job Xero Tax Rate Drift Detection .*retry this row on \/sync/, where)
        assert.match(text, /check the scheme posting type on the IMS tax rate: waiting does not help with a mistyped or removed type/, where)
        wrongType(where, text)
      }
    } finally {
      await store('ACTIVE')
    }
    await store('ARCHIVED')
    try {
      for (const [where, text] of Object.entries(await asked())) {
        assert.match(text, /Where the type on the IMS tax rate is the right one, the fix is in Xero\. Make the tax type active and zero-rated in Xero, wait for the next hourly refresh of the stored list, then retry this row on \/sync\./, where)
        assert.match(text, /Where the type itself is wrong: /, where)
        assert.doesNotMatch(text, /cannot be relied on/, where)
        wrongType(where, text)
      }
      // A posting that names no type: no list and no retry can help it.
      const nameless = { ...payload, _euVatTreatment: { ...(payload._euVatTreatment as object), schemePostingTaxType: '' } } as unknown as Record<string, unknown>
      const unnamed = String(await euSchemePostingRefusal(nameless))
      assert.match(unnamed, /was built without a scheme posting type, so retrying it cannot succeed: set it on the IMS tax rate, which helps later orders only, then check Xero for the invoice and, only if it is not there, post the invoice by hand/)
      assert.doesNotMatch(unnamed, /Build again/)
      assert.doesNotMatch(unnamed, /fix is in Xero/)
      // A parallel-phase draft is a comparison document: nothing is posted by hand for it.
      const draft = String(await euSchemePostingRefusal({ ...payload, _parallelDraft: { version: 1, prefix: DEFAULT_PARALLEL_DRAFT_PREFIX, sourceInvoiceNumber: 'T-1' } } as unknown as Record<string, unknown>))
      assert.match(draft, /comparison draft only/)
      assert.match(draft, /keeps the type it was built with, so retrying it cannot succeed: correct the type on the IMS tax rate/)
      assert.doesNotMatch(draft, /Build again|by hand in Xero and record/)
    } finally {
      await store('ACTIVE')
    }
    assert.equal(await euSchemePostingRefusal(payload), null)
  })

  /** A start asked with a setting taken away: what it answers and what it wrote. */
  async function startedWithout(spec: Spec, change: () => Promise<() => Promise<unknown>>) {
    const restore = await change()
    try {
      const before = await db.cartCheckout.count()
      const { started } = await start(spec)
      return { started, wrote: (await db.cartCheckout.count()) - before }
    } finally {
      await restore()
    }
  }
  const without = (key: string) => async () => {
    const was = await db.setting.findUniqueOrThrow({ where: { key } })
    await db.setting.update({ where: { key }, data: { value: '' } })
    return () => db.setting.update({ where: { key }, data: { value: was.value } })
  }
  const archivedType = async () => {
    const type = await db.xeroTaxRate.findFirstOrThrow({ where: { taxType: 'ZERORATEDOUTPUT' } })
    await db.xeroTaxRate.update({ where: { id: type.id }, data: { status: 'ARCHIVED' } })
    return () => db.xeroTaxRate.update({ where: { id: type.id }, data: { status: 'ACTIVE' } })
  }

  await t.test('the start refuses what the invoice would refuse, before anything is paid', async () => {
    const cases: Array<[string, Spec, () => Promise<() => Promise<unknown>>, string]> = [
      ['DDP without the fee account', { country: 'DE', items: [{ price: '200.00' }] }, without('xero_eu_fee_account'), 'invoice_setup_fee'],
      // Every order a checkout makes is held to what was paid, so a plain sale asks for the rounding account too.
      ['a domestic sale without the rounding account', { country: 'GB' }, without('xero_rounding_difference_account'), 'invoice_setup_rounding'],
      ['IOSS without the rounding account', { country: 'DE' }, without('xero_rounding_difference_account'), 'invoice_setup_rounding'],
      ['a business sale without the rounding account', { country: 'DE', ...business('DE123456789') }, without('xero_rounding_difference_account'), 'invoice_setup_rounding'],
      ['IOSS without its VAT account', { country: 'DE' }, without('xero_eu_vat_ioss_account'), 'invoice_setup_ioss'],
      ['DDP without its VAT account', { country: 'DE', items: [{ price: '200.00' }] }, without('xero_eu_vat_ddp_account'), 'invoice_setup_ddp'],
      ['IOSS on a type Xero has archived', { country: 'DE' }, archivedType, 'invoice_setup_posting_type'],
    ]
    for (const [name, spec, change, code] of cases) {
      await db.activityLog.deleteMany({ where: { action: 'cart_checkout_not_started_vat' } })
      const out = await startedWithout(spec, change)
      assert.deepEqual([out.started.ok, out.started.ok ? null : out.started.code, out.wrote], [false, 'cross_border_not_supported', 0], name)
      const told = await db.activityLog.findMany({ where: { action: 'cart_checkout_not_started_vat' } })
      assert.deepEqual(told.map((entry) => (entry.metadata as { code?: string }).code), [code], name)
    }
    await db.activityLog.deleteMany({ where: { action: 'cart_checkout_not_started_vat' } })
  })

  await t.test('a domestic basket, and any basket while no sales invoice is queued, starts without them', async () => {
    const plain = await startedWithout({ country: 'GB' }, without('xero_eu_fee_account'))
    assert.ok(plain.started.ok, JSON.stringify(plain.started))
    const off = await startedWithout({ country: 'DE' }, async () => {
      const restoreRounding = await without('xero_rounding_difference_account')()
      await db.setting.update({ where: { key: 'xero_sync_sales_invoice' }, data: { value: 'off' } })
      return async () => { await db.setting.update({ where: { key: 'xero_sync_sales_invoice' }, data: { value: 'submitted' } }); await restoreRounding() }
    })
    assert.ok(off.started.ok, JSON.stringify(off.started))
  })

  await t.test('a basket of virtual goods billed to another country than it was quoted for has its invoice', async () => {
    const { order, payload } = await ordered({ country: 'GB', items: [{ virtual: true }], patch: { billTo: address('DE') } })
    const { movedDestinationPostingRefusal } = await import('@/lib/connectors/xero/scheme-posting-check')
    assert.equal(await movedDestinationPostingRefusal(db, { orderId: order.id, payload: payload as unknown as Record<string, unknown>, kind: 'create' }), null)
  })

  await t.test('with the sales invoice switched off nothing is queued and nothing is refused', async () => {
    const out = await completedWithout({ country: 'DE', items: [{ price: '200.00' }] }, 'xero_sync_sales_invoice', 'off')
    const settingBack = out.result
    assert.ok(settingBack.ok, JSON.stringify([settingBack, out.checkout.lastErrorCode]))
    assert.equal(out.before[1], out.after[1])
  })

  await t.test('with the switch off and the fee account missing, the order is still made', async () => {
    const checkout = await paid({ country: 'DE', items: [{ price: '200.00' }] })
    await db.setting.update({ where: { key: 'xero_sync_sales_invoice' }, data: { value: 'off' } })
    await db.setting.update({ where: { key: 'xero_eu_fee_account' }, data: { value: '' } })
    try {
      const result = await completeCheckout(checkout.id, new Date(), { provider: checkout.provider })
      assert.ok(result.ok, JSON.stringify([result, (await row(checkout.id)).lastErrorCode]))
      assert.deepEqual(await invoices(result.orderId), [])
      // The order says that it has none and why: nothing builds one later.
      const told = await db.activityLog.findMany({ where: { entityId: result.orderId, action: 'sales_invoice_not_queued' } })
      assert.deepEqual(told.map((entry) => entry.level), ['WARNING'])
      assert.match(told[0]!.description, /^No sales invoice was queued for this order: Sales Invoices is switched off, .*fee/i)
      // An update is named as one. Both go by the one switch on the settings screen, "Sales Invoices".
      await db.salesOrder.update({ where: { id: result.orderId }, data: { accountingInvoiceId: `inv-${result.orderId}` } })
      await updated({ id: result.orderId })
      const later = await db.activityLog.findMany({ where: { entityId: result.orderId, action: 'sales_invoice_not_queued' }, orderBy: { createdAt: 'asc' } })
      assert.match(later[1]!.description, /^No update of the sales invoice was queued for this order: updates of sales invoices are switched off with the Sales Invoices setting, .*fee/i)
    } finally {
      await db.setting.update({ where: { key: 'xero_sync_sales_invoice' }, data: { value: 'submitted' } })
      await db.setting.update({ where: { key: 'xero_eu_fee_account' }, data: { value: '232' } })
    }
  })

  /** A refund of the goods, or of the whole order (goods, fees and the shipping's money), recorded as staff record one. */
  async function refunded(order: Ordered, full: boolean) {
    const { createRefund } = await import('@/app/actions/sales')
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    const request: Parameters<typeof createRefund>[1] = order.lines.filter((l) => full || l.wclcFeeKind === null).map((l) => ({
      lineId: l.id, productId: l.productId, description: l.description, qty: Number(l.qty), totalForeign: Number(l.totalForeign), totalBase: Number(l.totalBase), lineKind: 'sale' as const,
    }))
    if (full && Number(order.shippingForeign) > 0) {
      request.push({ productId: null, description: 'Shipping', qty: 0, totalForeign: Number(order.shippingForeign), totalBase: Number(order.shippingBase), lineKind: 'shipping' as const })
    }
    const result = await createRefund(order.id, request, 'test', undefined, { internalBypassToken: INTERNAL_ACTION_BYPASS })
    assert.ok(result.success, JSON.stringify(result))
    const refund = await db.salesOrderRefund.findFirstOrThrow({ where: { orderId: order.id } })
    const queued = await db.accountingSyncLog.findMany({ where: { referenceId: refund.id, type: 'CREDIT_NOTE' } })
    assert.deepEqual(queued.map((r) => [r.status, r.errorMessage]), [['PENDING', null]])
    return queued[0]!.payload as unknown as Payload & { _euVatTreatment?: { document: string; refundTotal: string } }
  }

  await t.test('a full and a partial refund of a treated order, which has no shopping link, raise a treated credit note', async (t) => {
    const was = await db.setting.findUnique({ where: { key: 'xero_sync_credit_note' } })
    await db.setting.upsert({ where: { key: 'xero_sync_credit_note' }, create: { key: 'xero_sync_credit_note', value: 'draft' }, update: { value: 'draft' } })
    t.after(async () => {
      if (was) await db.setting.update({ where: { key: was.key }, data: { value: was.value } })
      else await db.setting.deleteMany({ where: { key: 'xero_sync_credit_note' } })
      const refunds = await db.salesOrderRefund.findMany({ where: { orderId: { in: await world.orderIds() } }, select: { id: true } })
      const ids = refunds.map((r) => r.id)
      await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: ids } } })
      await db.salesOrderRefundLine.deleteMany({ where: { refundId: { in: ids } } })
      await db.salesOrderRefund.deleteMany({ where: { id: { in: ids } } })
    })
    for (const full of [false, true]) {
      const which = full ? 'full' : 'partial'
      for (const [spec, account] of [[{ country: 'DE' }, '820'], [{ country: 'DE', items: [{ price: '200.00' }] }, '821']] as const) {
        // A DDP duty fee bears no VAT and has no rate: a full refund of a posted DDP invoice credits it with No VAT on the fee account.
        const { order } = await ordered(spec as Spec)
        assert.equal(await db.shoppingOrderLink.count({ where: { orderId: order.id } }), 0)
        if (full && account === '821') {
          // The invoice as the poster leaves it: the fee line's No VAT is read from what was posted.
          const invoiceId = `inv-${order.id}`
          await db.accountingSyncLog.updateMany({ where: { referenceId: order.id, type: 'SALES_INVOICE' }, data: { status: 'SYNCED', externalTransactionId: invoiceId, attemptRevision: 1 } })
          await db.salesOrder.update({ where: { id: order.id }, data: { accountingInvoiceId: invoiceId } })
        }
        const note = await refunded(order, full)
        assert.equal(note._euVatTreatment?.document, 'credit-note', which)
        assert.deepEqual(note.lines.filter((l) => l.noTaxKind === 'eu-vat-recovery').map((l) => [l.accountCode, l.taxType]), [[account, 'NONE']], which)
        assert.deepEqual(note.lines.filter((l) => l.noTaxKind === undefined).map((l) => l.taxType).filter((type) => type !== 'ZERORATEDOUTPUT'), [], which)
        assert.equal(await euCreditNoteSchemePostingRefusal(note), null, which)
      }
      // An EU business order: no VAT was charged, and every line of the credit note is on the business zero rate, as the invoice was.
      const { order } = await ordered({ country: 'DE', ...business('DE123456789') })
      const note = await refunded(order, full)
      assert.deepEqual(note.lines.map((l) => l.taxType), note.lines.map(() => 'ZERORATEDOUTPUT'), which)
      assert.equal(note.lines.length >= 1, true)
      if (full) assert.equal(note.shippingTaxType ?? 'ZERORATEDOUTPUT', 'ZERORATEDOUTPUT')
      assert.equal(await euCreditNoteSchemePostingRefusal(note), null, which)
    }
  })

  /** The order's invoice marked posted, and its update asked for as the order edit asks: under the order's lock, in the edit's transaction. */
  async function updated(order: { id: string }) {
    const { queueSalesInvoiceForOrder } = await import('@/lib/domain/sales/sales-invoice-queue')
    const { lockSalesOrder } = await import('@/lib/domain/sales/allocation-service')
    let outcome: { queued: boolean; reason?: string } | null = null
    await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, order.id)
      await queueSalesInvoiceForOrder(order.id, { client: tx as unknown as typeof db, updateInTx: true, onUpdateOutcome: (o) => { outcome = o } })
    })
    const rows = await db.accountingSyncLog.findMany({ where: { referenceId: order.id, type: 'SALES_INVOICE_UPDATE' } })
    return { outcome: outcome as { queued: boolean; reason?: string } | null, rows }
  }
  async function posted(spec: Spec) {
    const { order, payload } = await ordered(spec)
    const [created] = await invoices(order.id)
    const externalTransactionId = `inv-${order.id}`
    await db.accountingSyncLog.update({ where: { id: created!.id }, data: { status: 'SYNCED', externalTransactionId } })
    await db.salesOrder.update({ where: { id: order.id }, data: { accountingInvoiceId: externalTransactionId, accountingInvoiceConnector: 'xero' } })
    return { order, payload }
  }

  await t.test('a credit note carries the invoice total only where the refund is the invoice total: a kept shipping charge is not credited', async (t) => {
    const was = await db.setting.findUnique({ where: { key: 'xero_sync_credit_note' } })
    await db.setting.upsert({ where: { key: 'xero_sync_credit_note' }, create: { key: 'xero_sync_credit_note', value: 'draft' }, update: { value: 'draft' } })
    t.after(async () => {
      if (was) await db.setting.update({ where: { key: was.key }, data: { value: was.value } })
      else await db.setting.deleteMany({ where: { key: 'xero_sync_credit_note' } })
      const refunds = await db.salesOrderRefund.findMany({ where: { orderId: { in: await world.orderIds() } }, select: { id: true } })
      const ids = refunds.map((r) => r.id)
      await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: ids } } })
      await db.salesOrderRefundLine.deleteMany({ where: { refundId: { in: ids } } })
      await db.salesOrderRefund.deleteMany({ where: { id: { in: ids } } })
    })
    // A home order, so that the note is the plain one: its rate needs a tax code to be credited under.
    const gb = await db.taxRate.findUniqueOrThrow({ where: { id: shop.made.rates[0]! } })
    await db.taxRate.update({ where: { id: gb.id }, data: { accountingTaxType: 'OUTPUT2' } })
    t.after(() => db.taxRate.update({ where: { id: gb.id }, data: { accountingTaxType: gb.accountingTaxType } }))
    for (const full of [false, true]) {
      const { order, payload } = await posted({ country: 'GB', items: [{ price: '5000.00' }] })
      assert.ok(Number(order.shippingForeign) > 0, 'shipping is charged')
      const note = await refunded(order, full)
      // A kept shipping charge is money left to refund, so however large the order it is not fully refunded.
      assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: order.id } })).refundStatus, full ? 'FULL' : 'PARTIAL')
      assert.equal(note.orderTotal, full ? payload.orderTotal : undefined)
      if (!full) continue
      // The PDF of the queued note is planned with the same total as the posting. A penny more on the stored payload must show on it.
      const refund = await db.salesOrderRefund.findFirstOrThrow({ where: { orderId: order.id } })
      const stored = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: refund.id, type: 'CREDIT_NOTE' } })
      const { GET } = await import('@/app/api/credit-note/[id]/route')
      const print = async (orderTotal: number) => {
        await db.accountingSyncLog.update({ where: { id: stored.id }, data: { payload: { ...(stored.payload as object), orderTotal } } })
        printed.length = 0
        const response = await GET(new Request(`http://localhost/api/credit-note/${refund.id}`) as never, { params: Promise.resolve({ id: refund.id }) })
        assert.equal(response.status, 200)
        return printed
      }
      assert.deepEqual(await print(Number(note.orderTotal)), [note.orderTotal])
      assert.deepEqual(await print(Math.round((Number(note.orderTotal) + 0.01) * 100) / 100), [Math.round((Number(note.orderTotal) + 0.01) * 100) / 100])
    }
  })

  await t.test('a deleted refund is not one of the order\'s refunds when a credit note is given the invoice total; a live one is', async (t) => {
    const keys = ['xero_sync_credit_note', 'refund_delete_enabled']
    const was = await db.setting.findMany({ where: { key: { in: keys } } })
    for (const [key, value] of [['xero_sync_credit_note', 'draft'], ['refund_delete_enabled', 'true']] as const) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
    t.after(async () => {
      for (const key of keys) {
        const before = was.find((setting) => setting.key === key)
        if (before) await db.setting.update({ where: { key }, data: { value: before.value } })
        else await db.setting.deleteMany({ where: { key } })
      }
      const ids = (await db.salesOrderRefund.findMany({ where: { orderId: { in: await world.orderIds() } }, select: { id: true } })).map((r) => r.id)
      await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: ids } } })
      await db.salesOrderRefundLine.deleteMany({ where: { refundId: { in: ids } } })
      await db.salesOrderRefund.deleteMany({ where: { id: { in: ids } } })
    })
    // The delete is logged against the person who asked.
    await db.user.upsert({ where: { id: STAFF }, create: { id: STAFF, email: `${STAFF}@example.invalid`, name: 'staff', passwordHash: 'x' }, update: {} })
    const gb = await db.taxRate.findUniqueOrThrow({ where: { id: shop.made.rates[0]! } })
    await db.taxRate.update({ where: { id: gb.id }, data: { accountingTaxType: 'OUTPUT2' } })
    t.after(() => db.taxRate.update({ where: { id: gb.id }, data: { accountingTaxType: gb.accountingTaxType } }))
    const { createRefund, raiseChargebackForReversedOrder } = await import('@/app/actions/sales')
    const { deleteRefund } = await import('@/app/actions/refund-delete')
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    type Request = Parameters<typeof createRefund>[1]
    const goods = (order: Ordered): Request => order.lines.filter((l) => l.wclcFeeKind === null).map((l) => ({ lineId: l.id, productId: l.productId, description: l.description, qty: Number(l.qty), totalForeign: Number(l.totalForeign), totalBase: Number(l.totalBase), lineKind: 'sale' as const }))
    const shipping = (order: Ordered): Request => [{ productId: null, description: 'Shipping', qty: 0, totalForeign: Number(order.shippingForeign), totalBase: Number(order.shippingBase), lineKind: 'shipping' as const }]
    /** The refunds asked for in turn; answers the order total on the credit note of the last. */
    const recorded = async (order: Ordered, request: Request) => {
      const result = await createRefund(order.id, request, 'test', undefined, { internalBypassToken: INTERNAL_ACTION_BYPASS })
      assert.ok(result.success, JSON.stringify(result))
    }
    const lastNote = async (orderId: string) => {
      const refund = await db.salesOrderRefund.findFirstOrThrow({ where: { orderId, deletedAt: null }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })
      const queued = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: refund.id, type: 'CREDIT_NOTE' } })
      return { orderTotal: (queued.payload as { orderTotal?: number }).orderTotal, chargeback: refund.chargeback }
    }
    /** A posted order with its shipping refunded in error, and that refund deleted. */
    const mistaken = async () => {
      const { order, payload } = await posted({ country: 'GB', items: [{ price: '50.00' }] })
      await recorded(order, shipping(order))
      const wrong = await db.salesOrderRefund.findFirstOrThrow({ where: { orderId: order.id } })
      const deleted = await deleteRefund(wrong.id, 'recorded in error')
      assert.ok(deleted.success && !deleted.pending, JSON.stringify(deleted))
      assert.ok((await db.salesOrderRefund.findUniqueOrThrow({ where: { id: wrong.id } })).deletedAt)
      assert.ok(payload.orderTotal)
      return { order, payload }
    }

    const full = await mistaken()
    await recorded(full.order, [...goods(full.order), ...shipping(full.order)])
    assert.deepEqual(await lastNote(full.order.id), { orderTotal: full.payload.orderTotal, chargeback: false })

    const reversed = await mistaken()
    const raised = await raiseChargebackForReversedOrder(reversed.order.id, { internalBypassToken: INTERNAL_ACTION_BYPASS })
    assert.ok(raised.raised, JSON.stringify(raised))
    assert.deepEqual(await lastNote(reversed.order.id), { orderTotal: reversed.payload.orderTotal, chargeback: true })

    // Two refunds that both stand: neither is the whole invoice, so the second is posted line by line.
    const two = await posted({ country: 'GB', items: [{ price: '50.00' }] })
    await recorded(two.order, shipping(two.order))
    await recorded(two.order, goods(two.order))
    assert.deepEqual(await lastNote(two.order.id), { orderTotal: undefined, chargeback: false })
  })

  await t.test('an update of a treated invoice is treated again', async (t) => {
    const was = await db.setting.findUnique({ where: { key: 'xero_sync_sales_invoice_update' } })
    await db.setting.upsert({ where: { key: 'xero_sync_sales_invoice_update' }, create: { key: 'xero_sync_sales_invoice_update', value: 'submitted' }, update: { value: 'submitted' } })
    t.after(async () => {
      if (was) await db.setting.update({ where: { key: was.key }, data: { value: was.value } })
      else await db.setting.deleteMany({ where: { key: 'xero_sync_sales_invoice_update' } })
    })
    for (const spec of [{ country: 'DE' }, { country: 'DE', ...business('DE123456789') }] as Spec[]) {
      const { order, payload } = await posted(spec)
      const { outcome, rows } = await updated(order)
      assert.deepEqual([outcome?.queued, rows.length], [true, 1], JSON.stringify(outcome))
      const update = rows[0]!.payload as unknown as Payload
      assert.equal(update._euVatTreatment?.route, payload._euVatTreatment?.route)
      treatedOn(update, order, 'ZERORATEDOUTPUT')
      assert.equal(await euSchemePostingRefusal(update), null)
    }
  })

  await t.test('an update that cannot be treated is refused: an untreated one never replaces a treated invoice', async (t) => {
    const was = await db.setting.findUnique({ where: { key: 'xero_sync_sales_invoice_update' } })
    await db.setting.upsert({ where: { key: 'xero_sync_sales_invoice_update' }, create: { key: 'xero_sync_sales_invoice_update', value: 'submitted' }, update: { value: 'submitted' } })
    t.after(async () => {
      if (was) await db.setting.update({ where: { key: was.key }, data: { value: was.value } })
      else await db.setting.deleteMany({ where: { key: 'xero_sync_sales_invoice_update' } })
    })
    const { order } = await posted({ country: 'DE' })
    await db.salesOrder.update({ where: { id: order.id }, data: { taxForeign: order.taxForeign.add('1.00') } })
    await assert.rejects(updated(order), { name: 'SalesInvoiceTreatmentRefusedError' })
    assert.equal(await db.accountingSyncLog.count({ where: { referenceId: order.id, type: 'SALES_INVOICE_UPDATE' } }), 0)
  })

  await t.test('an update takes one path only: the importer\'s for an imported order, the stamped one for a webshop order', async (t) => {
    const was = await db.setting.findUnique({ where: { key: 'xero_sync_sales_invoice_update' } })
    await db.setting.upsert({ where: { key: 'xero_sync_sales_invoice_update' }, create: { key: 'xero_sync_sales_invoice_update', value: 'submitted' }, update: { value: 'submitted' } })
    t.after(async () => {
      if (was) await db.setting.update({ where: { key: was.key }, data: { value: was.value } })
      else await db.setting.deleteMany({ where: { key: 'xero_sync_sales_invoice_update' } })
      await db.shoppingOrderLink.deleteMany({ where: { orderId: { in: await world.orderIds() } } })
    })
    const giftCard: Spec = { country: 'DE', items: [{}, { price: '25.00', product: { taxCategory: 'ZERO', giftCard: true }, virtual: true }] }
    for (const imported of [false, true]) {
      // The stamped path reads the regime settings through the edit's transaction, the importer's does not; a domestic order reads none.
      for (const [spec, route] of [[{ country: 'DE' }, 'scheme'], [giftCard, 'scheme'], [{ country: 'GB' }, undefined]] as Array<[Spec, string | undefined]>) {
        const { order } = await posted(spec)
        if (imported) await db.shoppingOrderLink.create({ data: { orderId: order.id, connector: 'woocommerce', externalOrderId: `x-${order.id}` } })
        policyReads.length = 0
        const { rows } = await updated(order)
        assert.equal(rows.length, 1)
        const update = rows[0]!.payload as unknown as Payload
        assert.equal(update._euVatTreatment?.route, route, `${imported} ${JSON.stringify(spec)}`)
        assert.deepEqual(policyReads, route === undefined ? [] : [!imported], `${imported} ${JSON.stringify(spec)}`)
        assert.equal(await missingSchemeTreatmentRefusal(db, { orderId: order.id, payload: update, kind: 'update' }), null)
        // A webshop order's gift card line keeps a rate, which an imported one's does not, so only the stamped path is asked about the card.
        if (spec === giftCard && !imported) assert.deepEqual(update.lines.filter((l) => l.noTaxKind === 'gift-card-no-tax').map((l) => [l.unitAmount, l.taxType, l.taxRateId]), [[25, 'NONE', undefined]])
      }
      // A change of the VAT collected is refused, by the path's own refusal.
      const { order } = await posted({ country: 'DE' })
      if (imported) await db.shoppingOrderLink.create({ data: { orderId: order.id, connector: 'woocommerce', externalOrderId: `x-${order.id}` } })
      await db.salesOrder.update({ where: { id: order.id }, data: { taxForeign: order.taxForeign.add('1.00') } })
      await assert.rejects(updated(order), { name: imported ? 'SalesInvoiceEuTreatmentError' : 'SalesInvoiceTreatmentRefusedError' })
      assert.equal(await db.accountingSyncLog.count({ where: { referenceId: order.id, type: 'SALES_INVOICE_UPDATE' } }), 0)
    }
  })

  type Ordered = Awaited<ReturnType<typeof ordered>>['order']
  /** The sales invoice update and the exchange switched on, and a member of staff, for as long as a test runs. */
  async function staffAtWork(t: { after: (fn: () => Promise<void>) => void }) {
    const keys = ['xero_sync_sales_invoice_update', 'return_exchange_enabled']
    const was = await db.setting.findMany({ where: { key: { in: keys } } })
    for (const [key, value] of [[keys[0]!, 'submitted'], [keys[1]!, 'true']]) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
    await db.user.upsert({ where: { id: STAFF }, create: { id: STAFF, email: `${STAFF}@example.invalid`, name: 'staff', passwordHash: 'x' }, update: {} })
    t.after(async () => {
      await db.setting.deleteMany({ where: { key: { in: keys } } })
      for (const row of was) await db.setting.create({ data: { key: row.key, value: row.value } })
      const ids = await world.orderIds()
      const refunds = await db.salesOrderRefund.findMany({ where: { orderId: { in: ids } }, select: { id: true } })
      await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: refunds.map((r) => r.id) } } })
      await db.returnExpectation.deleteMany({ where: { orderId: { in: ids } } })
      await db.salesOrderLine.updateMany({ where: { orderId: { in: ids } }, data: { exchangeForRefundId: null } })
      await db.salesOrderRefundLine.deleteMany({ where: { refundId: { in: refunds.map((r) => r.id) } } })
      await db.salesOrderRefund.deleteMany({ where: { orderId: { in: ids } } })
      await db.user.deleteMany({ where: { id: STAFF } })
    })
  }
  /** The order saved as the edit form sends it after opening it, delivered to `country`. */
  async function edited(orderId: string, country: string, extra: Record<string, unknown> = {}, options?: { acknowledgeShopDesync: boolean }) {
    const { updateSalesOrder } = await import('@/app/actions/sales')
    const stored = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { lines: { orderBy: { id: 'asc' } } } })
    const to = { ...(stored.shippingAddress as Record<string, string>), country }
    return updateSalesOrder(orderId, {
      customerName: stored.customerName!, customerEmail: stored.customerEmail!, currency: stored.currency, shipFromWarehouseId: stored.shipFromWarehouseId!,
      billingAddress: to, shippingAddress: to, taxRateName: stored.taxRateName ?? undefined, taxRateValue: Number(stored.taxRatePercent ?? 0), pricesIncludeVat: false,
      shippingForeign: Number(stored.shippingForeign), shippingService: stored.shippingService ?? undefined, isDraft: false,
      lines: stored.lines.map((l) => ({ orderLineId: l.id, productId: l.productId!, sku: l.sku!, description: l.description, qty: Number(l.qty), unitPriceForeign: Number(l.unitPriceForeign), taxRateId: l.taxRateId })),
      ...extra,
    } as never, stored.updatedAt.toISOString(), options)
  }
  /** One unit of the first line returned and the same product sent in its place. */
  async function exchanged(order: Ordered) {
    const { createRefund } = await import('@/app/actions/sales')
    const line = order.lines[0]!
    const back = [{ lineId: line.id, productId: line.productId, description: line.description, qty: 1, totalForeign: Number(line.totalForeign) / Number(line.qty), totalBase: Number(line.totalBase) / Number(line.qty), lineKind: 'sale' as const }]
    return createRefund(order.id, back, 'swap', undefined, { exchange: { lines: [{ productId: line.productId!, qty: 1, unitPriceForeign: Number(line.unitPriceForeign), taxRateId: line.taxRateId }] } })
  }
  /** Everything an edit or an exchange writes. */
  async function written(orderId: string) {
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { lines: { orderBy: { id: 'asc' } }, refunds: true, allocations: { orderBy: { id: 'asc' } } } })
    return JSON.stringify({ order, rows: await db.accountingSyncLog.count({ where: { referenceId: orderId } }) })
  }
  const updates = (orderId: string) => db.accountingSyncLog.count({ where: { referenceId: orderId, type: 'SALES_INVOICE_UPDATE' } })
  const moveTo = (orderId: string, country: string) => db.salesOrder.update({ where: { id: orderId }, data: { shippingAddress: address(country), billingAddress: address(country) } })

  // Every route a webshop order is sold on: where it was sold to, somewhere the invoice still holds, and somewhere it does not.
  const routes: Array<[string, Spec, string | null, string]> = [
    ['IOSS', { country: 'DE' }, null, 'FR'],
    ['VOEC', { country: 'NO' }, null, 'SE'],
    ['DDP', { country: 'DE', items: [{ price: '200.00' }] }, null, 'US'],
    ['an EU business sale', { country: 'DE', ...business('DE123456789') }, 'FR', 'US'],
    ['a domestic sale', { country: 'GB' }, 'IM', 'DE'],
    ['an export moved into the EU', { country: 'CH' }, 'CA', 'DE'],
    ['an export moved into the UK', { country: 'CH' }, null, 'GB'],
  ]

  await t.test('the invoice of a webshop order is not updated for a delivery country it was not sold for', async (t) => {
    await staffAtWork(t)
    for (const [name, spec, held, refusedCountry] of routes) {
      const { order } = await posted(spec)
      await moveTo(order.id, refusedCountry)
      await assert.rejects(updated(order), (error: Error) => error.name === 'SalesInvoiceTreatmentRefusedError' && /Set the delivery country back to /.test(error.message), name)
      assert.equal(await updates(order.id), 0, name)
      await moveTo(order.id, held ?? spec.country)
      const { rows } = await updated(order)
      assert.equal(rows.length, 1, name)
    }
  })

  await t.test('an edit that changes the delivery country of a webshop order is refused and writes nothing', async (t) => {
    await staffAtWork(t)
    const tried: string[] = []
    const stopped: string[] = []
    for (const [name, spec, , refusedCountry] of routes) {
      const { order } = await posted(spec)
      const before = await written(order.id)
      // A landed-cost fee line stops any edit of a confirmed order, whatever it changes: the update of such an order is asked for above.
      if (order.lines.some((line) => line.wclcFeeKind !== null)) {
        stopped.push(name)
        for (const country of [refusedCountry, spec.country]) {
          const result = await edited(order.id, country)
          assert.equal(result.success, false, name)
          assert.match(String(result.error), /fee lines/, `${name}: ${result.error}`)
          assert.equal(await written(order.id), before, name)
        }
        continue
      }
      tried.push(name)
      // As the form sends it: with the line's rate, and without one, where the new country's rate would change the total of a paid order.
      for (const lines of [undefined, order.lines.map((l) => ({ orderLineId: l.id, productId: l.productId!, sku: l.sku!, description: l.description, qty: Number(l.qty), unitPriceForeign: Number(l.unitPriceForeign) }))]) {
        const moved = await edited(order.id, refusedCountry, lines ? { lines, taxRateName: undefined, taxRateValue: undefined } : {})
        assert.equal(moved.success, false, name)
        assert.match(String(moved.error), /^The edit was refused, so nothing was changed: .*Set the delivery country back to /, `${name} ${lines ? 'without rates' : ''}: ${moved.error}`)
        assert.equal(await written(order.id), before, name)
      }
      // The same edit, the country left as it was.
      const kept = await edited(order.id, spec.country, { notes: 'ring the bell' })
      assert.equal(kept.success, true, `${name}: ${kept.error}`)
      assert.equal(await updates(order.id), 1, name)
    }
    assert.deepEqual([tried, stopped], [['VOEC', 'an EU business sale', 'a domestic sale', 'an export moved into the EU', 'an export moved into the UK'], ['IOSS', 'DDP']])
  })

  await t.test('an exchange on a scheme order with a posted invoice is not offered and records nothing', async (t) => {
    await staffAtWork(t)
    const { order } = await posted({ country: 'NO' })
    const { getReturnExchangeOffer } = await import('@/app/actions/sales')
    const offer = await getReturnExchangeOffer(order.id)
    assert.equal(offer.offered, false)
    assert.match(String(offer.blockedReason), /sold under an EU VAT scheme.*raise a new order/)
    const before = await written(order.id)
    const refusedExchange = await exchanged(order)
    assert.equal(refusedExchange.success, false)
    assert.match(String(refusedExchange.error), /sold under an EU VAT scheme.*raise a new order/)
    assert.equal(await written(order.id), before)
    // An order of the importer's is judged as before: its edit keeps the VAT or is refused.
    await db.shoppingOrderLink.create({ data: { orderId: order.id, connector: 'woocommerce', externalOrderId: `x-${order.id}` } })
    try {
      assert.doesNotMatch(String((await getReturnExchangeOffer(order.id)).blockedReason), /EU VAT scheme/)
    } finally {
      await db.shoppingOrderLink.deleteMany({ where: { orderId: order.id } })
    }
  })

  const invoiceRows = (orderId: string, data: { status?: 'FAILED'; attemptedInvoiceNumber?: string }) => db.accountingSyncLog.updateMany({ where: { referenceId: orderId, type: 'SALES_INVOICE' }, data })

  await t.test('editing the addresses of a webshop order to another country warns that its invoice will be refused', async (t) => {
    await staffAtWork(t)
    const { updateSalesOrderAddressesAndNotes } = await import('@/app/actions/sales')
    const save = async (orderId: string, country: string) => {
      const { updatedAt } = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId } })
      const result = await updateSalesOrderAddressesAndNotes(orderId, { billingAddress: address(country), shippingAddress: address(country) }, updatedAt.toISOString())
      assert.equal(result.success, true, result.error)
      return result.warning
    }
    for (const [name, spec, held, refusedCountry] of routes) {
      const { order } = await ordered(spec)
      await invoiceRows(order.id, { status: 'FAILED' })
      // An IOSS or DDP order has fee lines, which the order form cannot hold: no edit and no exchange.
      const ways = name === 'IOSS' || name === 'DDP' ? '"Build again"' : 'edit, exchange or "Build again"'
      assert.match(String(await save(order.id, refusedCountry)), new RegExp(`(^|\\. )A later ${ways} of this order will be refused for this delivery country: .*Set the delivery country back to `), name)
      assert.equal(await save(order.id, held ?? spec.country), undefined, name)
    }
  })

  await t.test('the address warning names only the ways out that the order still offers', async (t) => {
    await staffAtWork(t)
    const { updateSalesOrderAddressesAndNotes } = await import('@/app/actions/sales')
    const warned = async (orderId: string, country: string) => {
      const { updatedAt } = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId } })
      const result = await updateSalesOrderAddressesAndNotes(orderId, { billingAddress: address(country), shippingAddress: address(country) }, updatedAt.toISOString())
      assert.equal(result.success, true, result.error)
      return String(result.warning)
    }
    const dispatched = async (orderId: string) => db.salesOrder.update({ where: { id: orderId }, data: { status: 'SHIPPED' } })
    const reasonAlone = /^This order was sold under VOEC for delivery to NO, and its delivery address now names SE\. Set the delivery country back to NO, or refund the order and place a new one for the other address\.$/
    // Said once, wherever a posting of the order still waits or has failed: the poster refuses it for the new country.
    const waiting = ' An invoice posting of this order that is still waiting or failed will be refused for this delivery country when it is sent.'
    const alone = new RegExp(reasonAlone.source.replace(/\$$/, '') + waiting.replace(/[.]/g, '\\.') + '$')
    // Dispatched with its invoice still to post: neither edit nor exchange, and no button to build a row that is still queued.
    const unposted = (await ordered({ country: 'NO' })).order
    await dispatched(unposted.id)
    assert.match(await warned(unposted.id, 'SE'), alone)
    // "Build again" is named where the invoice row offers it: it failed and nothing of it can be in Xero.
    await invoiceRows(unposted.id, { status: 'FAILED' })
    const rebuildable = await warned(unposted.id, 'SE')
    assert.match(rebuildable, /^A later "Build again" of this order will be refused for this delivery country: /)
    assert.ok(rebuildable.endsWith(waiting), rebuildable)
    // It may have been sent: no button.
    await invoiceRows(unposted.id, { attemptedInvoiceNumber: 'INV-MAYBE' })
    assert.match(await warned(unposted.id, 'SE'), alone)
    // Dispatched and posted: nothing updates the posted invoice, and the advice for one that could still be changed is not given.
    const done = (await posted({ country: 'NO' })).order
    await dispatched(done.id)
    assert.equal(await warned(done.id, 'SE'), 'This order was sold under VOEC for delivery to NO, and its delivery address now names SE. The posted invoice stays as it is: nothing on this order will update it.')
    // With an earlier update still waiting, something of this order would still reach the invoice, so that is not claimed.
    await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE_UPDATE', referenceType: 'SalesOrder', referenceId: done.id, status: 'PENDING', payload: {} } })
    assert.equal(await warned(done.id, 'SE'), `This order was sold under VOEC for delivery to NO, and its delivery address now names SE. The posted invoice stays as it is.${waiting}`)
    // Posted and not dispatched: the invoice is not built again.
    const open = (await posted({ country: 'NO' })).order
    assert.match(await warned(open.id, 'SE'), /^A later edit of this order will be refused for this delivery country: /)
    // A packed shipment holds an edit only until it is reopened, so the edit is still named.
    const { shipFromWarehouseId } = await db.salesOrder.findUniqueOrThrow({ where: { id: open.id } })
    const packed = await db.shipment.create({ data: { orderId: open.id, warehouseId: shipFromWarehouseId!, status: 'PACKED' } })
    try {
      assert.match(await warned(open.id, 'SE'), /^A later edit of this order will be refused for this delivery country: /)
    } finally {
      await db.shipment.delete({ where: { id: packed.id } })
    }
    // With exchanges switched off, none is named.
    await db.setting.update({ where: { key: 'return_exchange_enabled' }, data: { value: 'false' } })
    assert.match(await warned(open.id, 'SE'), /^A later edit of this order will be refused for this delivery country: /)
  })

  await t.test('a webshop order whose sold-for country cannot be read is warned at the address edit and told so in front of the paid total', async (t) => {
    await staffAtWork(t)
    const { updateSalesOrderAddressesAndNotes } = await import('@/app/actions/sales')
    const unreadable = /the country the order was sold for cannot be read, so its invoice cannot be built or updated\. Nothing on the order's screens can put this right/i
    const { order } = await posted({ country: 'GB' })
    await db.cartCheckout.updateMany({ where: { salesOrderId: order.id }, data: { frozenQuote: {} as never } })
    const { updatedAt } = await db.salesOrder.findUniqueOrThrow({ where: { id: order.id } })
    const saved = await updateSalesOrderAddressesAndNotes(order.id, { billingAddress: address('GB'), shippingAddress: address('GB') }, updatedAt.toISOString())
    assert.equal(saved.success, true, saved.error)
    assert.match(String(saved.warning), /^A later edit or exchange of this order will be refused: /)
    assert.match(String(saved.warning), unreadable)
    // An edit that changes the paid total is told the reason, not the paid total.
    const before = await written(order.id)
    const dearer = order.lines.map((l) => ({ orderLineId: l.id, productId: l.productId, sku: l.sku, description: l.description, qty: Number(l.qty) + 1, unitPriceForeign: Number(l.unitPriceForeign), taxRateId: l.taxRateId }))
    const refused = await edited(order.id, 'GB', { lines: dearer })
    assert.equal(refused.success, false)
    assert.match(String(refused.error), /^The edit was refused, so nothing was changed: /)
    assert.match(String(refused.error), unreadable)
    assert.equal(await written(order.id), before)
    // An order that is no stamped webshop order hears of the paid total, as before.
    await db.shoppingOrderLink.create({ data: { orderId: order.id, connector: 'woocommerce', externalOrderId: `u-${order.id}` } })
    try {
      const imported = await edited(order.id, 'GB', { lines: dearer }, { acknowledgeShopDesync: true })
      assert.equal(imported.success, false)
      assert.match(String(imported.error), /^A payment or store credit is recorded on this order, so an edit must leave its total \(\d+\.\d\d GBP\) and currency unchanged; this one would make it \d+\.\d\d GBP\. Nothing was changed\.$/)
    } finally {
      await db.shoppingOrderLink.deleteMany({ where: { orderId: order.id } })
    }
  })

  await t.test('an exchange on a webshop order whose delivery country was changed since is refused and records nothing', async (t) => {
    await staffAtWork(t)
    // The exchange's credit note needs the home rate's own accounting code.
    const [gb] = shop.made.rates
    const code = (await db.taxRate.findUniqueOrThrow({ where: { id: gb! } })).accountingTaxType
    await db.taxRate.update({ where: { id: gb! }, data: { accountingTaxType: 'OUTPUT2' } })
    t.after(() => db.taxRate.update({ where: { id: gb! }, data: { accountingTaxType: code } }))
    const { order } = await posted({ country: 'GB' })
    await moveTo(order.id, 'DE')
    const before = await written(order.id)
    const refusedExchange = await exchanged(order)
    assert.equal(refusedExchange.success, false)
    assert.match(String(refusedExchange.error), /sold for delivery to GB.*Set the delivery country back to GB/)
    assert.equal(await written(order.id), before)
    await moveTo(order.id, 'GB')
    const kept = await exchanged(order)
    assert.equal(kept.success, true, kept.error)
    assert.equal(await updates(order.id), 1)
  })

  await t.test('a refused edit or exchange of a webshop order is told as a refusal, with the way out', async (t) => {
    await staffAtWork(t)
    const edit = /^The edit was refused, so nothing was changed: /
    const newOrder = /\. Refund what is returned and put the new items on a new order\.$/
    const told = async (result: Promise<{ success: boolean; error?: string }>, start: RegExp, ...rest: RegExp[]) => {
      const { success, error } = await result
      assert.equal(success, false)
      for (const pattern of [start, ...rest]) assert.match(String(error), pattern)
      assert.doesNotMatch(String(error), /out of step|needs its EU VAT treatment|Nothing was saved/)
    }
    const { order } = await posted({ country: 'NO' })

    // Another country: the reason carries its own way out, said once.
    await told(edited(order.id, 'SE'), edit, /this order was sold under VOEC for delivery to NO/, /for the other address\.$/)

    // A setting that went: put it right.
    const key = 'xero_eu_vat_ioss_account'
    await db.setting.update({ where: { key }, data: { value: '' } })
    try {
      await told(edited(order.id, 'NO'), edit, /account is not set under Integrations, Xero, Accounts/, /\. Put that right, then try again\.$/)
    } finally {
      await db.setting.update({ where: { key }, data: { value: '820' } })
    }
    await db.setting.update({ where: { key }, data: { value: '999' } })
    try {
      await told(edited(order.id, 'NO'), edit, /Set the account setting back to 820, then try again\.$/)
    } finally {
      await db.setting.update({ where: { key }, data: { value: '820' } })
    }

    // An exchange is not taken at all once the invoice of a scheme order is posted.
    await told(exchanged(order), /^An exchange cannot be recorded on this order\. /, /sold under an EU VAT scheme/, /raise a new order for the replacement\.$/)

    // An edit that changes it, on an order that is not paid, so that its total may change.
    await db.payment.deleteMany({ where: { orderId: order.id } })
    await db.salesOrder.update({ where: { id: order.id }, data: { paidAt: null, unregisteredPaidAt: null, status: 'PENDING_PAYMENT' } })
    const dearer = order.lines.map((l) => ({ orderLineId: l.id, productId: l.productId, sku: l.sku, description: l.description, qty: Number(l.qty) + 1, unitPriceForeign: Number(l.unitPriceForeign), taxRateId: l.taxRateId }))
    await told(edited(order.id, 'NO', { lines: dearer }), edit, /the VAT collected was /, newOrder)
    assert.equal(await updates(order.id), 0)
  })

  /** "Build again", as pressed on the order's invoice row once it has failed. */
  async function builtAgain(orderId: string) {
    const { rebuildOrderInvoice } = await import('@/lib/domain/sales/invoice-rebuild')
    const [queued] = await invoices(orderId)
    const failed = await db.accountingSyncLog.update({ where: { id: queued!.id }, data: { status: 'FAILED' }, select: { id: true, attemptRevision: true } })
    return rebuildOrderInvoice({ orderId, clicked: { syncLogId: failed.id, attemptRevision: failed.attemptRevision }, userId: null })
  }

  await t.test('Build again of an erased order builds it as sold: its addresses are gone', async () => {
    const { eraseOrderPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
    for (const [name, country, route] of [['domestic', 'GB', undefined], ['export', 'CH', undefined], ['scheme', 'NO', 'scheme']] as const) {
      const { order, payload } = await ordered({ country })
      await db.accountingSyncLog.updateMany({ where: { referenceId: order.id, type: 'SALES_INVOICE' }, data: { status: 'FAILED' } })
      const erased = await eraseOrderPersonalData(order.id, { trigger: 'ON_REQUEST', userId: null })
      assert.ok(erased.success, `${name}: ${JSON.stringify(erased)}`)
      const result = await builtAgain(order.id)
      assert.ok(result.ok, `${name}: ${JSON.stringify(result)}`)
      const again = (await db.accountingSyncLog.findUniqueOrThrow({ where: { id: result.syncLogId } })).payload as unknown as Payload
      assert.deepEqual([again._euVatTreatment?.route, again.lines.map((l) => l.taxType)], [route, payload.lines.map((l) => l.taxType)], name)
      assert.equal(payload._euVatTreatment?.route, route, name)
    }
  })

  await t.test('Build again of a delivered order moved earlier is refused: its address can no longer be edited', async () => {
    const { order } = await ordered({ country: 'GB' })
    await moveTo(order.id, 'DE')
    await db.salesOrder.update({ where: { id: order.id }, data: { status: 'DELIVERED' } })
    const result = await builtAgain(order.id)
    assert.ok(!result.ok)
    assert.match(result.error, /sold for delivery to GB, and its delivery address now names DE\. The address of a delivered order can no longer be edited, so the invoice has to be entered by hand in the accounting system/)
    assert.doesNotMatch(result.error, /Set the delivery country back/)
  })

  /** The order's invoice rows taken away and asked for again, with a shopping link of the order as given. */
  async function requeuedWithLink(orderId: string, handLinked: boolean) {
    const { queueSalesInvoiceForOrder } = await import('@/lib/domain/sales/sales-invoice-queue')
    const link = await db.shoppingOrderLink.create({ data: { orderId, connector: 'woocommerce', externalOrderId: `x-${orderId}`, handLinked } })
    try {
      await db.accountingSyncLog.deleteMany({ where: { referenceId: orderId, type: 'SALES_INVOICE' } })
      policyReads.length = 0
      await queueSalesInvoiceForOrder(orderId)
      const queued = await invoices(orderId)
      assert.equal(queued.length, 1)
      return queued[0]!.payload as unknown as Payload
    } finally {
      await db.shoppingOrderLink.delete({ where: { id: link.id } })
    }
  }

  await t.test('a stamped order with an imported link is left to the importer; one joined by hand is treated', async () => {
    const { order } = await ordered({ country: 'DE' })
    const imported = await requeuedWithLink(order.id, false)
    assert.equal(imported._euVatTreatment, undefined)
    assert.deepEqual(imported.lines.filter((l) => l.noTaxKind !== undefined), [])
    assert.deepEqual(policyReads, [])
    const byHand = await requeuedWithLink(order.id, true)
    assert.equal(byHand._euVatTreatment?.route, 'scheme')
    treatedOn(byHand, order, 'ZERORATEDOUTPUT')
  })

  await t.test('the regime settings are read only for a treated invoice, once, through the transaction that makes the order', async () => {
    for (const [spec, reads] of [[{ country: 'GB' }, []], [{ country: 'DE' }, [true]], [{ country: 'DE', ...business('DE123456789') }, [true]]] as const) {
      const checkout = await paid(spec as Spec)
      policyReads.length = 0
      const result = await completeCheckout(checkout.id, new Date(), { provider: checkout.provider })
      assert.ok(result.ok, JSON.stringify(result))
      assert.deepEqual(policyReads, reads, JSON.stringify(spec))
    }
  })

  await t.test('a coupon basket across a border is treated and totals its order', async () => {
    const { order, payload } = await ordered({ country: 'DE', items: [{ price: '33.33', quantity: 3 }], patch: { codes: ['TEN'] }, deps: { coupons: [couponFact(0, 'percent', '10')] } })
    assert.ok(Number(order.discountAmount ?? 0) > 0 || order.lines.some((l) => Number(l.couponDiscountAmount ?? 0) > 0), 'the coupon took something off')
    assert.equal(payload._euVatTreatment?.regime, 'IOSS')
    treatedOn(payload, order, 'ZERORATEDOUTPUT')
    await postable(payload)
  })

  // A credit note of cards alone has no line on a scheme type. On an order with goods too its marker names none, which the poster accepts only under narrow
  // conditions; an order of nothing but cards has no scheme VAT, so it is not stamped with a regime and its credit note carries no marker at all.
  await t.test('a credit note of gift cards alone, from a webshop order with or without goods, passes the poster', async (t) => {
    const was = await db.setting.findUnique({ where: { key: 'xero_sync_credit_note' } })
    await db.setting.upsert({ where: { key: 'xero_sync_credit_note' }, create: { key: 'xero_sync_credit_note', value: 'draft' }, update: { value: 'draft' } })
    t.after(async () => {
      if (was) await db.setting.update({ where: { key: was.key }, data: { value: was.value } })
      else await db.setting.deleteMany({ where: { key: 'xero_sync_credit_note' } })
      const refunds = await db.salesOrderRefund.findMany({ where: { orderId: { in: await world.orderIds() } }, select: { id: true } })
      const ids = refunds.map((r) => r.id)
      await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: ids } } })
      await db.salesOrderRefundLine.deleteMany({ where: { refundId: { in: ids } } })
      await db.salesOrderRefund.deleteMany({ where: { id: { in: ids } } })
    })
    const { createRefund } = await import('@/app/actions/sales')
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    for (const [country, price, goods] of [['DE', '25.00', false], ['DE', '200.00', false], ['NO', '25.00', false], ['DE', '10.00', true], ['DE', '200.00', true], ['NO', '10.00', true]] as const) {
      for (const which of ['part', 'whole', 'amount'] as const) {
        // An amount with no order line is a card's only where every line of the order is one.
        if (goods && which === 'amount') continue
        const name = `${country} ${price} ${goods ? 'with goods, ' : ''}${which}`
        const card = { price: goods ? '25.00' : price, product: { taxCategory: 'ZERO', giftCard: true }, virtual: true, quantity: 2 }
        const { order, products } = await ordered({ country, items: goods ? [{ price }, card] : [card] })
        if (!goods) assert.equal(order.lines.length, 1, name)
        const line = order.lines.find((l) => l.productId === products.at(-1)!.id)!
        const share = which === 'whole' ? 1 : 0.5
        const total = which === 'amount' ? 10 : Number(line.totalForeign) * share
        const base = which === 'amount' ? 10 : Number(line.totalBase) * share
        const result = await createRefund(order.id, [which === 'amount'
          ? { lineId: null, productId: null, description: 'Amount refund', qty: 0, totalForeign: total, totalBase: base, lineKind: 'sale' as const }
          : { lineId: line.id, productId: line.productId, description: line.description, qty: Number(line.qty) * share, totalForeign: total, totalBase: base, lineKind: 'sale' as const },
        ], name, undefined, { internalBypassToken: INTERNAL_ACTION_BYPASS })
        assert.ok(result.success, `${name}: ${result.error}`)
        const refund = await db.salesOrderRefund.findFirstOrThrow({ where: { orderId: order.id } })
        const queued = await db.accountingSyncLog.findMany({ where: { referenceId: refund.id, type: 'CREDIT_NOTE' } })
        assert.deepEqual(queued.map((r) => [r.status, r.errorMessage]), [['PENDING', null]], name)
        const note = queued[0]!.payload as unknown as Payload & { _euVatTreatment?: { document: string; route: string; schemePostingTaxType: string | null } }
        assert.deepEqual([note._euVatTreatment?.document, note._euVatTreatment?.route, note._euVatTreatment?.schemePostingTaxType], goods ? ['credit-note', 'scheme', null] : [undefined, undefined, undefined], name)
        assert.deepEqual(note.lines.map((l) => [l.taxType, l.noTaxKind]), [['NONE', 'gift-card-no-tax']], name)
        assert.equal(await euCreditNoteSchemePostingRefusal(note), null, name)
        assert.deepEqual(await finalSchemeAndPolicyCheck(note, 'create')({} as never), { ok: true }, name)
      }
    }
  })

  await t.test('a gift card on an EU business order is given no VAT rate', async () => {
    const { order, products } = await ordered({ country: 'DE', ...business('DE123456789'), items: [{}, { price: '25.00', product: { taxCategory: 'ZERO', giftCard: true }, virtual: true }] })
    assert.equal(order.lines.find((l) => l.productId === products[1]!.id)!.taxRateId, null)
  })

  await t.test('an order discount added by staff refuses their part refund that includes the gift card, and records nothing', async (t) => {
    await staffAtWork(t)
    const { order, products } = await ordered({ country: 'GB', items: [{}, { price: '25.00', product: { taxCategory: 'ZERO', giftCard: true }, virtual: true }] })
    // What saving the order with a discount in the edit form leaves on it.
    await db.salesOrder.update({ where: { id: order.id }, data: { discountAmount: '1.00' } })
    const card = order.lines.find((l) => l.productId === products[1]!.id)!
    const { createRefund } = await import('@/app/actions/sales')
    const result = await createRefund(order.id, [{ lineId: card.id, productId: card.productId, description: card.description, qty: Number(card.qty), totalForeign: Number(card.totalForeign), totalBase: Number(card.totalBase), lineKind: 'sale' as const }], 'card back')
    assert.equal(result.success, false)
    assert.match(String(result.error), /This order has a discount over the whole order, and IMS cannot tell how much of it belongs to the gift card, so a part refund that includes the gift card cannot be worked out and no refund was created\. Raise this credit note by hand in the accounting system \(the gift card on No VAT\)/)
    assert.equal(await db.salesOrderRefund.count({ where: { orderId: order.id } }), 0)
  })

  await t.test('a refund of a cancelled webshop order is refused and nothing is saved', async () => {
    const { order } = await ordered({ country: 'GB' })
    assert.equal(await db.shoppingOrderLink.count({ where: { orderId: order.id } }), 0)
    await db.salesOrder.update({ where: { id: order.id }, data: { status: 'CANCELLED' } })
    const line = order.lines[0]!
    const lines = [{ lineId: line.id, productId: line.productId, description: line.description, qty: Number(line.qty), totalForeign: Number(line.totalForeign), totalBase: Number(line.totalBase), lineKind: 'sale' as const }]
    const { createRefund } = await import('@/app/actions/sales')
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    const { CANCELLED_ORDER_REFUND_REFUSAL, CANCELLED_ORDER_NO_INVOICE_REFUSAL } = await import('@/lib/domain/sales/cancelled-order-refund')
    /** What a refund would write besides its own rows: a credit note number drawn, an accounting row, a payment. */
    const elsewhere = async () => ({
      numbers: await db.$queryRaw`SELECT counter FROM document_number_sequences WHERE document_type = 'credit_note'`,
      accounting: await db.accountingSyncLog.count(),
      payments: await db.payment.count({ where: { orderId: order.id } }),
    })
    const before = await elsewhere()
    // As staff refund it, as an internal caller does, and naming a held refund without the shop's refund id.
    for (const options of [undefined, { internalBypassToken: INTERNAL_ACTION_BYPASS }, { recordOnCancelledOrder: { parkId: 'none' } }]) {
      const result = await createRefund(order.id, lines, 'back', undefined, options)
      assert.deepEqual([result.success, result.error], [false, CANCELLED_ORDER_REFUND_REFUSAL])
    }
    // The one way such a refund is recorded needs an internal caller, a shop refund id and a posted invoice: an internal caller with the first two is told about the
    // third, and a caller from outside may not send a shop refund id at all.
    const held = { externalRefundId: 990_001, recordOnCancelledOrder: { parkId: 'none' } }
    const internal = await createRefund(order.id, lines, 'back', undefined, { internalBypassToken: INTERNAL_ACTION_BYPASS, ...held })
    assert.deepEqual([internal.success, internal.error], [false, CANCELLED_ORDER_NO_INVOICE_REFUSAL])
    const outside = await createRefund(order.id, lines, 'back', undefined, held)
    assert.equal(outside.success, false)
    assert.match(String(outside.error), /may only be set by internal sync callers/)
    assert.deepEqual(await elsewhere(), before)
    assert.equal(await db.salesOrderRefund.count({ where: { orderId: order.id } }), 0)
    assert.equal(await db.salesOrderRefundLine.count({ where: { salesOrderLineId: line.id } }), 0)
    assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: order.id } })).refundStatus, 'NONE')
  })

  await t.test('the poster refuses a webshop invoice whose regime settings changed, and offers no re-import', async () => {
    const { holdInvoiceOnRegimePolicyChange } = await import('@/lib/connectors/woocommerce/sync/regime-policy-hold')
    const { order, payload } = await ordered({ country: 'DE' })
    const [queued] = await invoices(order.id)
    const ask = () => holdInvoiceOnRegimePolicyChange({
      attempt: { id: queued!.id, attemptRevision: 1 }, held: { heldFrom: () => new Date() }, referenceType: 'SalesOrder', referenceId: order.id, payload: payload as unknown as Record<string, unknown>,
    } as never)
    const mode = 'eu_vat_regime_mode'
    const was = await db.setting.findUnique({ where: { key: mode } })
    const other = was?.value === 'compute' ? 'adopt' : 'compute'
    await db.setting.upsert({ where: { key: mode }, create: { key: mode, value: other }, update: { value: other } })
    const link = await db.shoppingOrderLink.create({ data: { orderId: order.id, connector: 'woocommerce', externalOrderId: `x-${order.id}`, handLinked: true } })
    try {
      assert.equal((await ask()).kind, 'refuse', 'joined by hand')
      await db.shoppingOrderLink.delete({ where: { id: link.id } })
      assert.equal((await ask()).kind, 'refuse', 'no link at all')
      assert.equal((await invoices(order.id))[0]!.status, queued!.status, 'the row is left as it was')
    } finally {
      await db.shoppingOrderLink.deleteMany({ where: { id: link.id } })
      if (was) await db.setting.update({ where: { key: mode }, data: { value: was.value } })
      else await db.setting.deleteMany({ where: { key: mode } })
    }
    await db.setting.update({ where: { key: 'xero_eu_fee_account' }, data: { value: '999' } })
    try {
      const out = await ask()
      assert.deepEqual([out.kind, out.kind === 'account_changed' && out.madeHere], ['account_changed', true])
    } finally {
      await db.setting.update({ where: { key: 'xero_eu_fee_account' }, data: { value: '232' } })
    }
  })

  await t.test('a create that lost its treatment names Build again for a webshop order, and posting by hand for an imported one', async () => {
    const { order, payload } = await ordered({ country: 'DE' })
    const unmarked = { ...(payload as unknown as Record<string, unknown>) }
    delete unmarked._euVatTreatment
    const ask = () => missingSchemeTreatmentRefusal(db, { orderId: order.id, payload: unmarked, kind: 'create' })
    const head = /NOTHING WAS SENT\. Sales invoice \S+ was refused: the order was sold under an EU VAT treatment, but this invoice does not carry it and would book the VAT as ordinary VAT\. /
    const webshop = (await ask())!
    assert.match(webshop, head)
    assert.match(webshop, /Once this row shows Failed, use Build again on it to build the invoice from the order; or, where the row does not offer it, post the invoice by hand in Xero and record it on this row with the settle action on \/sync\./)
    // And the row does offer it once it shows Failed after such a refusal.
    const { invoiceRebuildRefusal } = await import('@/lib/domain/sales/invoice-rebuild-rule')
    const [queued] = await invoices(order.id)
    await db.accountingSyncLog.update({ where: { id: queued!.id }, data: { status: 'FAILED' } })
    const rows = await invoices(order.id)
    const stored = await db.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: { shoppingLinks: { select: { connector: true, handLinked: true } } } })
    assert.equal(invoiceRebuildRefusal(stored, rows, { syncLogId: rows[0]!.id, attemptRevision: rows[0]!.attemptRevision }), null)
    const link = await db.shoppingOrderLink.create({ data: { orderId: order.id, connector: 'woocommerce', externalOrderId: `m4-${order.id}` } })
    try {
      const imported = (await ask())!
      assert.match(imported, head)
      assert.match(imported, /VAT as ordinary VAT\. Post the invoice by hand in Xero, then record it on this row with the settle action on \/sync\./)
      assert.doesNotMatch(imported, /Build again/)
    } finally {
      await db.shoppingOrderLink.delete({ where: { id: link.id } })
    }
  })

  await t.test('an update whose invoice date cannot be read is treated all the same', async (t) => {
    const was = await db.setting.findUnique({ where: { key: 'xero_sync_sales_invoice_update' } })
    await db.setting.upsert({ where: { key: 'xero_sync_sales_invoice_update' }, create: { key: 'xero_sync_sales_invoice_update', value: 'submitted' }, update: { value: 'submitted' } })
    // The write hold enforced, with Xeroom still the writer of invoice updates: the update is only recorded, so an unreadable date does not refuse it.
    const { PRODUCER_HOLD_ENFORCED_ENV, PRODUCER_CUTOFF_ENV } = await import('@/lib/security/producer-disposition-constants')
    const { OUTBOUND_GRANT_ENV } = await import('@/lib/security/outbound-write-hold-constants')
    const held = { [PRODUCER_HOLD_ENFORCED_ENV]: 'xero', [OUTBOUND_GRANT_ENV.xero]: 'tenant-1', [PRODUCER_CUTOFF_ENV.xero]: '2026-01-01T00:00:00Z' }
    const env = Object.keys(held).map((key) => [key, process.env[key]] as const)
    Object.assign(process.env, held)
    t.after(async () => {
      for (const [key, value] of env) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      if (was) await db.setting.update({ where: { key: was.key }, data: { value: was.value } })
      else await db.setting.deleteMany({ where: { key: 'xero_sync_sales_invoice_update' } })
    })
    const { order, payload } = await posted({ country: 'DE' })
    const [created] = await invoices(order.id)
    const { date: _date, ...undated } = created!.payload as Record<string, unknown>
    void _date
    await db.accountingSyncLog.update({ where: { id: created!.id }, data: { payload: undated as never } })
    await db.salesOrder.update({ where: { id: order.id }, data: { externalCreatedAt: null, invoicedAt: null } })
    const { rows } = await updated(order)
    assert.equal(rows.length, 1, 'recorded as a shadow')
    const update = rows[0]!.payload as unknown as Payload
    assert.deepEqual([rows[0]!.status, update.dateUnknown, update._euVatTreatment?.route], ['CANCELLED', true, payload._euVatTreatment?.route])
    treatedOn(update, order, 'ZERORATEDOUTPUT')
  })

})
