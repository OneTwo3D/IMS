import type { TaxCategory } from '@/app/generated/prisma/client'
import type { TaxRateCandidate } from '@/lib/tax/resolve-rate'
import type { BalanceFact, DutyQuote, ShippingOption } from '../providers/types'
import type { RulesFact } from '../rules/types'
import type { FreeShippingFact } from './free-shipping'
import type { CouponWhy } from './steps/coupons'
import type { EuFeeConfigFact } from './steps/duty-fees' // through the step, the one importer of the fee module
import type { LineRefusal } from './steps/lines'

/** Types of the cart quote: input, facts, working state and result. See docs/cart-engine.md. */

export const ENGINE_VERSION = 8

export type Money = string // decimal string, exactly 2 decimals, quote currency
export type ExactAmount = string // decimal string, quote currency, at least 2 decimals, never rounded: '13.47' or '13.473'

export type QuoteAddress = { country: string; state?: string | null; postcode?: string | null; city?: string | null; line1?: string | null; line2?: string | null; company?: string | null }

export type QuoteInput = {
  lines: { productId: string; quantity: number }[]
  customer: { kind: 'guest' } | { kind: 'customer'; customerId: string }
  customerType: 'private' | 'business'
  vatNumber: string | null
  eori: string | null
  shipTo: QuoteAddress | null
  billTo: QuoteAddress | null
  currency: string
  codes: string[]
  shippingOptionId: string | null
  pricedAt: string // ISO instant
  locale?: 'en' | 'de' | 'fr' | 'es' // language of option labels; absent is 'en'
}

export type ProviderResult<T> = { ok: true; value: T } | { ok: false; reason: 'timeout' | 'error' | 'unconfigured' | 'not_requested'; code: string }

export type IncompleteReason =
  | 'no_lines' | 'no_address' | 'product_unavailable' | 'no_exchange_rate' | 'unsupported_rule' | 'unsupported_coupon'
  | 'shipping_unavailable' | 'shipping_not_chosen' | 'shipping_option_unknown' | 'tax_rate_missing' | 'duty_unavailable' | 'balance_unavailable'

export const ADDRESS_PART_NAMES = ['country', 'state', 'postcode'] as const
export type AddressPart = (typeof ADDRESS_PART_NAMES)[number]

/**
 * What a reason is about, for a program to act on; the reason stays the stable code. A reason without something to point at has none, and one reason
 * can have several. Lines and codes are positions in `input.lines` and `input.codes`: a quote never holds an entered code.
 */
export type ReasonDetail =
  | { reason: 'product_unavailable' | 'no_exchange_rate'; line: number; productId: string; why: LineRefusal }
  | { reason: 'unsupported_coupon'; code: number; why: CouponWhy }
  | { reason: 'no_address' | 'shipping_unavailable' | 'tax_rate_missing'; missing: AddressPart[] }
  | { reason: 'shipping_option_unknown'; optionId: string }

export const PRICE_SOURCES = ['base', 'converted'] as const
export const FEE_KINDS = ['duty_flat', 'uhf', 'duty_fee'] as const // the stored SalesOrderLine.wclcFeeKind values
export const TAX_SCHEMES = ['domestic', 'eu_ioss', 'eu_ddp', 'eu_business', 'voec', 'export'] as const
export const DELIVERY_TERMS = ['DDP', 'DDU'] as const

export type QuoteLine = {
  productId: string; sku: string; description: string; quantity: number
  unitPrice: Money; priceSource: (typeof PRICE_SOURCES)[number]; onSale: boolean // 'base': the quote is in GBP; 'converted': GBP price × rate × (1 + surcharge)
  regularUnitPrice: Money // equals unitPrice unless onSale; rule percentages work on this one
  ruleDiscount: ExactAmount; couponDiscount: Money; net: ExactAmount // net = unitPrice × quantity − ruleDiscount − couponDiscount; ruleDiscount can be negative
  // The part of ruleDiscount that is a change of the item price; the shop shows it in the item price, not as a discount. An applyAs 'price' rule
  // lowers the price by it. A sale line that wins a cart-coupon rule goes back to its regular price, so there it is negative.
  rulePriceChange: ExactAmount
  taxRateId: string | null; taxRate: string | null // fraction, e.g. '0.2'; null where the VAT step could not tell the rate
  tax: string | null // 4 decimals: the tax that counts (rounded to the penny first where the quote rounds per line). Totals are summed from unrounded amounts, not from this
  hsCodes: string[]; countryOfOrigin: string | null; weightKg: string | null
  categoryIds: string[] // the product's own categories: what discount rules compare
  categoryIdsWithAncestors: string[] // those and every parent of them: what coupon restrictions compare
  virtual: boolean | null // the product's flag: never null in a complete quote. A checkout holds no stock for a virtual line
  voucher?: true // a gift card (`giftCardReading`, quote/gift-card.ts): the VAT decision of an order counts it as no goods
}

export type QuoteFee = {
  kind: (typeof FEE_KINDS)[number]
  label: string; net: Money; taxable: boolean; taxRateId: string | null
  taxRate: string | null; tax: string | null // both null where the fee is taxable and no rate is known, as on a line
  components: { duty: Money; tax: Money; handling: Money } | null
}

/**
 * `intrinsicValue` is the value of the goods that cross the border, in the quote's currency; `convertedValue` is what was compared with the threshold,
 * in its currency. For the EU that is the same value converted. FOR NORWAY IT IS NOT: there it is the value of the dearest single unit.
 */
export type TaxTreatment = {
  scheme: (typeof TAX_SCHEMES)[number]
  deliveryTerms: (typeof DELIVERY_TERMS)[number] | null
  destination: string; vatRemoved: boolean
  thresholdCurrency: 'EUR' | 'NOK' | null; intrinsicValue: Money | null; convertedValue: string | null
  // Where a threshold was judged, the rate it was judged with (threshold-currency units per one quote-currency unit), the date of the older of the
  // two stored rates and where they came from: the order's VAT stamp records them. A replayed order states a rate only.
  thresholdRate?: string; thresholdRateAsOf?: string; thresholdRateSource?: string
  // Where an EU business pays no VAT: which identifier was accepted. Never the number, which is personal data.
  acceptedIdKind?: 'eori' | 'vat_number'
}

export type QuoteTotals = {
  goodsSubtotal: Money; ruleDiscountTotal: Money; couponDiscountTotal: Money; goodsNet: Money
  shippingNet: Money; feesNet: Money
  taxByRate: { taxRateId: string | null; rate: string; tax: Money }[]; taxTotal: Money
}

export type CouponRejection = 'not_found' | 'expired' | 'minimum_spend' | 'maximum_spend' | 'not_applicable' | 'already_applied' | 'individual_use'

export type QuoteTraceEntry = { step: 1|2|3|4|5|6|7|8|9; code: string; detail: Record<string, string | number | boolean | null> }

type QuoteBody = {
  engineVersion: number; currency: string; pricedAt: string; fxRateToBase: string | null
  lines: QuoteLine[]; fees: QuoteFee[]
  shipping: { optionId: string; label: string; courierKey: string | null; net: Money; taxRateId: string | null; taxRate: string | null; tax: string | null } | null
  shippingOptions: ShippingOption[]
  treatment: TaxTreatment | null
  rejectedCodes: { index: number; reason: CouponRejection }[] // position in input.codes, never the code itself
  businessIdUnverified: boolean // VAT is removed for a business identifier that is accepted unchecked: a check by hand is owed
  trace: QuoteTraceEntry[]
}

export type CompleteQuote = QuoteBody & { status: 'complete'; totals: QuoteTotals & { grandTotal: Money }; credit: { applied: { index: number; amount: Money }[]; total: Money }; amountDue: Money }
export type IncompleteQuote = QuoteBody & { status: 'incomplete'; reasons: IncompleteReason[]; details: ReasonDetail[]; totals: Partial<QuoteTotals> }
export type Quote = CompleteQuote | IncompleteQuote

/** What the steps take and return. A step returns a new state and never changes the one it was given. */
export type QuoteState = Omit<QuoteBody, 'engineVersion' | 'currency' | 'pricedAt'> & {
  reasons: IncompleteReason[] // may repeat and be in any order; the result lists each once, in a fixed order
  details: ReasonDetail[] // in the order of the steps; the result keeps those of its reasons, in the order of the reasons
  acceptedCoupons: number[] // positions in input.codes, set when coupons are resolved; store credit among them is used as payment
  ordinaryCouponAccepted: boolean // set when coupons are resolved, before the discount rules run
  freeShippingByCoupon: boolean
  spendNotJudged: boolean // an accepted coupon's minimum or maximum spend could not be judged, for want of a VAT rate
  feesComplete: boolean // set by the duty step: every fee the quote owes is in `fees`
  totals: Partial<CompleteQuote['totals']>
  shippingNotNeeded: boolean // every line is virtual: there is no option to choose and the shipping is 0
  shippingNotAsked: boolean // the shipping provider was not asked, because a rule or coupon already rules a complete quote out
  credit: CompleteQuote['credit']
  amountDue: Money | null
}

export type QuoteStep = (state: QuoteState, input: QuoteInput, facts: QuoteFacts) => QuoteState

export type ProductFact = {
  productId: string; sku: string; name: string; type: string; lifecycleStatus: string; sellable: boolean
  ownLifecycleStatus?: string // only where the product's own status differs from the effective one above
  salesPriceBase: string | null; salePriceBase: string | null; salesPriceTaxInclusive: boolean; taxCategory: TaxCategory
  parentProductId: string | null // the VARIABLE parent; null for a simple product
  categoryIds: string[]; categoryIdsWithAncestors: string[]; brandIds: string[] // canonical shop term ids, as on QuoteLine; a variant carries its parent's
  hsCodes: string[]; countryOfOrigin: string | null; weightKg: string | null
  soldFree: boolean // the product's own mark: without it a price of 0 is refused
  lengthCm: string | null; widthCm: string | null; heightCm: string | null // lengthCm is Product.depthCm: the WooCommerce import stores the shop's length there
  shippingClass: string | null; originCodes: string[] | null; isBackorder: boolean
  virtual: boolean | null // the shop's own flag of this product or variation; null: not known
  giftCard?: boolean | null // Product.giftCard, the product's own mark; null or absent: nobody has said
}

// rate: 1 base unit = rate quote-currency units, exactly as fx_rates stores it (before any surcharge).
// surchargePercent: '0' when none; always '0' for the base currency
export type FxFact = { ok: true; rate: string; surchargePercent: string; asOf: string } | { ok: false }

/** Why the adapter could not express a coupon. A closed list, so that no free text (which could hold a code) reaches a trace. */
export type UnsupportedCouponWhy = 'discount_type' | 'item_limit' | 'per_user_limit' | 'other' | 'not_readable' // the last: the read failed

export type CouponFact = { index: number } & (
  | {
      state: 'found'; kind: 'percent' | 'fixed_cart' | 'fixed_product' | 'store_credit'; amount: string
      expiresAt: string | null; minimumSpend: string | null; maximumSpend: string | null
      productIds: string[]; excludedProductIds: string[]; categoryIds: string[]; excludedCategoryIds: string[]
      excludeSaleItems: boolean; individualUse: boolean; freeShipping: boolean
      origin: 'ordinary' | 'loyalty' // 'loyalty': a generated loyalty points coupon (code starts with wlr-)
      perCurrency: Record<string, { amount: string | null; minimumSpend: string | null; maximumSpend: string | null }> // a value here is used as it is; null and a missing currency fall back to conversion
      usageLimitReached: boolean; emailRestricted: boolean; modifiedAt: string | null
    }
  | { state: 'not_found' }
  | { state: 'unsupported'; why: UnsupportedCouponWhy }
)

// Threshold-currency units per one quote-currency unit. `asOf` and `source` are there for every gathered rate, and not for one a replay states.
export type ThresholdFxFact = { ok: true; currency: 'EUR' | 'NOK'; rate: string; asOf?: string; source?: string } | { ok: false }
// Which identifier counts, where one does. 'unverified': an EORI of valid format whose EU service could not be reached, accepted and to be checked by hand
// (owner's decision of 2026-12-08). 'unavailable': a VAT number whose service did not answer, which is not accepted.
export type BusinessIdFact =
  | { state: 'valid'; identifier: { kind: 'eori' | 'vat_number'; value: string } }
  | { state: 'unverified'; identifier: { kind: 'eori'; value: string } }
  | { state: 'invalid' | 'unavailable' | 'not_checked' }
export type DutyConfigFact = { ddpCountries: string[]; includeHandling: boolean | null; /* null: not set, and a duty fee is then refused */ transportMode: 'postal' | 'courier' | 'freight'; preferentialRates: boolean; exportCountry: string }
export type VatRoundingFact = 'at_subtotal' | 'per_line'

/** Everything a quote needs from outside, gathered before the calculation. */
export type QuoteFacts = {
  products?: ProductFact[]
  /** Set only by the comparison with past orders, never gathered: a price of 0 is taken as sold without the product's mark. */
  zeroPriceAsSold?: boolean
  fx?: FxFact
  thresholdFx?: ThresholdFxFact
  rules?: RulesFact
  customerRoles?: string[]
  coupons?: CouponFact[]
  taxRates?: TaxRateCandidate[]
  vatRounding?: VatRoundingFact
  shipping?: ProviderResult<ShippingOption[]>
  freeShipping?: FreeShippingFact
  duty?: ProviderResult<DutyQuote>
  balances?: ProviderResult<BalanceFact[]>
  businessId?: BusinessIdFact
  euFeeConfig?: EuFeeConfigFact // the shop's fee settings; needed for an EU destination, where {} means the module's defaults
  dutyConfig?: DutyConfigFact
  baseCurrency?: string
  /**
   * The comparison with the live shop only, never gathered and never set by a shop route: step 2 treats a sale item as the shop does, so that a rule
   * that wins a line works from the regular price even where that gives a higher price than the sale. Absent: the line sells at the lower of the two.
   */
  saleAgainstRule?: 'shop'
  /**
   * Replay of a past order only, never gathered: what each product's line came to on that order. Given, step 3 puts these amounts on the lines and
   * computes no discount. `subtotal`: after price-change rules, before discounts; `total`: after all discounts. Both without VAT, quote currency, with the decimals the order stores.
   */
  recordedLines?: { productId: string; subtotal: ExactAmount; total: ExactAmount }[]
}
