import assert from 'node:assert/strict'
import test from 'node:test'

import { decideManualShippingRate, editSelectedRateId, previewShippingRate, rescaleGrossAmount, shippingAmountRate, shippingRateDifferenceNote, type ShippingRateCandidate, type ShippingRateLine } from '@/lib/tax/manual-order-shipping-rate'

const rate = (id: string, over: Partial<ShippingRateCandidate> = {}): ShippingRateCandidate =>
  ({ id, name: id, rate: 0.2, accountingTaxType: 'OUTPUT2', reverseCharge: false, countryCode: 'GB', usedFor: 'SALES', active: true, ...over })
const line = (over: Partial<ShippingRateLine> = {}): ShippingRateLine =>
  ({ charged: true, taxRateId: 'std', rate: 0.2, accountingTaxType: 'OUTPUT2', reverseCharge: false, ...over })
const decide = (over: Partial<Parameters<typeof decideManualShippingRate>[0]> = {}) =>
  decideManualShippingRate({ orderRateChosen: false, shippingAmount: 5, destinationCountry: 'GB', lines: [line()], rates: [rate('std')], ...over })
const refusal = (over: Parameters<typeof decide>[0]) => {
  const decision = decide(over)
  assert.equal(decision.kind, 'refused')
  return decision.kind === 'refused' ? decision.message : ''
}

test('shipping takes the one rate of the charged lines; an uncharged line does not count', () => {
  assert.deepEqual(decide({ lines: [line(), line({ charged: false, taxRateId: null, rate: 0.05 })] }), { kind: 'goods-rate', taxRateId: 'std', name: 'std', rate: 0.2 })
})

test('nothing to decide with a chosen rate or without shipping', () => {
  assert.equal(decide({ orderRateChosen: true, lines: [] }).kind, 'not-needed')
  assert.equal(decide({ shippingAmount: 0, lines: [] }).kind, 'not-needed')
})

test('no charged line, a line without a rate, different rates and reverse charge are refused', () => {
  assert.match(refusal({ lines: [line({ charged: false })] }), /no product line on this order charges anything/)
  assert.match(refusal({ lines: [line(), line({ taxRateId: null })] }), /a product line has no VAT rate/)
  assert.match(refusal({ lines: [line(), line({ taxRateId: 'low', rate: 0.05 })], rates: [rate('std'), rate('low', { rate: 0.05 })] }), /different VAT rates/)
  assert.match(refusal({ lines: [line({ reverseCharge: true })], rates: [rate('std', { reverseCharge: true })] }), /reverse-charge order/)
})

test('a goods rate that is no longer active is not taken', () => {
  assert.match(refusal({ rates: [rate('std', { active: false })] }), /no longer active/)
})

test('a name shared by two active rates that differ cannot be stored for shipping', () => {
  assert.match(refusal({ rates: [rate('std'), rate('other', { name: 'std', accountingTaxType: 'OUTPUT' })] }), /more than one active VAT rate is named "std"/)
})

test('a covered export needs no order rate', () => {
  const zero = rate('zero', { rate: 0, accountingTaxType: 'ZERORATEDOUTPUT', countryCode: null })
  const zeroLine = line({ taxRateId: 'zero', rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' })
  assert.equal(decide({ destinationCountry: 'US', lines: [zeroLine], rates: [zero] }).kind, 'not-needed')
})

test('the form opens with the stored rate selected, never inferred away from it', () => {
  assert.equal(editSelectedRateId('std', [rate('std')]), 'std')
  assert.equal(editSelectedRateId(null, [rate('std')]), '')
  assert.equal(editSelectedRateId('std', [rate('std', { active: false })]), '')
})

test('the form leaves a line on a rate it does not hold to the server, and uses a held rate as it is now', () => {
  const preview = (lines: Array<{ charged: boolean; taxRateId: string | null; rate: number }>, rates = [rate('std')]) => previewShippingRate({ lines, rates, destinationCountry: 'US', shippingAmount: 5 })
  assert.equal(preview([{ charged: true, taxRateId: 'retired', rate: 0 }]).kind, 'server-decides')
  assert.equal(preview([{ charged: true, taxRateId: 'std', rate: 0.175 }]).kind, 'goods-rate')
})

test('the form preview gives the server decision with a gift card on the order: goods with a card, cards only', () => {
  const rates = [rate('std'), rate('none', { rate: 0, accountingTaxType: 'NONE', countryCode: null })]
  const goods = line()
  const card = line({ taxRateId: 'none', rate: 0, accountingTaxType: 'NONE', giftCard: true })
  for (const lines of [[goods, card], [card]]) {
    const preview = previewShippingRate({ lines: lines.map(({ charged, taxRateId, rate, giftCard }) => ({ charged, taxRateId, rate, giftCard })), rates, destinationCountry: 'GB', shippingAmount: 5 })
    assert.deepEqual(preview, decide({ lines, rates }))
  }
  assert.equal(decide({ lines: [goods, card], rates }).kind, 'goods-rate')
  assert.match(refusal({ lines: [card], rates }), /only products charged are gift cards/)
})

test('a chosen rate that is not the products\' one is noted, not blocked', () => {
  const rates = [rate('std'), rate('low', { rate: 0.05 })]
  const goodsRate = decide({ lines: [line({ taxRateId: 'low', rate: 0.05 })], rates })
  assert.equal(shippingRateDifferenceNote(rates[0], goodsRate, rates), 'Shipping uses std (20%), the products use low (5%).')
  assert.equal(shippingRateDifferenceNote(rates[1], goodsRate, rates), null)
  assert.equal(shippingRateDifferenceNote(undefined, goodsRate, rates), null)
  assert.equal(shippingRateDifferenceNote(rates[0], decide({ lines: [line(), line({ taxRateId: 'low', rate: 0.05 })], rates }), rates), null)
})

test('a chosen rate on the shipping of a zero-rated export is noted', () => {
  const zero = rate('zero', { rate: 0, accountingTaxType: 'ZERORATEDOUTPUT', countryCode: null })
  const rates = [rate('std'), zero]
  const goodsRate = decide({ destinationCountry: 'US', lines: [line({ taxRateId: 'zero', rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' })], rates })
  assert.equal(shippingRateDifferenceNote(rates[0], goodsRate, rates), 'The goods are zero-rated, shipping still has std (20%). Choose "From the products" to zero-rate it.')
  assert.equal(shippingRateDifferenceNote(zero, goodsRate, rates), null)
  assert.equal(shippingRateDifferenceNote(rates[0], decide({ shippingAmount: 0 }), rates), null)
})


const RATES = [rate('std'), rate('new20'), rate('off', { active: false })]
const opened = (over: Partial<{ pricesIncludeVat: boolean; taxRateName: string | null; taxRatePercent: number | null }> = {}) =>
  ({ pricesIncludeVat: true, taxRateName: 'gone', taxRatePercent: 0.2, ...over })
const basis = (over: Partial<Parameters<typeof shippingAmountRate>[0]> = {}) => shippingAmountRate({ opened: opened(), rates: RATES, ratePicked: false, headerRate: 0.05, ...over })

test('while the stored rate is gone and nothing is picked, a VAT-inclusive shipping figure is at the stored percentage, whatever the goods are', () => {
  // headerRate is the goods' one shared rate (0.05 or 0.2), or 0 for mixed rates and no rate.
  for (const headerRate of [0.05, 0.2, 0]) {
    assert.equal(basis({ headerRate }), 0.2)
    assert.equal(basis({ headerRate, opened: opened({ taxRateName: 'off' }) }), 0.2)
    assert.equal(basis({ headerRate, opened: opened({ taxRateName: null }) }), 0.2)
    assert.equal(basis({ headerRate, opened: opened({ taxRatePercent: 0 }) }), 0)
  }
})

test('otherwise the figure is at the header rate: new order, net prices, rate still there, rate picked, nothing stored', () => {
  assert.equal(basis({ opened: undefined }), 0.05)
  assert.equal(basis({ opened: opened({ pricesIncludeVat: false }) }), 0.05)
  assert.equal(basis({ opened: opened({ taxRateName: 'std' }) }), 0.05)
  assert.equal(basis({ ratePicked: true }), 0.05)
  assert.equal(basis({ opened: opened({ taxRateName: null, taxRatePercent: 0 }) }), 0.05)
  assert.equal(basis({ opened: opened({ taxRateName: null, taxRatePercent: null }) }), 0.05)
})

test('rescaling a gross figure keeps its net, to the cent, and leaves it alone between equal rates', () => {
  assert.equal(rescaleGrossAmount(5, 0.2, 0.2), 5)
  assert.equal(rescaleGrossAmount(5, 0.2, 0.05), 4.38)
  assert.equal(rescaleGrossAmount(5, 0, 0.2), 6)
  assert.equal(rescaleGrossAmount(5, 0.2, 0), 4.17)
  // The same arithmetic in any currency: the figure is whatever the order is in.
  assert.equal(rescaleGrossAmount(1234.56, 0.2, 0.19), 1224.27)
  // Pick another rate, then go back.
  assert.equal(rescaleGrossAmount(rescaleGrossAmount(5, 0.2, 0.05), 0.05, 0.2), 5.01)
})
