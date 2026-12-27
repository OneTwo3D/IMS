import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { crossBorderShop, EORI, SHOP_IOSS_NUMBER } from '../helpers/cart-cross-border-world'

/**
 * A SALE ACROSS A BORDER, one case for each treatment, from a basket to the queued invoice, against a real database: the checkout starts, the order
 * totals what was quoted, it carries its scheme, delivery term and identifiers, and one treated invoice is queued for the same amount to the penny.
 * The further cases (a kit, a coupon, a refund) are in cart-cross-border-goods.test.ts. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-cross-border-end-to-end.test.ts would have been skipped')
}
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

test('a webshop sale across a border, from basket to queued invoice', { skip }, async (t) => {
  const s = await crossBorderShop()
  t.after(s.cleanUp)
  type Sold = Awaited<ReturnType<typeof s.sold>>

  /** What every treatment is held to. */
  function check(sale: Sold, expected: {
    scheme: string; terms: string | null; regime: string | null; deliveryTerm: string | null; iossNumber: string | null
    eori: string | null; fees: string[]; route: string
  }) {
    const { quoted, order, payload } = sale
    assert.deepEqual([quoted.treatment!.scheme, quoted.treatment!.deliveryTerms], [expected.scheme, expected.terms])
    s.totalsAgree(sale)
    assert.ok(order.euVatRegimeStampedAt, 'the order is stamped')
    assert.deepEqual(
      [order.euVatRegime, order.deliveryTerm, order.iossNumber, order.customerEori, order.customerVatNumber],
      [expected.regime, expected.deliveryTerm, expected.iossNumber, expected.eori, null],
    )
    assert.deepEqual(s.feeKinds(order), expected.fees)
    assert.equal(payload._euVatTreatment?.route, expected.route)
    assert.equal(payload._euVatTreatment?.regime, expected.regime)
    // All the VAT on one line, on the account of the scheme: 820 for IOSS and VOEC, 821 for duty paid. No such line outside a scheme.
    const vatAccount = expected.regime === 'DDP' ? '821' : expected.regime === null ? null : '820'
    assert.deepEqual(
      sale.document.lines.filter((line) => line.AccountCode === '820' || line.AccountCode === '821').map((line) => [line.AccountCode, line.Quantity, line.UnitAmount.toFixed(2)]),
      vatAccount === null ? [] : [[vatAccount, 1, quoted.totals.taxTotal]],
    )
  }

  await t.test('eu_ioss: a private buyer in Germany, 100.00 EUR of goods under two HS codes', async () => {
    const sale = await s.sold({ currency: 'EUR', country: 'DE', items: [{ price: '40.00', hsCode: '847790' }, { price: '40.00', hsCode: '392690' }] })
    assert.equal(sale.quoted.totals.goodsNet, '100.00')
    // By hand: goods 100.00, shipping 3.95 (the stand-in names no currency, so its price is already in the basket's), duty 2 x 3.00, handling
    // 2 x 2.00: 113.95 net; 20% VAT is 22.79.
    assert.deepEqual([sale.quoted.totals.grandTotal, sale.quoted.totals.taxTotal], ['136.74', '22.79'])
    check(sale, { scheme: 'eu_ioss', terms: 'DDP', regime: 'IOSS', deliveryTerm: 'IOSS_DDP', iossNumber: SHOP_IOSS_NUMBER, eori: null, fees: ['duty_flat', 'uhf'], route: 'scheme' })
  })

  await t.test('eu_ddp: a private buyer in Germany, 200.00 EUR of goods with a duty quote', async () => {
    const asked = s.dutyAsked.length
    const sale = await s.sold({ currency: 'EUR', country: 'DE', items: [{ price: '160.00' }] })
    assert.equal(sale.quoted.totals.goodsNet, '200.00')
    assert.ok(s.dutyAsked.length > asked && s.dutyAsked.every((request) => request.importCountry !== 'GB'))
    check(sale, { scheme: 'eu_ddp', terms: 'DDP', regime: 'DDP', deliveryTerm: 'DDP', iossNumber: null, eori: null, fees: ['duty_fee'], route: 'scheme' })
  })

  await t.test('eu_business: a business in France with a valid EORI', async () => {
    const sale = await s.sold({ currency: 'EUR', country: 'FR', business: true, items: [{ price: '40.00' }, { price: '13.73', quantity: 3 }] })
    assert.equal(sale.quoted.totals.taxTotal, '0.00')
    check(sale, { scheme: 'eu_business', terms: 'DDU', regime: null, deliveryTerm: null, iossNumber: null, eori: EORI, fees: [], route: 'b2b_zero_rate' })
  })

  await t.test('voec: a buyer in Norway, 1000 NOK', async () => {
    const sale = await s.sold({ currency: 'NOK', country: 'NO', items: [{ price: '80.00' }] })
    assert.equal(sale.quoted.totals.goodsNet, '1000.00')
    check(sale, { scheme: 'voec', terms: 'DDP', regime: 'VOEC', deliveryTerm: null, iossNumber: null, eori: null, fees: [], route: 'scheme' })
  })

  await t.test('export delivered duty paid: a buyer in the United States with a duty quote', async () => {
    const asked = s.dutyAsked.length
    const sale = await s.sold({ currency: 'USD', country: 'US', items: [{ price: '40.00' }, { price: '13.73', quantity: 3 }] })
    assert.equal(s.dutyAsked.at(-1)!.importCountry, 'US')
    assert.ok(s.dutyAsked.length > asked)
    assert.equal(sale.quoted.totals.taxTotal, '0.00')
    check(sale, { scheme: 'export', terms: 'DDP', regime: null, deliveryTerm: 'DDP', iossNumber: null, eori: null, fees: ['duty_fee'], route: 'none' })
  })
})
