/**
 * THE EU VAT TREATMENT OF THE SALES INVOICE OF A STAMPED ORDER THAT DID NOT COME FROM WOOCOMMERCE (a webshop order). Pure: no database, no clock.
 *
 * The WooCommerce import decides an order's regime from WooCommerce's facts and then treats its invoice (lib/connectors/woocommerce/sync/eu-vat-invoice-treatment.ts). An
 * order IMS made itself was decided when it was made (the stamp and its basis, lib/domain/accounting/eu-vat-regime-stamp.ts), so here the route is READ from that stored
 * answer and nothing is decided again: a setting, rate or exchange rate changed since does not change it. The lines are built by the same `applyEuVatTreatment`, with the
 * same total check, and the payload carries the same marker, which the Xero poster checks before it sends anything.
 *
 * It refuses, and never guesses: a delivery country the order was not sold for (`movedDestination`), a basis it cannot read, an order whose tax no longer equals what was stamped (it was edited since), a missing account, a posting type
 * the stored Xero list cannot prove, a document that does not total the order.
 */
import { toIsoCountryCode } from '@/lib/countries'
import { EU27, normaliseDestination, SCHEME_DESTINATIONS } from '@/lib/domain/accounting/eu-vat-regime'
import type { RegimePolicy } from '@/lib/domain/accounting/eu-vat-regime-policy'
import type { StampedRegime, StoredEuVatRegimeBasis } from '@/lib/domain/accounting/eu-vat-regime-stamp'
import {
  applyEuVatTreatment, DESTINATION_LABEL, EU_VAT_TREATMENT_PAYLOAD_KEY, predictedUntaxedTotal, storedLineKindOf,
  type EuVatTreatmentAccounts, type EuVatTreatmentRoute, type TreatablePayload,
} from '@/lib/domain/accounting/eu-vat-treatment'
import { isStampedGiftCardLine } from '@/lib/domain/accounting/gift-card-lines'
import { hasImportedWooLink, type ShoppingLinkBasis } from '@/lib/domain/sales/imported-woo-link'
import { currencyMinorUnits, roundMoney, roundQuantity, toDecimal, type Decimal } from '@/lib/domain/math/decimal'

/** What the order stores about one of its lines, in the payload's line order. */
export type StampedOrderLine = { wclcFeeKind: string | null; productId: string | null; taxRateId: string | null; taxForeign: unknown; giftCard: boolean | null }

export type StampedOrderTreatmentArgs<P extends TreatablePayload> = {
  payload: P
  stamp: StampedRegime | null
  basis: StoredEuVatRegimeBasis | null
  lines: readonly StampedOrderLine[]
  accounts: EuVatTreatmentAccounts
  /** What the document must total: the order's total plus the store credit used on it. */
  orderTotal: string
  /** The order's stored tax total. */
  orderTax: string
  /** The order's stored header rate as a fraction ("0.19") and the id of that rate, used only to name the percentage on the VAT line. */
  orderRatePercent: string | null
  headerRateId: string | null
  /** The accounting connector in use. */
  connector: string | null
  /** The country the order is delivered to now (`deliveryCountry`), '' for none that is recognised. */
  destination: string
  /** The country a webshop checkout quoted the order for, or null where no quote says one. A scheme stamp holds its own. */
  soldTo: string | null
  /** The order's personal data has been erased: its addresses are gone, so there is no delivery country to compare. */
  erased: boolean
  /** The order is delivered and closed, so its address can no longer be edited. */
  delivered: boolean
  /** Why the scheme's posting type cannot be relied on (`storedSchemePostingTypeProblem`), or null. Read only on a scheme route. */
  schemePostingTypeProblem: string | null
  /** The regime settings in force now (`currentRegimePolicy`), recorded on the marker: the poster refuses a document prepared under others. */
  regimePolicy: RegimePolicy
}

/** What the refusal names, where it is a setting: an account, a posting type the stored Xero list cannot prove, the connector, or a landed-cost fee that carries VAT outside a scheme. */
export type MissingTreatmentSetting = keyof EuVatTreatmentAccounts | 'posting_type' | 'connector' | 'taxed_fee'

export type StampedOrderTreatment<P extends TreatablePayload> =
  | { kind: 'untouched' }
  | { kind: 'treated'; payload: P }
  | { kind: 'refused'; reason: string; missing?: MissingTreatmentSetting; statesWayOut?: true }

/** Where the settings are, as the menu shows it: the sidebar's Integrations, then Xero, then its Accounts tab. */
export const XERO_ACCOUNTS_PLACE = 'Integrations, Xero, Accounts'

/** The settings as the screen names them. */
export const TREATMENT_ACCOUNT_LABEL: Record<keyof EuVatTreatmentAccounts, string> = {
  ioss: 'EU IOSS/VOEC VAT collected', ddp: 'EU DDP charges collected', fee: 'EU landed-cost fees', rounding: 'Rounding Difference',
}

const notSet = (setting: keyof EuVatTreatmentAccounts) => ({
  kind: 'refused' as const, missing: setting, reason: `the "${TREATMENT_ACCOUNT_LABEL[setting]}" account is not set under ${XERO_ACCOUNTS_PLACE}, so the invoice cannot be built`,
})
const refused = (reason: string) => ({ kind: 'refused' as const, reason })
const blank = (value: string | null | undefined): boolean => (value ?? '').trim() === ''
const EDITED = 'the order has changed since its EU VAT treatment was recorded'
/** A stored fact that cannot be read is not mended by a refund or a new order, so the refusal says so instead. */
const unreadableFact = (what: string) => ({ ...refused(`${what}. Nothing on the order's screens can put this right: an administrator has to look at the stored order`), statesWayOut: true as const })

/** What a stamped order's delivery country is judged by, as stored. */
export const STAMPED_DESTINATION_SELECT = {
  euVatRegime: true, euVatLineAccount: true, euVatRegimeStampedAt: true, euVatRegimeBasis: true, status: true, erasedAt: true,
  shippingAddress: true, billingAddress: true, shoppingLinks: { select: { connector: true, handLinked: true } }, cartCheckout: { select: { frozenQuote: true } },
} as const

type StoredOrder = {
  euVatRegime: StampedRegime['regime']; euVatLineAccount: string | null; euVatRegimeStampedAt: Date | null; euVatRegimeBasis: unknown; status: string; erasedAt: Date | null
  shippingAddress: unknown; billingAddress: unknown; shoppingLinks: ShoppingLinkBasis[]; cartCheckout: { frozenQuote: unknown } | null
}

/** The facts of an order as stored; null for one without a stamp, and for one whose invoice the importer treats. */
export function storedDestinationFacts(order: StoredOrder): (DestinationFacts & { stamp: StampedRegime }) | null {
  if (!order.euVatRegimeStampedAt || hasImportedWooLink(order.shoppingLinks)) return null
  return {
    stamp: { regime: order.euVatRegime, vatAccount: order.euVatLineAccount, stampedAt: order.euVatRegimeStampedAt },
    basis: order.euVatRegimeBasis as StoredEuVatRegimeBasis | null,
    destination: deliveryCountry(order.shippingAddress, order.billingAddress),
    soldTo: (order.cartCheckout?.frozenQuote as { treatment?: { destination?: string } | null } | null | undefined)?.treatment?.destination ?? null,
    erased: order.erasedAt !== null,
    delivered: order.status === 'DELIVERED',
  }
}

function amount(value: unknown): Decimal | null {
  const text = String(value ?? '').trim()
  return /^-?\d+(\.\d+)?$/.test(text) ? toDecimal(text) : null
}

/** What an order's invoice needs from the settings before it can be treated. */
export type TreatmentNeed = {
  /** The accounting connector in use. */
  connector: string | null
  scheme: 'IOSS' | 'VOEC' | 'DDP' | null
  /** The order has a landed-cost fee line. */
  markedFees: boolean
  /** One of those lines carries VAT: outside a scheme there is no treatment for it. */
  taxedFee: boolean
  /** A rounding account is asked for. Whether a line is needed is known only once the document is built, so a checkout asks for the account beforehand, for every order. */
  rounding: boolean
  accounts: EuVatTreatmentAccounts
  /** Why the scheme's posting type cannot be relied on (`storedSchemePostingTypeProblem`), or null. */
  postingTypeProblem: string | null
}

/**
 * ARE THE CONNECTOR, THE ACCOUNTS AND THE POSTING TYPE THERE? One answer for the checkout, which asks before anything is paid, and for the invoice built in the
 * transaction that makes the order (`treatStampedOrderInvoice` and the queue).
 */
export function treatmentSetupProblem(need: TreatmentNeed): { reason: string; missing?: MissingTreatmentSetting } | null {
  // The treatment's lines and the poster's checks are Xero's: a document that needs them is not sent to another connector's books without them.
  if (need.connector !== 'xero') return { reason: 'the accounting connector in use is not Xero', missing: 'connector' }
  if (need.scheme === null && need.taxedFee) return { reason: 'a landed-cost fee carries VAT on an order outside a VAT scheme, so it cannot be posted as a fee without VAT', missing: 'taxed_fee' }
  if (need.scheme !== null) {
    const setting = need.scheme === 'DDP' ? 'ddp' : 'ioss'
    if (blank(need.accounts[setting])) return notSet(setting)
  }
  if (need.markedFees && blank(need.accounts.fee)) return notSet('fee')
  if (need.rounding && blank(need.accounts.rounding)) return notSet('rounding')
  if (need.scheme !== null && need.postingTypeProblem !== null) return { reason: need.postingTypeProblem, missing: 'posting_type' }
  return null
}

/** The percentage of the VAT line's text: only where every taxed line of the order is on one rate, and that rate is the order's own. */
function percentText(lines: readonly StampedOrderLine[], orderRatePercent: string | null, headerRateId: string | null): string {
  const taxed = new Set(lines.filter((line) => !amount(line.taxForeign)?.isZero()).map((line) => line.taxRateId ?? ''))
  const rate = amount(orderRatePercent)
  return taxed.size === 1 && headerRateId !== null && taxed.has(headerRateId) && rate !== null && rate.gt(0) ? ` ${Number(rate.times(100).toFixed(4))}%` : ''
}

/**
 * ONE ROUNDING LINE PER DOCUMENT. The Xero connector sends a unit price at four places and posts its own rounding line for what that loses; the treatment posts one for what
 * the document differs from the order. So a treated document that has passed the total check is carried at the four places sent, and its ONE rounding line is restated to cover
 * both: the connector then finds nothing left to add. Returns null where a line is needed and no rounding account is set.
 */
const UNIT_PLACES = 4
function atSentUnitPrices<P extends TreatablePayload>(payload: P, orderTotal: string, roundingAccount: string | null): { payload: P; roundingAdjustment: string | null } | null | 'unchanged' {
  const sent = payload.lines.map((line) => roundQuantity(line.unitAmount, UNIT_PLACES).toNumber())
  if (sent.every((unit, index) => unit === payload.lines[index]!.unitAmount)) return 'unchanged'
  const lines = payload.lines.flatMap((line, index) => (line.noTaxKind === 'rounding-difference' ? [] : [{ ...line, unitAmount: sent[index]! }]))
  const priced = predictedUntaxedTotal({ ...payload, lines })!
  const difference = roundMoney(orderTotal, payload.currency).minus(priced)
  if (difference.isZero()) return { payload: { ...payload, lines }, roundingAdjustment: null }
  if (blank(roundingAccount)) return null
  lines.push({ description: 'Rounding adjustment', quantity: 1, unitAmount: difference.toNumber(), accountCode: roundingAccount!.trim(), taxType: 'NONE', noTaxKind: 'rounding-difference' })
  return { payload: { ...payload, lines }, roundingAdjustment: difference.toFixed(currencyMinorUnits(payload.currency)) }
}

/**
 * THE DELIVERY COUNTRY, as the regime resolver reads it: the shipping address's, else the billing address's; a country written as a name is its code.
 * The same reading as the importer's update treatment (imported-order-invoice-treatment.ts), which does not export its own.
 */
export function deliveryCountry(shippingAddress: unknown, billingAddress: unknown): string {
  const of = (address: unknown) => {
    const country = (address as { country?: unknown } | null | undefined)?.country
    return typeof country === 'string' ? normaliseDestination(toIsoCountryCode(country) ?? country) : ''
  }
  return of(shippingAddress) || of(billingAddress)
}

/** Where a UK rate is due: the home area of a webshop quote (lib/domain/cart/quote/steps/tax-treatment.ts). Jersey and Guernsey are not in it. */
const UK_VAT_AREA: ReadonlySet<string> = new Set(['GB', 'IM'])

/**
 * IS THE ORDER NOW DELIVERED TO A COUNTRY ITS INVOICE WAS NOT MADE FOR? An edit that keeps the VAT total would otherwise post, or keep, the treatment of the
 * first country. Why, in words for staff with the way out, or null.
 *   - a scheme order: any other country than the stamp's (Monaco and Norway are each their own, as in the resolver);
 *   - an EU business sale: a country outside the EU-27;
 *   - any other order, which the stamp holds no country for: a home order leaving the UK VAT area; one sold abroad brought into it, or into a country the
 *     schemes cover (`SCHEME_DESTINATIONS`) from outside the EU, Norway being its own; and, sold abroad, no recognised country at all.
 * An erased order is not compared: its addresses are gone and cannot be written again, and a sale that was made is still invoiced, as it was sold.
 */
export type DestinationFacts = Pick<StampedOrderTreatmentArgs<TreatablePayload>, 'stamp' | 'basis' | 'destination' | 'soldTo' | 'erased' | 'delivered'>
export function movedDestination(args: DestinationFacts): string | null {
  const moved = movedParts(args)
  return moved === null ? null : `${moved.fact}. ${moved.advice}`
}

/** `movedDestination` in its two halves: what no longer matches, and what staff do about it. */
function movedParts(args: DestinationFacts): { fact: string; advice: string; back: string } | null {
  const { stamp, basis, destination } = args
  if (args.erased) return null
  const now = destination || 'no recognised country'
  const why = (sold: string, back: string) => ({
    back,
    fact: `${sold}, and its delivery address now names ${now}`,
    advice: args.delivered
      ? 'The address of a delivered order can no longer be edited, so the invoice has to be entered by hand in the accounting system'
      : `Set the delivery country back to ${back}, or refund the order and place a new one for the other address`,
  })
  if (stamp!.regime !== null) {
    const sold = normaliseDestination(basis?.scheme?.destination)
    // (A stamp with no country cannot be read: `storedRoute` says so.)
    return sold === '' || destination === sold ? null : why(`this order was sold under ${stamp!.regime} for delivery to ${sold}`, sold)
  }
  if (basis?.vatExemptB2b === true) return EU27.has(destination) ? null : why('this order was sold as a VAT-exempt EU business sale', 'an EU country')
  const sold = args.soldTo
  if (sold === null || destination === sold) return null
  const inEu = (country: string) => SCHEME_DESTINATIONS.has(country) && country !== 'NO'
  const holds = UK_VAT_AREA.has(sold)
    ? UK_VAT_AREA.has(destination)
    : destination !== '' && !UK_VAT_AREA.has(destination) && (!SCHEME_DESTINATIONS.has(destination) || (inEu(sold) && inEu(destination)))
  return holds ? null : why(`this order was sold for delivery to ${sold}`, sold)
}

/**
 * A sale outside a scheme that is no business sale is compared with the country its checkout quoted, and the stamp holds none: where no quote says
 * one either, nothing can be judged, so the invoice is refused rather than built for whatever the address says now. An erased order is not compared.
 */
function soldForUnreadable(args: DestinationFacts): boolean {
  return !args.erased && args.stamp!.regime === null && args.basis?.outcome === 'SKIP' && args.basis.vatExemptB2b === false && blank(args.soldTo)
}

const soldForRefusal = () => unreadableFact('the country the order was sold for cannot be read, so its invoice cannot be built or updated')

/** Why the delivery country alone refuses the invoice, or null: the country it was sold for cannot be read, or the order has moved (`movedDestination`). */
export function destinationRefusal(args: DestinationFacts): { reason: string; unreadable: boolean; fact: string | null; back: string | null } | null {
  if (soldForUnreadable(args)) return { reason: soldForRefusal().reason, unreadable: true, fact: null, back: null }
  const moved = movedParts(args)
  return moved === null ? null : { reason: `${moved.fact}. ${moved.advice}`, unreadable: false, fact: moved.fact, back: moved.back }
}

/**
 * THE GIFT CARDS OF THE ORDER ON NO VAT, whatever its route: line for line with the order's lines. A line so marked is left alone by the rest of the treatment.
 * Amounts are untouched, and the rate binding goes with the code it bound.
 */
export function withStampedGiftCards<P extends TreatablePayload>(payload: P, args: Pick<StampedOrderTreatmentArgs<P>, 'basis' | 'lines'>): P {
  if (!args.lines.some((line) => isStampedGiftCardLine(args.basis, line))) return payload
  return {
    ...payload,
    lines: payload.lines.map((line, index) => {
      const stored = args.lines[index]
      if (!stored || !isStampedGiftCardLine(args.basis, stored)) return line
      const card = { ...line, taxType: 'NONE', noTaxKind: 'gift-card-no-tax' as const }
      for (const key of ['taxRateId', 'taxRateBasis', 'postedFromRateId', 'postedFromRateBasis']) delete (card as Record<string, unknown>)[key]
      return card
    }),
  }
}

/**
 * IS THE INVOICE OF THIS STAMPED ORDER POSTED EXACTLY AS IT WAS BUILT (its gift cards apart, `withStampedGiftCards`)? Yes for an order outside a scheme, not a business sale, with no landed-cost fee and still delivered where it was sold for: nothing of the
 * treatment applies to it, so no setting, posting type or regime policy is read for it. Anything that cannot be read is no, and `treatStampedOrderInvoice` says why.
 */
export function stampedInvoiceIsBuiltAsItStands(args: DestinationFacts & Pick<StampedOrderTreatmentArgs<TreatablePayload>, 'lines' | 'orderTax'>): boolean {
  const { stamp, basis } = args
  return stamp !== null && stamp.regime === null && basis !== null && typeof basis === 'object' && basis.version === 1
    && basis.outcome === 'SKIP' && basis.vatExemptB2b === false && amount(args.orderTax) !== null
    && !args.lines.map(storedLineKindOf).includes('marked-fee') && movedDestination(args) === null && !soldForUnreadable(args)
}

/** The route the stored stamp and basis give, or why they give none. */
function storedRoute<P extends TreatablePayload>(args: StampedOrderTreatmentArgs<P>, stamp: StampedRegime): { route: EuVatTreatmentRoute } | StampedOrderTreatment<P> {
  const basis = args.basis
  const unreadable = unreadableFact('the EU VAT stamp of the order cannot be read, so its invoice cannot be built')
  if (basis === null || typeof basis !== 'object' || basis.version !== 1) return unreadable
  const tax = amount(args.orderTax)
  if (tax === null) return unreadableFact('the tax of the order cannot be read')
  if (basis.outcome === 'SKIP') {
    if (stamp.regime !== null || typeof basis.vatExemptB2b !== 'boolean') return unreadable
    if (!basis.vatExemptB2b) return { route: { kind: 'none' } }
    return tax.isZero() ? { route: { kind: 'b2b_zero_rate' } } : refused(`${EDITED}: it was a business sale without VAT and now carries ${args.orderTax}`)
  }
  const scheme = basis.scheme
  const vat = amount(scheme?.vatTotal)
  if (basis.outcome !== 'SCHEME' || stamp.regime === null || blank(stamp.vatAccount) || vat === null || blank(scheme?.destination) || blank(scheme?.schemePostingTaxType)) return unreadable
  if (!tax.eq(vat)) return refused(`${EDITED}: the VAT collected was ${scheme!.vatTotal} and the order now carries ${args.orderTax}`)
  const problem = treatmentSetupProblem({ connector: args.connector, scheme: stamp.regime, markedFees: false, taxedFee: false, rounding: false, accounts: args.accounts, postingTypeProblem: args.schemePostingTypeProblem })
  if (problem) return { kind: 'refused', ...problem }
  const setting = stamp.regime === 'DDP' ? 'ddp' : 'ioss'
  const configured = args.accounts[setting]
  if (configured!.trim() !== stamp.vatAccount!.trim()) {
    return { ...refused(`the order's VAT was recorded for account ${stamp.vatAccount}, and the "${TREATMENT_ACCOUNT_LABEL[setting]}" setting now names ${configured}. Set the account setting back to ${stamp.vatAccount}, then try again`), statesWayOut: true }
  }
  return {
    route: {
      kind: 'scheme', regime: stamp.regime, vatAccount: stamp.vatAccount!, vatAmount: scheme!.vatTotal, schemePostingTaxType: scheme!.schemePostingTaxType!,
      vatDescription: `${DESTINATION_LABEL[stamp.regime]} — ${scheme!.destination}${percentText(args.lines, args.orderRatePercent, args.headerRateId)}`,
    },
  }
}

export function treatStampedOrderInvoice<P extends TreatablePayload>(args: StampedOrderTreatmentArgs<P>): StampedOrderTreatment<P> {
  const { stamp, lines } = args
  if (stamp === null) return { kind: 'untouched' }
  if (soldForUnreadable(args)) return soldForRefusal()
  const moved = movedDestination(args)
  if (moved !== null) return { ...refused(moved), statesWayOut: true }
  const built = withStampedGiftCards(args.payload, args)
  if (stampedInvoiceIsBuiltAsItStands(args)) return built === args.payload ? { kind: 'untouched' } : { kind: 'treated', payload: built }
  const stored = storedRoute(args, stamp)
  if (!('route' in stored)) return stored
  const route = stored.route
  const lineKinds = lines.map(storedLineKindOf)
  const markedFees = lineKinds.includes('marked-fee')
  const taxedFee = lines.some((line, index) => lineKinds[index] === 'marked-fee' && amount(line.taxForeign ?? 0)?.isZero() !== true)
  const feeProblem = treatmentSetupProblem({ connector: args.connector, scheme: null, markedFees, taxedFee: route.kind !== 'scheme' && taxedFee, rounding: false, accounts: args.accounts, postingTypeProblem: null })
  if (feeProblem) return { kind: 'refused', ...feeProblem }
  const apply = (roundingAccount: string | null) => applyEuVatTreatment(built, {
    route, lineKinds, feeAccount: args.accounts.fee, roundingAccount, orderTotal: args.orderTotal,
    lineTax: lines.map((line) => String(line.taxForeign ?? 0)),
    schemePostingTypeProblem: route.kind === 'scheme' ? args.schemePostingTypeProblem : null,
  })
  const treated = apply(args.accounts.rounding)
  if (!treated.ok) {
    // Would a rounding account have been enough? Then that is the setting to name.
    if (blank(args.accounts.rounding) && apply('unset').ok) return notSet('rounding')
    return refused(treated.reason)
  }
  // Outside the scheme and business routes the lines keep their tax, and the connector's own rounding is the only one there is.
  const sent = route.kind === 'none' ? 'unchanged' : atSentUnitPrices(treated.payload, args.orderTotal, args.accounts.rounding)
  if (sent === null) return notSet('rounding')
  const document = sent === 'unchanged' ? treated.payload : sent.payload
  const roundingAdjustment = sent === 'unchanged' ? treated.applied.roundingAdjustment : sent.roundingAdjustment
  return {
    kind: 'treated',
    payload: {
      ...document,
      // No `taxBinding`: it is what the importer compares a HELD WooCommerce invoice with before releasing it, and no other order's invoice is held.
      [EU_VAT_TREATMENT_PAYLOAD_KEY]: {
        applied: true,
        route: treated.applied.route,
        regime: treated.applied.regime,
        orderTotal: args.orderTotal,
        schemePostingTaxType: route.kind === 'scheme' ? route.schemePostingTaxType : null,
        vatAccount: route.kind === 'scheme' ? route.vatAccount : null,
        feesRecoded: treated.applied.feesRecoded,
        roundingAdjustment,
        regimePolicy: args.regimePolicy,
      },
    },
  }
}
