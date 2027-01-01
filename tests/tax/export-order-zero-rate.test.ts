import assert from 'node:assert/strict'
import test from 'node:test'

import { loadExportOrderZeroRate } from '@/lib/tax/export-order-zero-rate'

/** The rate shipping of an export order with no VAT takes (lib/tax/export-order-zero-rate.ts): which lines count as goods. */
const ZERO = { id: 'zero', rate: 0, accountingTaxType: 'ZERORATEDOUTPUT', reverseCharge: false, active: true, countryCode: 'GB', usedFor: 'SALES', components: [] }
const client = { taxRate: { findMany: async () => [ZERO] }, organisation: { findFirst: async () => null } } as never

type Line = { productId: string | null; taxForeign: number; code: string | null; wclcFeeKind?: string; giftCard: boolean | null }
const goods: Line = { productId: 'goods', taxForeign: 0, code: 'ZERORATEDOUTPUT', giftCard: false }
/** A gift card: no rate of its own, so no code where the order's default has none. */
const card: Line = { productId: 'card', taxForeign: 0, code: null, giftCard: true }
type Links = Array<{ connector: string; handLinked: boolean }>
const IMPORTED: Links = [{ connector: 'woocommerce', handLinked: false }]
const rateFor = async (lines: Line[], shoppingLinks: Links = []) =>
  (await loadExportOrderZeroRate(client, { shippingAddress: { country: 'US' }, billingAddress: null, taxRatePercent: 0, lines, shoppingLinks },
    { orderDefaultTaxType: null, lineTaxType: (line) => line.code }))?.id ?? null

test('a gift card is not a goods line of an export order made in the webshop or in IMS', async () => {
  assert.equal(await rateFor([goods, card]), 'zero')
  // Of gift cards only: nothing says how its shipping is taxed, so it is left alone (the checkout gives such a webshop order its shipping rate itself).
  assert.equal(await rateFor([card]), null)
  // A line that does not carry the mark is not a gift card line.
  assert.equal(await rateFor([goods, { ...card, giftCard: null }]), null)
  // A line that carries tax is not a gift card line.
  assert.equal(await rateFor([goods, { ...card, taxForeign: 1 }]), null)
})

test('an order imported from a shop is judged by every line', async () => {
  assert.equal(await rateFor([goods, card], IMPORTED), null)
  assert.equal(await rateFor([goods], IMPORTED), 'zero')
})
