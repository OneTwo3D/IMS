import type { BusinessIdFact, ExactAmount, Money, ProviderResult, QuoteAddress } from '../quote/types'

/** Contracts of the outside calls a quote needs. They are made before the calculation; their answers are passed in as facts. */

export const OPTION_SOURCES = ['provider', 'free_shipping'] as const

export type ShippingOption = {
  id: string; label: string; courierKey: string | null; net: Money; dutiesIncluded: boolean
  source: (typeof OPTION_SOURCES)[number] // 'free_shipping': offered by the engine itself, never by a provider
  // The currency of `net` as a provider gives it; absent means the quote's. The shipping step converts, and no option of a quote carries it.
  currency?: string
}

export type ShippingRequest = {
  shipTo: QuoteAddress; currency: string; customerType: 'private' | 'business'; vatNumberForRates: string | null
  companyName: string | null; pricedAt: string
  lines: {
    productId: string; sku: string; quantity: number; unitPrice: Money; net: ExactAmount; weightKg: string | null; categoryIds: string[] // net after rules and coupons, excluding VAT, quote currency
    lengthCm: string | null; widthCm: string | null; heightCm: string | null
    shippingClass: string | null; originCodes: string[] | null; backorder: boolean
  }[]
  goodsNet: Money
}

export interface ShippingProvider { options(req: ShippingRequest): Promise<ProviderResult<ShippingOption[]>> }

export type DutyRequest = {
  exportCountry: string; importCountry: string; importState: string | null; currency: string
  shippingNet: Money; importType: 'private' | 'commercial'; transportMode: 'postal' | 'courier' | 'freight'; preferentialRates: boolean
  lines: { key: string; title: string; unitPrice: string; quantity: number; hsCode: string | null; hsCountry: string | null; originCountry: string | null; weightKg: string | null }[] // weightKg: of the whole line
}

export type DutyQuote = {
  state: 'usable' | 'none'; duty: Money; salesTax: Money; additional: Money; excise: Money; handling: Money; currency: string
  // The part of `additional` that is the EU Union handling fee: '0.00' when the itemised charges hold none, null when positive additional charges
  // could not be fully itemised.
  unionHandling: Money | null
}

export interface DutyProvider { quote(req: DutyRequest): Promise<ProviderResult<DutyQuote>> }

export type BalanceFact = { index: number; balance: Money; currency: string }

export interface BalanceProvider { balances(codes: string[], currency: string): Promise<ProviderResult<BalanceFact[]>> }

export interface BusinessIdValidator { check(input: { vatNumber: string | null; eori: string | null; country: string }): Promise<BusinessIdFact> }
