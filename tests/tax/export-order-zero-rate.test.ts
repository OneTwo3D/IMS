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
const rateFor = async (basis: unknown, lines: Line[]) =>
  (await loadExportOrderZeroRate(client, { shippingAddress: { country: 'US' }, billingAddress: null, taxRatePercent: 0, euVatRegimeBasis: basis, lines },
    { orderDefaultTaxType: null, lineTaxType: (line) => line.code }))?.id ?? null

test('a gift card the webshop stamped is not a goods line of an export order', async () => {
  assert.equal(await rateFor({ giftCardProductIds: ['card'] }, [goods, card]), 'zero')
  // Of gift cards only: nothing says how its shipping is taxed, so it is left alone.
  assert.equal(await rateFor({ giftCardProductIds: ['card'] }, [card]), null)
  // A line that does not carry the mark is not a gift card line, whatever the stamp names.
  assert.equal(await rateFor({ giftCardProductIds: ['card'] }, [goods, { ...card, giftCard: null }]), null)
  // A line that carries tax is not a gift card line.
  assert.equal(await rateFor({ giftCardProductIds: ['card'] }, [goods, { ...card, taxForeign: 1 }]), null)
})

test('an order without the stamp, imported or made by hand, is judged by every line as before', async () => {
  for (const basis of [null, undefined, {}, { giftCardProductIds: [] }, { giftCardProductIds: ['other'] }]) {
    assert.equal(await rateFor(basis, [goods, card]), null, JSON.stringify(basis))
    assert.equal(await rateFor(basis, [goods]), 'zero', JSON.stringify(basis))
  }
})
