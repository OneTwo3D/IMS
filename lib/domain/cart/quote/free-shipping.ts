export type FreeShippingMethod = {
  id: string; labels: { en: string; de: string; fr: string; es: string }; courierKey: string | null // id as the shop writes it on the order: 'free_shipping:127'
  countries: string[] // ISO codes; ['*'] is every country no other method names
  requires: 'none' | 'coupon' | 'min_amount' | 'either' | 'both'
  minAmount: string | null // GBP, compared including VAT; required for min_amount, either and both
  ignoreDiscounts: boolean // true: compared before discounts
}

export type FreeShippingFact = { ok: true; methods: FreeShippingMethod[] } | { ok: false }
