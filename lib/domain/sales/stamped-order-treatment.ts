/**
 * THE EU VAT TREATMENT OF THE SALES INVOICE OF A STAMPED ORDER THAT DID NOT COME FROM WOOCOMMERCE (a webshop order). Pure: no database, no clock.
 *
 * The WooCommerce import decides an order's regime from WooCommerce's facts and then treats its invoice (lib/connectors/woocommerce/sync/eu-vat-invoice-treatment.ts). An
 * order IMS made itself was decided when it was made (the stamp and its basis, lib/domain/accounting/eu-vat-regime-stamp.ts), so here the route is READ from that stored
 * answer and nothing is decided again: a setting, rate or exchange rate changed since does not change it. The lines are built by the same `applyEuVatTreatment`, with the
 * same total check, and the payload carries the same marker, which the Xero poster checks before it sends anything.
 *
 * It refuses, and never guesses: a basis it cannot read, an order whose tax no longer equals what was stamped (it was edited since), a missing account, a posting type
 * the stored Xero list cannot prove, a document that does not total the order.
 */
import type { RegimePolicy } from '@/lib/domain/accounting/eu-vat-regime-policy'
import type { StampedRegime, StoredEuVatRegimeBasis } from '@/lib/domain/accounting/eu-vat-regime-stamp'
import {
  applyEuVatTreatment, DESTINATION_LABEL, EU_VAT_TREATMENT_PAYLOAD_KEY, predictedUntaxedTotal, storedLineKindOf,
  type EuVatTreatmentAccounts, type EuVatTreatmentRoute, type TreatablePayload,
} from '@/lib/domain/accounting/eu-vat-treatment'
import { currencyMinorUnits, roundMoney, roundQuantity, toDecimal, type Decimal } from '@/lib/domain/math/decimal'

/** What the order stores about one of its lines, in the payload's line order. */
export type StampedOrderLine = { wclcFeeKind: string | null; productId: string | null; taxRateId: string | null; taxForeign: unknown }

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
  /** The order's stored header rate as a fraction ("0.19"), used only to name the percentage on the VAT line. */
  orderRatePercent: string | null
  /** Why the scheme's posting type cannot be relied on (`storedSchemePostingTypeProblem`), or null. Read only on a scheme route. */
  schemePostingTypeProblem: string | null
  /** The regime settings in force now (`currentRegimePolicy`), recorded on the marker: the poster refuses a document prepared under others. */
  regimePolicy: RegimePolicy
}

/** The setting whose absence is the refusal, where that is what it is. */
export type MissingTreatmentSetting = keyof EuVatTreatmentAccounts

export type StampedOrderTreatment<P extends TreatablePayload> =
  | { kind: 'untouched' }
  | { kind: 'treated'; payload: P }
  | { kind: 'refused'; reason: string; missing?: MissingTreatmentSetting }

/** The settings as the screen names them (Settings > Accounting). */
export const TREATMENT_ACCOUNT_LABEL: Record<MissingTreatmentSetting, string> = {
  ioss: 'EU IOSS/VOEC VAT collected', ddp: 'EU DDP charges collected', fee: 'EU landed-cost fees', rounding: 'Rounding Difference',
}

const notSet = (setting: MissingTreatmentSetting) => ({
  kind: 'refused' as const, missing: setting, reason: `the "${TREATMENT_ACCOUNT_LABEL[setting]}" account is not set in Settings > Accounting, so the invoice cannot be built`,
})
const refused = (reason: string) => ({ kind: 'refused' as const, reason })
const blank = (value: string | null | undefined): boolean => (value ?? '').trim() === ''
const EDITED = 'the order has changed since its EU VAT treatment was recorded'

function amount(value: unknown): Decimal | null {
  const text = String(value ?? '').trim()
  return /^-?\d+(\.\d+)?$/.test(text) ? toDecimal(text) : null
}

/** The percentage of the VAT line's text: only where every taxed line of the order is on one rate and the order stores it. */
function percentText(lines: readonly StampedOrderLine[], orderRatePercent: string | null): string {
  const taxed = new Set(lines.filter((line) => !amount(line.taxForeign)?.isZero()).map((line) => line.taxRateId ?? ''))
  const rate = amount(orderRatePercent)
  return taxed.size === 1 && !taxed.has('') && rate !== null && rate.gt(0) ? ` ${Number(rate.times(100).toFixed(4))}%` : ''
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

/** The route the stored stamp and basis give, or why they give none. */
function storedRoute<P extends TreatablePayload>(args: StampedOrderTreatmentArgs<P>, stamp: StampedRegime): { route: EuVatTreatmentRoute } | StampedOrderTreatment<P> {
  const basis = args.basis
  const unreadable = refused('the EU VAT stamp of the order cannot be read, so its invoice cannot be built')
  if (basis === null || typeof basis !== 'object' || basis.version !== 1) return unreadable
  const tax = amount(args.orderTax)
  if (tax === null) return refused('the tax of the order cannot be read')
  if (basis.outcome === 'SKIP') {
    if (stamp.regime !== null || typeof basis.vatExemptB2b !== 'boolean') return unreadable
    if (!basis.vatExemptB2b) return { route: { kind: 'none' } }
    return tax.isZero() ? { route: { kind: 'b2b_zero_rate' } } : refused(`${EDITED}: it was a business sale without VAT and now carries ${args.orderTax}`)
  }
  const scheme = basis.scheme
  const vat = amount(scheme?.vatTotal)
  if (basis.outcome !== 'SCHEME' || stamp.regime === null || blank(stamp.vatAccount) || vat === null || blank(scheme?.destination) || blank(scheme?.schemePostingTaxType)) return unreadable
  if (!tax.eq(vat)) return refused(`${EDITED}: the VAT collected was ${scheme!.vatTotal} and the order now carries ${args.orderTax}`)
  const setting = stamp.regime === 'DDP' ? 'ddp' : 'ioss'
  const configured = args.accounts[setting]
  if (blank(configured)) return notSet(setting)
  if (configured!.trim() !== stamp.vatAccount!.trim()) {
    return refused(`the order's VAT was recorded for account ${stamp.vatAccount}, and the "${TREATMENT_ACCOUNT_LABEL[setting]}" setting now names ${configured}`)
  }
  return {
    route: {
      kind: 'scheme', regime: stamp.regime, vatAccount: stamp.vatAccount!, vatAmount: scheme!.vatTotal, schemePostingTaxType: scheme!.schemePostingTaxType!,
      vatDescription: `${DESTINATION_LABEL[stamp.regime]} — ${scheme!.destination}${percentText(args.lines, args.orderRatePercent)}`,
    },
  }
}

export function treatStampedOrderInvoice<P extends TreatablePayload>(args: StampedOrderTreatmentArgs<P>): StampedOrderTreatment<P> {
  const { stamp, lines } = args
  if (stamp === null) return { kind: 'untouched' }
  const stored = storedRoute(args, stamp)
  if (!('route' in stored)) return stored
  const route = stored.route
  const lineKinds = lines.map(storedLineKindOf)
  const markedFees = lineKinds.includes('marked-fee')
  // An order outside the scheme with no landed-cost fee is posted exactly as it was built.
  if (route.kind === 'none' && !markedFees) return { kind: 'untouched' }
  if (markedFees && blank(args.accounts.fee)) return notSet('fee')
  const giftCards = new Set(args.basis!.giftCardProductIds ?? [])
  const apply = (roundingAccount: string | null) => applyEuVatTreatment(args.payload, {
    route, lineKinds, feeAccount: args.accounts.fee, roundingAccount, orderTotal: args.orderTotal,
    lineTax: lines.map((line) => String(line.taxForeign ?? 0)),
    schemePostingTypeProblem: route.kind === 'scheme' ? args.schemePostingTypeProblem : null,
    operatorGiftCardLines: lines.map((line) => line.productId !== null && giftCards.has(line.productId) && amount(line.taxForeign)?.isZero() === true),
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
