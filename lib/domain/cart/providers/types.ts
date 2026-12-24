import type { ExactAmount, Money, ProviderResult, QuoteAddress } from '../quote/types'

/** Contracts of the outside calls a quote needs. They are made before the calculation; their answers are passed in as facts. */

export type ShippingOption = {
  id: string; label: string; courierKey: string | null; net: Money; dutiesIncluded: boolean
  source: 'provider' | 'free_shipping' // 'free_shipping': offered by the engine itself, never by a provider
}

export type ShippingRequest = {
  shipTo: QuoteAddress; currency: string; customerType: 'private' | 'business'; vatNumberForRates: string | null
  companyName: string | null; pricedAt: string
  lines: {
    productId: string; sku: string; quantity: number; unitPrice: Money; net: ExactAmount; weightKg: string | null; categoryIds: string[] // net after rules and coupons, excluding VAT, quote currency
    lengthCm: string | null; widthCm: string | null; heightCm: string | null
    shippingClass: string | null; originCode: string | null; backorder: boolean
  }[]
  goodsNet: Money
}

export interface ShippingProvider { options(req: ShippingRequest): Promise<ProviderResult<ShippingOption[]>> }

export type DutyRequest = {
  exportCountry: string; importCountry: string; importState: string | null; currency: string
  shippingNet: Money; importType: 'private' | 'commercial'; transportMode: 'postal' | 'courier' | 'freight'; preferentialRates: boolean
  lines: { key: string; title: string; unitPrice: string; quantity: number; hsCode: string | null; hsCountry: string | null; originCountry: string | null; weightKg: string | null }[]
}

export type DutyQuote = { state: 'usable' | 'none'; duty: Money; salesTax: Money; additional: Money; excise: Money; handling: Money; currency: string }

export interface DutyProvider { quote(req: DutyRequest): Promise<ProviderResult<DutyQuote>> }

export type BalanceFact = { index: number; balance: Money; currency: string }

export interface BalanceProvider { balances(codes: string[], currency: string): Promise<ProviderResult<BalanceFact[]>> }

export interface BusinessIdValidator { check(input: { vatNumber: string | null; eori: string | null; country: string }): Promise<{ state: 'valid' | 'invalid' | 'unavailable' | 'not_checked' }> }
