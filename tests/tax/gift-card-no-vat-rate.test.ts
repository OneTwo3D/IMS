import { loadExportOrderZeroRate } from '@/lib/tax/export-order-zero-rate'
import assert from 'node:assert/strict'
import test from 'node:test'
import { findNoVatRate } from '@/lib/tax/gift-card-no-vat-rate'
import { decideManualShippingRate } from '@/lib/tax/manual-order-shipping-rate'

const rate = (name: string, over: Record<string, unknown> = {}) => ({ id: name, name, rate: 0, accountingTaxType: 'NONE', usedFor: 'BOTH', active: true, reverseCharge: false, countryCode: null, ...over })

test('the No VAT rate is the one active 0% sales rate on the No VAT code', () => {
  const others = [
    rate('Zero rated', { accountingTaxType: 'ZERORATEDOUTPUT' }), rate('Purchase', { usedFor: 'PURCHASE' }), rate('Off', { active: false }),
    rate('Reverse', { reverseCharge: true }), rate('Standard', { rate: 0.2 }), rate('Components', { components: [{ rate: 0.2, compoundOnPrevious: false }] }),
  ]
  assert.equal(findNoVatRate([...others, rate('No VAT', { usedFor: 'SALES' })]).rate?.name, 'No VAT')
  assert.match(findNoVatRate(others).problem!, /there is no active 0% sales VAT rate/)
  const two = findNoVatRate([rate('B'), rate('A')])
  assert.equal(two.rate, null)
  assert.match(two.problem!, /more than one .*\(A, B\)/)
})

test('a gift card line says nothing about the rate shipping takes', () => {
  const goods = { charged: true, taxRateId: 'std', rate: 0.2, accountingTaxType: 'OUTPUT2', reverseCharge: false }
  const card = { charged: true, taxRateId: 'none', rate: 0, accountingTaxType: 'NONE', reverseCharge: false, giftCard: true }
  const decide = (lines: Array<typeof goods>) => decideManualShippingRate({ orderRateChosen: false, shippingAmount: 5, destinationCountry: 'GB', lines, rates: [rate('std', { rate: 0.2, accountingTaxType: 'OUTPUT2' }), rate('none')] })
  assert.deepEqual(decide([goods, card]), { kind: 'goods-rate', taxRateId: 'std', name: 'std', rate: 0.2 })
  const only = decide([card])
  assert.equal(only.kind, 'refused')
  assert.match(only.kind === 'refused' ? only.message : '', /only products charged are gift cards/)
})

test('the export rule passes over a gift card line on an order entered in IMS, and still counts it on a shop order', async () => {
  const gbZero = { id: 'zero', rate: 0, accountingTaxType: 'ZERORATEDOUTPUT', reverseCharge: false, active: true, countryCode: 'gb', usedFor: 'SALES', components: [] }
  const client = { taxRate: { findMany: async () => [gbZero] }, organisation: { findFirst: async () => ({ country: 'GB' }) } }
  const address = { country: 'US' }
  const goods = { productId: 'p1', taxForeign: 0, giftCard: false, code: 'ZERORATEDOUTPUT' }
  const card = { productId: 'p2', taxForeign: 0, giftCard: true, code: 'NONE' }
  const ask = (lines: Array<typeof goods>, shoppingLinks: Array<{ connector: string; handLinked: boolean }>) => loadExportOrderZeroRate(client as never, { shippingAddress: address, billingAddress: address, taxRatePercent: 0, lines, shoppingLinks }, { orderDefaultTaxType: null, lineTaxType: (l) => l.code })
  assert.equal((await ask([goods, card], []))?.id, 'zero')
  assert.equal((await ask([goods, card], [{ connector: 'woocommerce', handLinked: true }]))?.id, 'zero')
  assert.equal(await ask([goods, card], [{ connector: 'woocommerce', handLinked: false }]), null)
  assert.equal(await ask([card], []), null)
  assert.equal(await ask([goods, { ...card, giftCard: false }], []), null)
})
