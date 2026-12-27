import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { crossBorderShop, SHOP_IOSS_NUMBER } from '../helpers/cart-cross-border-world'

/**
 * A SALE ACROSS A BORDER of the goods and discounts that make its figures awkward: a kit, a coupon, a currency that is neither pounds nor euros, and a
 * partial refund afterwards. The exchange rates have four places, so that a figure rounded twice would show. In every case the queued invoice totals the
 * quote's `grandTotal` to the penny. The five treatments themselves are in cart-cross-border-end-to-end.test.ts. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-cross-border-goods.test.ts would have been skipped')
}
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

test('a webshop sale across a border of awkward goods and figures', { skip }, async (t) => {
  const s = await crossBorderShop({ EUR: '1.1737', NOK: '13.4567', USD: '1.2713' })
  t.after(s.cleanUp)

  await t.test('a kit: an IOSS basket of three kits and a part', async () => {
    const sale = await s.sold({ currency: 'EUR', country: 'DE', items: [{ price: '13.33', quantity: 3, kit: true, hsCode: '847790' }, { price: '7.77', hsCode: '392690' }] })
    assert.equal(sale.order.euVatRegime, 'IOSS')
    assert.equal(sale.order.iossNumber, SHOP_IOSS_NUMBER)
    assert.ok(sale.order.lines.some((line) => Number(line.qty) === 3 && line.wclcFeeKind === null))
    s.totalsAgree(sale)
  })

  for (const [name, spec, treatment] of [
    ['IOSS', { currency: 'EUR', country: 'DE', items: [{ price: '33.33', quantity: 3 }, { price: '0.99', quantity: 7 }] }, ['eu_ioss', 'DDP']],
    ['EU duty paid', { currency: 'EUR', country: 'DE', items: [{ price: '66.67', quantity: 3 }, { price: '0.99', quantity: 7 }] }, ['eu_ddp', 'DDP']],
    ['VOEC', { currency: 'NOK', country: 'NO', items: [{ price: '33.33', quantity: 3 }, { price: '0.99', quantity: 7 }] }, ['voec', 'DDP']],
    ['export duty paid', { currency: 'USD', country: 'US', items: [{ price: '33.33', quantity: 3 }, { price: '0.99', quantity: 7 }] }, ['export', 'DDP']],
  ] as const) {
    await t.test(`a coupon of 7%: ${name}`, async () => {
      const sale = await s.sold({ ...spec, items: [...spec.items], coupon: { code: 'SEVEN', percent: '7' } })
      assert.deepEqual([sale.quoted.treatment?.scheme, sale.quoted.treatment?.deliveryTerms], [...treatment])
      assert.notEqual(sale.quoted.totals.couponDiscountTotal, '0.00', 'the coupon took something off')
      s.totalsAgree(sale)
    })
  }

  await t.test('neither pounds nor euros: a Norwegian basket of several awkward lines', async () => {
    const sale = await s.sold({ currency: 'NOK', country: 'NO', items: [{ price: '12.34', quantity: 3 }, { price: '0.07', quantity: 11 }, { price: '99.99' }] })
    assert.deepEqual([sale.order.currency, sale.order.euVatRegime, sale.payload.currency], ['NOK', 'VOEC', 'NOK'])
    // By hand at 13.4567: goods 166.06 x 3, 0.94 x 11 and 1345.54, shipping 3.95 (the stand-in names no currency, so its price is already in the
    // basket's): 1858.01 net; 25% VAT is 464.5025.
    assert.deepEqual([sale.quoted.totals.grandTotal, sale.quoted.totals.taxTotal], ['2322.51', '464.50'])
    s.totalsAgree(sale)
  })

  await t.test('an export of goods that are exempt at home stands on the zero-rated output rate', async () => {
    const sale = await s.sold({ currency: 'USD', country: 'US', items: [{ price: '33.33', taxCategory: 'EXEMPT' }, { price: '7.77' }] })
    assert.equal(sale.quoted.treatment?.scheme, 'export')
    const rates = await s.db.taxRate.findMany({ where: { id: { in: sale.order.lines.flatMap((l) => (l.taxRateId === null ? [] : [l.taxRateId])) } }, select: { id: true, accountingTaxType: true, rate: true } })
    const rateOf = new Map(rates.map((r) => [r.id, [r.accountingTaxType, Number(r.rate)]]))
    const goods = sale.order.lines.filter((l) => l.wclcFeeKind === null)
    assert.deepEqual(goods.map((l) => rateOf.get(l.taxRateId ?? '')), goods.map(() => ['ZERORATEDOUTPUT', 0]))
    s.totalsAgree(sale)
  })

  await t.test('an export of exempt goods alone, shipping too', async () => {
    const sale = await s.sold({ currency: 'USD', country: 'US', items: [{ price: '33.33', taxCategory: 'EXEMPT' }] })
    s.totalsAgree(sale)
  })

  await t.test('partly refunded afterwards: the invoice stays and the credit note gives back what was refunded', async () => {
    const sale = await s.sold({ currency: 'EUR', country: 'DE', items: [{ price: '13.33', quantity: 3 }, { price: '7.77' }] })
    s.totalsAgree(sale)
    const [before] = await s.invoices(sale.order.id)
    const line = sale.order.lines.find((l) => Number(l.qty) === 3)!
    const net = line.totalForeign.div(3).toDecimalPlaces(2)
    const { createRefund } = await import('@/app/actions/sales')
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    const result = await createRefund(sale.order.id, [{
      lineId: line.id, productId: line.productId, description: line.description, qty: 1, totalForeign: net.toNumber(),
      totalBase: line.totalBase.div(3).toDecimalPlaces(4).toNumber(), lineKind: 'sale',
    }], 'test', undefined, { internalBypassToken: INTERNAL_ACTION_BYPASS })
    assert.ok(result.success, JSON.stringify(result))
    const refund = await s.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: sale.order.id } })
    const notes = await s.db.accountingSyncLog.findMany({ where: { referenceId: refund.id, type: 'CREDIT_NOTE' } })
    assert.deepEqual(notes.map((r) => [r.status, r.errorMessage]), [['PENDING', null]])
    const note = notes[0]!.payload as unknown as { lines: { description: string; quantity: number; unitAmount: number; taxType: string; accountCode: string }[]; _euVatTreatment: { document: string; route: string; regime: string; vatAccount: string; vatAmount: string; refundTotal: string } }
    const treated = note._euVatTreatment
    assert.deepEqual([treated.document, treated.route, treated.regime, treated.vatAccount], ['credit-note', 'scheme', 'IOSS', '820'])
    // The goods on the zero-rated type, and one line without tax that gives back the VAT on the scheme's VAT account.
    const vat = line.taxForeign.div(3).toDecimalPlaces(2).toFixed(2)
    assert.deepEqual(note.lines.map((l) => [l.taxType, l.accountCode, (l.quantity * l.unitAmount).toFixed(2)]),
      [['ZERORATEDOUTPUT', '200', net.toFixed(2)], ['NONE', '820', vat]], JSON.stringify(note))
    assert.equal(treated.vatAmount, vat)
    const { euCreditNoteSchemePostingRefusal } = await import('@/lib/connectors/xero/scheme-posting-check')
    assert.equal(await euCreditNoteSchemePostingRefusal(note as never), null)
    // Every line of the note is on a zero rate or on no tax, so its total is the sum of its lines: one unit's net and the VAT charged on it.
    const total = note.lines.reduce((sum, l) => sum.add(line.totalForeign.mul(0).add(l.unitAmount).mul(l.quantity)), line.totalForeign.mul(0))
    const given = net.add(line.taxForeign.div(3).toDecimalPlaces(2))
    assert.deepEqual([total.toFixed(2), note._euVatTreatment.refundTotal], [given.toFixed(2), given.toFixed(2)], JSON.stringify(note))

    const [after] = await s.invoices(sale.order.id)
    assert.deepEqual(after!.payload, before!.payload)
  })
})
