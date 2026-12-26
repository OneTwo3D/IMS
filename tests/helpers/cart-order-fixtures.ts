import assert from 'node:assert/strict'

import type { FrozenInput } from '@/lib/domain/cart/checkout/support'
import { computeQuote } from '@/lib/domain/cart/quote/compute-quote'
import type { CompleteQuote, CouponFact, ProductFact, QuoteFacts, QuoteInput } from '@/lib/domain/cart/quote/types'
import type { DiscountRule } from '@/lib/domain/cart/rules/types'
import type { TaxRateCandidate } from '@/lib/tax/resolve-rate'

/** COMPLETE QUOTES FOR THE ORDER MAPPING AND COMPLETION TESTS, priced by the engine itself from the facts a case names. */

const AT = '2026-12-01T10:00:00.000Z'

export const CUSTOMER_CONTACT = { name: 'Zebediah van Quillfeather', email: 'quillfeather@example.invalid', phone: '01234 567890' }

export const rateCandidate = (countryCode: string, rate = 0.2, over: Partial<TaxRateCandidate> = {}): TaxRateCandidate => ({
  id: `vat-${countryCode}`, name: `VAT ${countryCode}`, rate, accountingTaxType: null, countryCode, taxCategory: 'STANDARD',
  usedFor: 'SALES', isCompound: false, reverseCharge: false, reportingCategory: null, components: [], ...over,
})

export type QuotedProduct = { id: string; price: string; sale?: string; quantity?: number; virtual?: boolean; taxCategory?: ProductFact['taxCategory'] }

const productFact = ({ id, price, sale, virtual = false, taxCategory = 'STANDARD' }: QuotedProduct): ProductFact => ({
  productId: id, sku: `SKU-${id}`, name: `Item ${id}`, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true,
  salesPriceBase: price, salePriceBase: sale ?? null, salesPriceTaxInclusive: false, taxCategory,
  parentProductId: null, categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], hsCodes: ['847780'], countryOfOrigin: 'GB', weightKg: null, soldFree: false,
  lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCodes: null, isBackorder: false, virtual,
})

/** 10% off every item, as a change of the item price. */
export const TEN_PERCENT_PRICE_RULE: DiscountRule = {
  id: '1', priority: 10, exclusive: false, filters: [{ kind: 'all_products' }], conditions: [], modifiedAt: null, applyAs: 'price', dateFrom: null, dateTo: null,
  type: 'simple', adjustment: { type: 'percentage', value: '10' },
}

export const TEN_PERCENT_COUPON = {
  index: 0, state: 'found', kind: 'percent', amount: '10', expiresAt: null, minimumSpend: null, maximumSpend: null,
  productIds: [], excludedProductIds: [], categoryIds: [], excludedCategoryIds: [],
  excludeSaleItems: false, individualUse: false, freeShipping: false, origin: 'ordinary', perCurrency: {},
  usageLimitReached: false, emailRestricted: false, modifiedAt: null,
} satisfies CouponFact

export type QuoteSpec = {
  products: QuotedProduct[]
  country?: string
  currency?: string
  fxRate?: string
  coupon?: boolean
  priceRule?: boolean
  shippingNet?: string
  shippingId?: string
  rates?: TaxRateCandidate[]
  input?: Partial<FrozenInput>
  facts?: Partial<QuoteFacts>
}

export function quoted(spec: QuoteSpec): { quote: CompleteQuote; input: FrozenInput } {
  const country = spec.country ?? 'GB'
  const currency = spec.currency ?? 'GBP'
  const shippingId = spec.shippingId ?? 'A'
  const input: QuoteInput = {
    lines: spec.products.map((p) => ({ productId: p.id, quantity: p.quantity ?? 1 })),
    customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null,
    shipTo: { country, postcode: 'CB1 1AA', city: 'Cambridge', line1: '1 Test Street', line2: 'Unit 2', state: 'Cambs', company: 'Quillfeather Ltd' },
    billTo: null, currency, codes: spec.coupon ? ['X'] : [], shippingOptionId: shippingId, pricedAt: AT,
  }
  const facts: QuoteFacts = {
    baseCurrency: 'GBP', products: spec.products.map(productFact), rules: { ok: true, rules: spec.priceRule ? [TEN_PERCENT_PRICE_RULE] : [] },
    coupons: spec.coupon ? [TEN_PERCENT_COUPON] : [], taxRates: spec.rates ?? [rateCandidate('GB')], vatRounding: 'at_subtotal',
    ...(currency === 'GBP' ? {} : { fx: { ok: true as const, rate: spec.fxRate ?? '1.17', surchargePercent: '0', asOf: AT } }),
    thresholdFx: { ok: true, currency: 'EUR', rate: '1.17', asOf: AT, source: 'fx_rates:manual+base' }, freeShipping: { ok: true, methods: [] },
    shipping: { ok: true, value: [{ id: shippingId, label: 'Standard delivery', courierKey: null, net: spec.shippingNet ?? '3.95', dutiesIncluded: false, source: 'provider' }] },
    ...spec.facts,
  }
  const full = { ...input, ...spec.input }
  const result = computeQuote(full, facts)
  assert.ok(result.status === 'complete', JSON.stringify(result.status === 'incomplete' && [result.reasons, result.trace]))
  return { quote: result, input: { contact: { ...CUSTOMER_CONTACT }, ...full, ...spec.input } as FrozenInput }
}
