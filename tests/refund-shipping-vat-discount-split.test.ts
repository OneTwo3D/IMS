import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveMonetaryRefundVatRate } from '@/lib/connectors/woocommerce/sync/refund-sync'
import { chargedShippingMoney, chargedShippingSnapshot } from '@/lib/domain/sales/refund-posted-tax-identity'

/**
 * SHIPPING VAT ON AN ORDER WITH A DISCOUNT SPLIT BY VAT RATE: the one builder of what an order records about it, and the shop refund's gross-to-net basis check, which derives shipping's VAT too.
 */
const split = (taxForeign: number) => [{ taxRateId: 'r20', accountingTaxType: 'OUTPUT2', reverseCharge: false, rate: 0.2, netForeign: taxForeign * 5, taxForeign, netBase: taxForeign * 5, taxBase: taxForeign }]

/** Goods 100.00 at 20% and shipping 10.00 at 20%, discount 5.00: VAT 20.00 + 2.00 - 1.00. Imported, then edited in IMS. */
const ORDER = {
  currency: 'GBP',
  shippingForeign: 10,
  taxForeign: 21,
  discountAmount: 5,
  discountTaxSplit: split(1) as unknown,
  editedInImsAt: new Date('2026-12-01T00:00:00Z') as Date | null,
  wcLineBaseline: { lines: [] } as unknown,
  shoppingLinks: [{ connector: 'woocommerce', handLinked: false }],
  lines: [{ taxForeign: 20, externalLineItemId: '11' as string | null }],
}

const shippingVat = (order: typeof ORDER) => {
  const money = chargedShippingMoney(chargedShippingSnapshot(order))
  return money.ok ? money.taxForeign.toString() : money.detail
}

test('a stored split is added back, for an imported order and for one made in IMS', () => {
  assert.equal(shippingVat(ORDER), '2')
  assert.equal(shippingVat({ ...ORDER, shoppingLinks: [] }), '2')
  assert.equal(shippingVat({ ...ORDER, discountAmount: 15, discountTaxSplit: split(3), taxForeign: 19 }), '2')
})

test('an imported order whose lines IMS never edited keeps the sum of its components, discount or not', () => {
  const untouched = { ...ORDER, discountTaxSplit: null, editedInImsAt: null, wcLineBaseline: null, taxForeign: 22 }
  assert.equal(shippingVat(untouched), '2')
  // An edit of the address or notes is not a line edit: the lines the shop sent are still there.
  assert.equal(shippingVat({ ...untouched, editedInImsAt: ORDER.editedInImsAt }), '2')
})

test('an imported order edited in IMS with a discount and no split cannot be read', () => {
  assert.match(shippingVat({ ...ORDER, discountTaxSplit: null }), /order-level discount/)
  // A draft takes no baseline: its lines are written again with no shop line id.
  assert.match(shippingVat({ ...ORDER, discountTaxSplit: null, wcLineBaseline: null, lines: [{ taxForeign: 20, externalLineItemId: null }] }), /order-level discount/)
  // With no discount there is nothing to confuse.
  assert.equal(shippingVat({ ...ORDER, discountTaxSplit: null, discountAmount: 0, taxForeign: 22 }), '2')
})

/** The same order as the shop refund's gross-to-net basis reads it (base = order currency). */
const BASIS_ORDER = {
  totalBase: 126, taxBase: 21, taxRatePercent: 0.2, shippingBase: 10, taxForeign: 21, shippingForeign: 10,
  lines: [{ totalBase: 100, taxBase: 20, taxForeign: 20, taxRate: { rate: 0.2, reverseCharge: false } }],
}

test('the shop refund basis accepts the order with its split, at 20%', () => {
  const basis = resolveMonetaryRefundVatRate({ ...BASIS_ORDER, discountTaxSplit: split(1) })
  assert.ok(basis.ok, basis.ok ? '' : basis.error)
  assert.equal(basis.vatRate.toString(), '0.2')
  // Without foreign figures the base ones are used, the same way.
  const inBase = resolveMonetaryRefundVatRate({ ...BASIS_ORDER, taxForeign: undefined, shippingForeign: undefined, discountTaxSplit: split(1) })
  assert.ok(inBase.ok, inBase.ok ? '' : inBase.error)
})

test('the shop refund basis still refuses shipping taxed at another rate', () => {
  // Zero-rated shipping: VAT 20.00 + 0.00 - 1.00.
  const basis = resolveMonetaryRefundVatRate({ ...BASIS_ORDER, totalBase: 124, taxBase: 19, taxForeign: 19, discountTaxSplit: split(1) })
  assert.equal(basis.ok, false)
  assert.match(basis.ok ? '' : basis.error, /shipping is not taxed at that rate/)
})
