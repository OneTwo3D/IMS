import assert from 'node:assert/strict'
import test from 'node:test'
import { discountTextAmount, openedAfterConversion, readDiscountText, savedDiscountText, storedDiscountField } from '@/lib/domain/sales/discount-text'
import { buildSalesOrderWriteModel, type SalesOrderWriteModel } from '@/lib/domain/sales/sales-order-write-model'

test('only a whole number or percentage is read; trailing text, codes and commas are not', () => {
  assert.deepEqual(readDiscountText('5'), { kind: 'amount', value: 5 })
  assert.deepEqual(readDiscountText(' 12.50 '), { kind: 'amount', value: 12.5 })
  assert.deepEqual(readDiscountText('10%'), { kind: 'percent', value: 10 })
  assert.deepEqual(readDiscountText('10 %'), { kind: 'percent', value: 10 })
  assert.deepEqual(readDiscountText(''), { kind: 'amount', value: 0 })
  for (const text of ['8mw2', 'welcome', '8 off', '10% off', '5x', '£5', '-5', '1e3', '2024, 10', '1,000', '1,000.00', '10,50', '10,5%', '10%%']) {
    assert.equal(readDiscountText(text), null, text)
    assert.equal(discountTextAmount(text, 100), null, text)
  }
})

test('the field takes the stored text only when it works out to the stored amount', () => {
  const field = (text: string | null, amount: number) => storedDiscountField({ text, amount, base: 200 })
  assert.equal(field('8mw2xq', 0), '', 'a code starting with a digit, its discount carried by the lines')
  assert.equal(field('8mw2xq', 12.5), '12.5', 'a code starting with a digit beside an order-level amount')
  assert.equal(field('welcome', 7.25), '7.25', 'a letter code with an amount')
  assert.equal(field('welcome', 0), '', 'a letter code with no amount')
  assert.equal(field('2024', 0), '', 'a purely numeric code')
  assert.equal(field('-5', -5), '-5', 'a negative amount is shown, not cleared')
  assert.equal(readDiscountText(field(null, -5)), null, 'and saving it is refused')
  assert.equal(field('2024', 7), '7', 'a purely numeric code beside an amount')
  assert.equal(field('100%', 0), '', 'a percentage-shaped code with no order-level amount')
  assert.equal(field('10%', 20), '10%')
  assert.equal(field('10%', 15), '15', 'a percentage that no longer works out')
  assert.equal(field('15', 15), '15')
  assert.equal(field(null, 15), '15')
})

test('a purchase line keeps its percentage', () => {
  assert.equal(storedDiscountField({ text: '10%', amount: 19.99, base: 200, keepPercentage: true }), '10%')
  assert.equal(storedDiscountField({ text: 'spring offer', amount: 5, base: 200, keepPercentage: true }), '5')
  assert.equal(storedDiscountField({ text: null, amount: 5, base: 200, keepPercentage: true }), '5')
})

test('an untouched field keeps the stored text, a changed one stores what was typed', () => {
  assert.equal(savedDiscountText('', { field: '', text: '8mw2xq' }), '8mw2xq')
  assert.equal(savedDiscountText('5', { field: '5', text: 'welcome' }), 'welcome')
  assert.equal(savedDiscountText('5', { field: '5', text: null }), undefined)
  assert.equal(savedDiscountText('6', { field: '5', text: 'welcome' }), '6')
  assert.equal(savedDiscountText('', { field: '5', text: 'welcome' }), undefined)
  assert.equal(savedDiscountText('10%', undefined), '10%')
})

/** Opening and saving unchanged: the form's fill, its amounts and its saved text, fed back through the builder both order writers use. */
function reopenAndSave(stored: SalesOrderWriteModel, orderText: string | null, args: { fxRate: number; vatRate: number; pricesIncludeVat: boolean; shippingForeign: number }) {
  const lines = stored.lines.map((l) => {
    const field = storedDiscountField({ text: l.discountStr, amount: l.discountAmount, base: l.qty * l.unitPriceForeign })
    return { l, field, amount: discountTextAmount(field, l.qty * l.unitPriceForeign)! }
  })
  const base = lines.reduce((sum, x) => sum + x.l.qty * x.l.unitPriceForeign - x.amount, 0)
  const field = storedDiscountField({ text: orderText, amount: stored.totals.discountAmount, base })
  const model = buildSalesOrderWriteModel({
    ...args,
    orderDiscountForeign: discountTextAmount(field, base)!,
    lines: lines.map((x) => ({
      input: { ...x.l, discountStr: savedDiscountText(x.field, { field: x.field, text: x.l.discountStr }), discountAmount: x.amount, taxForeign: undefined },
      rate: args.vatRate,
      taxRateId: x.l.taxRateId,
    })),
  })
  return { model, field, text: savedDiscountText(field, { field, text: orderText }) ?? null }
}

test('round trip: the discount and every total are unchanged, with and without VAT in the prices, in base and foreign currency', () => {
  const cases: Array<[string | null, number]> = [
    ['8mw2xq', 0], ['8mw2xq', 12.5], ['welcome', 7.25], ['welcome', 0], ['2024', 0], ['2024', 6], ['10%', -10], ['15', 15], [null, 15], [null, 0],
  ]
  for (const pricesIncludeVat of [true, false]) {
    for (const fxRate of [1, 1.1732]) {
      for (const [text, amount] of cases) {
        const args = { fxRate, vatRate: 0.2, pricesIncludeVat, shippingForeign: 6 }
        const lineInputs = [
          { productId: 'p1', sku: 'A', description: 'A', qty: 3, unitPriceForeign: 33.33, discountStr: '10%', discountAmount: 9.999 },
          { productId: 'p2', sku: 'B', description: 'B', qty: 1, unitPriceForeign: 120, discountStr: '12.50', discountAmount: 12.5 },
          { productId: 'p3', sku: 'C', description: 'C', qty: 2, unitPriceForeign: 10, discountStr: 'spring offer', discountAmount: 2 },
        ]
        const base = lineInputs.reduce((sum, l) => sum + l.qty * l.unitPriceForeign - l.discountAmount, 0)
        // -10 marks "the percentage's own amount".
        const discount = amount === -10 ? discountTextAmount('10%', base)! : amount
        const stored = buildSalesOrderWriteModel({ ...args, orderDiscountForeign: discount, lines: lineInputs.map((input) => ({ input, rate: 0.2, taxRateId: 't' })) })
        const label = `${text}/${amount} incl=${pricesIncludeVat} fx=${fxRate}`
        const reopened = reopenAndSave(stored, text, args)
        assert.deepEqual(reopened.model.totals, stored.totals, label)
        assert.deepEqual(reopened.model.lines, stored.lines, label)
        assert.equal(reopened.text, text, label)
        if (amount === -10) assert.equal(reopened.field, '10%', label)
      }
    }
  }
})

test('a currency change keeps a coupon code, and replaces a text that was an amount in the old currency', () => {
  const code = openedAfterConversion({ field: '12.5', text: '8mw2' }, '12.5', '14.75')
  assert.equal(savedDiscountText('14.75', code), '8mw2')
  assert.equal(savedDiscountText('3', code), '3', 'typed afterwards')
  assert.equal(savedDiscountText('3.54', openedAfterConversion({ field: '12.5', text: '8mw2' }, '3', '3.54')), '3.54', 'typed before the change')
  assert.equal(savedDiscountText('5.9', openedAfterConversion({ field: '5', text: '5' }, '5', '5.9')), '5.9')
  assert.equal(savedDiscountText('10%', openedAfterConversion({ field: '10%', text: '10%' }, '10%', '10%')), '10%')
})
