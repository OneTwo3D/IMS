import { z } from 'zod'

import { db } from '@/lib/db'
import { toDecimal } from '@/lib/domain/math/decimal'
import { createStoredWooPort } from '@/lib/tax/vat-difference-run'
import { failingDuty, failingShipping, fixedDuty, fixedShipping } from './providers/test-providers'
import { calcuratesShippingProvider } from './providers/calcurates-shipping'
import { dutifyDutyProvider } from './providers/dutify-duty'
import type { BusinessIdValidator, DutyProvider, ShippingOption, ShippingProvider } from './providers/types'
import { wooCatalogueSource } from './providers/woo-catalogue'
import { wooCouponsSource } from './providers/woo-reference'
import { wooShopSources } from './quote/live-deps'
import { quote, type QuoteDeps } from './quote/gather-facts'
import { isDutyConfigStored, readDutyConfig, readStoredEuFeeSettings } from './settings'
import type { EuFeeConfigFact } from './quote/steps/duty-fees'
import type { DutyConfigFact, Quote, QuoteInput } from './quote/types'

/**
 * THE STAFF TEST QUOTE. Rules, coupons, customer roles, the catalogue and store-credit balances are the connected shop's, read only. Shipping and
 * duty are what the person types (`providers: 'test'`), or what Calcurates and Dutify answer (`'live'`, each counted against its daily allowance;
 * Dutify bills each request, and its answers are kept for a day). The business identifier check is always what the person types: there is no live
 * check yet. With live providers the stored duty settings apply once they are entered, else and with typed values the test settings below. EU fee
 * settings are the stored ones with live providers (none stored: no fee figure), the module's defaults with typed values. No basket, quote or
 * address is stored or logged.
 */

/** Test values, not the shop's settings: the page says so. */
export const TEST_DUTY_CONFIG: DutyConfigFact = { ddpCountries: ['CH', 'US'], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' }
export const TEST_EU_FEE_CONFIG: EuFeeConfigFact = {} // the fee module's defaults

/** With live providers the stored fee settings, as the comparison run has them: none that can be read is no setting, never the defaults. */
async function storedEuFeeConfig(): Promise<EuFeeConfigFact> {
  const stored = await readStoredEuFeeSettings()
  if (stored.state !== 'stored') throw new Error('No EU fee settings') // the gathering leaves the fact out
  return stored.value
}

// --- What may be asked ---

const text = z.string().max(200)
const optionalText = text.nullable().optional()
const money = z.string().regex(/^\d{1,8}(\.\d{1,2})?$/)
const currency = z.string().regex(/^[A-Z]{3}$/)
const address = z.strictObject({ country: text, state: optionalText, postcode: optionalText, city: optionalText, line1: optionalText, line2: optionalText, company: optionalText })

export const cartTestRequestSchema = z.strictObject({
  input: z.strictObject({
    lines: z.array(z.strictObject({ productId: text.min(1), quantity: z.number().int().min(1).max(100000) })).max(200),
    customer: z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('guest') }), z.strictObject({ kind: z.literal('customer'), customerId: text.min(1) })]),
    customerType: z.enum(['private', 'business']),
    vatNumber: text.nullable(),
    eori: text.nullable(),
    shipTo: address.nullable(),
    billTo: address.nullable(),
    currency,
    codes: z.array(z.string().min(1).max(100)).max(20),
    shippingOptionId: text.nullable(),
    locale: z.enum(['en', 'de', 'fr', 'es']).optional(),
  }),
  options: z.strictObject({
    providers: z.enum(['test', 'live']),
    testShipping: z.array(z.strictObject({ label: text.min(1), net: money })).max(20).optional(),
    testDuty: z.strictObject({
      state: z.enum(['usable', 'none']), duty: money, salesTax: money, additional: money, excise: money, handling: money, currency, unionHandling: money.nullable(),
    }).nullable().optional(),
    testBusinessId: z.enum(['valid', 'invalid', 'unavailable']).optional(),
  }),
})

export type CartTestOptions = z.infer<typeof cartTestRequestSchema>['options']

// --- The sources ---

export type CartQuoteSources = Pick<QuoteDeps, 'catalogue' | 'rules' | 'coupons' | 'roles' | 'balances'> & { liveShipping?: ShippingProvider; liveDuty?: DutyProvider }

/** The connected shop's, GET requests only. One catalogue read serves the quote, its rules and its coupons: make one of these for each quote. */
export function shopSources(): CartQuoteSources {
  const read = wooCatalogueSource()
  let shared: ReturnType<typeof read> | undefined
  return wooShopSources(createStoredWooPort(), () => (shared ??= read()), wooCouponsSource)
}

const amount = (value: string) => toDecimal(value).toFixed(2)

function typedShipping(rows: NonNullable<CartTestOptions['testShipping']>) {
  if (rows.length === 0) return failingShipping('unconfigured')
  return fixedShipping(rows.map((row, index): ShippingOption => ({ id: `test-${index + 1}`, label: row.label, courierKey: null, net: amount(row.net), dutiesIncluded: false, source: 'provider' })))
}

/** No typed quote is a provider that is not set up, so that an order needing duty is incomplete, never duty 0. */
function typedDuty(typed: CartTestOptions['testDuty']) {
  if (!typed) return failingDuty('unconfigured')
  return fixedDuty({
    state: typed.state, currency: typed.currency, duty: amount(typed.duty), salesTax: amount(typed.salesTax), additional: amount(typed.additional),
    excise: amount(typed.excise), handling: amount(typed.handling), unionHandling: typed.unionHandling === null ? null : amount(typed.unionHandling),
  })
}

function typedBusinessId(answer: NonNullable<CartTestOptions['testBusinessId']>): BusinessIdValidator {
  return {
    check: async ({ vatNumber, eori }) => {
      if (answer !== 'valid') return { state: answer }
      const vat = vatNumber?.trim()
      return { state: 'valid', identifier: vat ? { kind: 'vat_number', value: vat } : { kind: 'eori', value: eori?.trim() ?? '' } }
    },
  }
}

export async function runCartTestQuote(input: QuoteInput, options: CartTestOptions, sources: CartQuoteSources = shopSources()): Promise<Quote> {
  const { liveShipping, liveDuty, ...shop } = sources
  const live = options.providers === 'live'
  return quote(input, {
    ...shop,
    db,
    // One provider for one quote: what it remembers is of this run only.
    shipping: live ? liveShipping ?? calcuratesShippingProvider({ useDailyBudget: true }) : typedShipping(options.testShipping ?? []),
    duty: live ? liveDuty ?? dutifyDutyProvider({ useDailyBudget: true }) : typedDuty(options.testDuty),
    businessIds: typedBusinessId(options.testBusinessId ?? 'invalid'),
    dutyConfig: async () => (live && (await isDutyConfigStored()) ? readDutyConfig() : TEST_DUTY_CONFIG),
    euFeeConfig: async () => (live ? storedEuFeeConfig() : TEST_EU_FEE_CONFIG),
  })
}
