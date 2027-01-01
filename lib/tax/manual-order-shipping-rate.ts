import { EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE, pickExportZeroRateFor } from '@/lib/tax/export-shipping-zero-rate'
import { effectiveTaxRateFromComponents } from '@/lib/tax/tax-rate-components'

/**
 * WHICH VAT RATE THE SHIPPING (and fees) OF A MANUAL SALES ORDER TAKES when no order VAT rate is chosen. Pure and client-safe: the server writers and the sales order form call this one function, so the form shows what saving does.
 *  - An order VAT rate chosen, or no shipping: nothing to decide.
 *  - An export the zero-rated export rule already covers (lib/tax/export-order-zero-rate.ts): nothing to decide, that rule gives shipping its code.
 *  - Every charged goods line on the same VAT rate: shipping takes that rate, and it is stored as the order's VAT rate.
 *  - Anything else (different rates, a line with no rate, no charged line): refused. Never guessed, never split.
 */
export type ShippingRateLine = {
  /** True when the line charges something (its amount after line discount is above zero). */
  charged: boolean
  taxRateId: string | null
  /** The effective rate the line is priced at, as a fraction. */
  rate: number
  accountingTaxType: string | null
  reverseCharge: boolean
  /** A gift card on no VAT: money owed, not goods, so it says nothing about the shipping's rate. */
  giftCard?: boolean
}

export type ShippingRateCandidate = {
  id: string
  name: string
  rate: number
  accountingTaxType: string | null
  reverseCharge: boolean
  countryCode: string | null
  usedFor: string
  active: boolean
  components?: ReadonlyArray<{ name: string; rate: number; compoundOnPrevious: boolean; sortOrder: number; active?: boolean }>
}

export type ShippingRateDecision =
  /** `exportCovered`: there is shipping and no chosen rate, and the zero-rated export rule codes it. */
  | { kind: 'not-needed'; exportCovered?: true }
  | { kind: 'goods-rate'; taxRateId: string; name: string; rate: number }
  | { kind: 'refused'; message: string }

const CHOOSE = 'Choose the order\'s VAT Rate, which is then applied to shipping (or remove the shipping charge). Nothing was saved.'

const percent = (rate: number): string => `${Number((rate * 100).toFixed(2))}%`
const code = (type: string | null): string => (type ?? '').trim()
const sameRate = (a: { rate: number; accountingTaxType: string | null; reverseCharge: boolean }, b: { rate: number; accountingTaxType: string | null; reverseCharge: boolean }): boolean =>
  Math.abs(a.rate - b.rate) < 1e-9 && code(a.accountingTaxType) === code(b.accountingTaxType) && a.reverseCharge === b.reverseCharge
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

export function decideManualShippingRate(args: {
  orderRateChosen: boolean
  /** Shipping plus fees, as entered. */
  shippingAmount: number
  destinationCountry: string | null
  lines: ReadonlyArray<ShippingRateLine>
  rates: ReadonlyArray<ShippingRateCandidate>
}): ShippingRateDecision {
  if (args.orderRateChosen || !(args.shippingAmount > 0)) return { kind: 'not-needed' }
  const rates = args.rates.filter((r) => r.active).map((r) => ({
    ...r,
    rate: effectiveTaxRateFromComponents((r.components ?? []).filter((c) => c.active !== false)) ?? r.rate,
  }))

  // The export rule, on the same facts the invoice builder reads it from.
  const goods = args.lines.filter((l) => !l.giftCard)
  const exportCovered = goods.length > 0
    && goods.every((l) => l.rate === 0 && !l.reverseCharge && code(l.accountingTaxType) === EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE)
    && pickExportZeroRateFor(args.destinationCountry, rates) !== null
  if (exportCovered) return { kind: 'not-needed', exportCovered: true }

  const charged = goods.filter((l) => l.charged)
  if (charged.length === 0 && args.lines.some((l) => l.giftCard && l.charged)) return { kind: 'refused', message: `Shipping has no VAT rate: the only products charged are gift cards, which carry no VAT, so there is no goods rate for it to take. ${CHOOSE}` }
  if (charged.length === 0) return { kind: 'refused', message: `Shipping has no VAT rate: no product line on this order charges anything, so there is no goods rate for it to take. ${CHOOSE}` }
  if (charged.some((l) => !l.taxRateId)) return { kind: 'refused', message: `Shipping has no VAT rate: a product line has no VAT rate, so there is no single goods rate for shipping to take. ${CHOOSE}` }

  const named = charged.map((l) => ({ line: l, row: rates.find((r) => r.id === l.taxRateId) }))
  const first = charged[0]!
  if (charged.some((l) => !sameRate(l, first))) {
    const found = [...new Set(named.map((n) => `${n.row?.name ?? 'inactive rate'} ${percent(n.line.rate)}`))].sort(compareText)
    return { kind: 'refused', message: `Shipping has no VAT rate: the goods are on different VAT rates (${found.join(', ')}). ${CHOOSE}` }
  }

  // Reverse charge: a goods line is sent on the reverse-charge tax type, shipping on the order rate's own type. Taking the goods' rate would not treat shipping as the goods are treated, so it is not taken.
  if (first.reverseCharge) return { kind: 'refused', message: 'Shipping cannot take the goods\' rate on a reverse-charge order: it would not be sent on the reverse-charge tax type as the goods are. Charge shipping as a product line on the reverse-charge VAT rate and leave Shipping at 0, or choose the order\'s VAT Rate and check the tax type on the shipping. Nothing was saved.' }

  const row = named.flatMap((n) => (n.row && sameRate(n.row, first) ? [n.row] : [])).sort((a, b) => compareText(a.name, b.name) || compareText(a.id, b.id))[0]
  if (!row) {
    // Say what is actually so: the rate is gone, or it is there and the goods are being sent on something else (the codes a posted invoice keeps).
    const live = named.flatMap((n) => (n.row ? [{ row: n.row, line: n.line }] : []))[0]
    const why = !live
      ? 'the VAT rate on the goods lines is no longer active'
      : code(live.row.accountingTaxType) !== code(live.line.accountingTaxType)
        ? `the VAT rate "${live.row.name}" now has a different accounting tax type from the one the goods are sent on (a posted invoice keeps the tax type it was posted with)`
        : `the VAT rate "${live.row.name}" has changed since the goods lines were priced`
    return { kind: 'refused', message: `Shipping has no VAT rate: ${why}, so shipping cannot take it. ${CHOOSE}` }
  }
  // The order stores its VAT rate by NAME, and the invoice reads the code back by that name: every active rate of the name must say the same.
  if (rates.some((r) => r.name === row.name && !sameRate(r, row))) {
    return { kind: 'refused', message: `Shipping has no VAT rate: more than one active VAT rate is named "${row.name}" and they differ, so the goods rate cannot be stored for shipping. Rename one of them under Settings, or choose a different VAT Rate for the order. Nothing was saved.` }
  }
  return { kind: 'goods-rate', taxRateId: row.id, name: row.name, rate: row.rate }
}

/** The VAT Rate the sales order form opens with: the rate the order stores, if it is still active; else none (shipping is then taken from the products). Never inferred away from what is stored. */
export function editSelectedRateId(storedName: string | null, rates: ReadonlyArray<{ id: string; name: string; active: boolean }>): string {
  return rates.find((r) => r.active && r.name === storedName)?.id ?? ''
}

/**
 * The rate the form's Shipping (and fee) figures contain when prices include VAT: what they are rescaled FROM when the VAT Rate or "Incl. VAT" changes, which keeps their net.
 * Normally the form's header rate. An order saved with prices including VAT, whose stored rate cannot be selected any more, opens with figures grossed up by the STORED percentage, and they stay at it until a rate is picked;
 * the header rate is then the products' rate (or 0), which the figures do not contain.
 */
export function shippingAmountRate(args: {
  /** The order being edited, as it was opened; undefined for a new order. */
  opened: { pricesIncludeVat: boolean; taxRateName: string | null; taxRatePercent: number | null } | undefined
  rates: ReadonlyArray<{ id: string; name: string; active: boolean }>
  ratePicked: boolean
  headerRate: number
}): number {
  const { opened } = args
  if (!opened?.pricesIncludeVat || args.ratePicked || editSelectedRateId(opened.taxRateName, args.rates)) return args.headerRate
  const stored = opened.taxRatePercent ?? 0
  return opened.taxRateName || stored > 0 ? stored : args.headerRate
}

/** A gross figure moved from one VAT rate to another, keeping its net; to the cent, as the form holds it. */
export function rescaleGrossAmount(amount: number, fromRate: number, toRate: number): number {
  if (fromRate === toRate) return amount
  return Math.round(amount * ((1 + toRate) / (1 + fromRate)) * 100) / 100
}

/**
 * The form's preview of the decision for lines as it holds them, read from the rates the page holds (the active ones). A line on a rate the page does not hold (retired since the order was saved) cannot be judged here,
 * and the server may well accept it, so the form says nothing and leaves it to the server.
 */
export function previewShippingRate(args: {
  lines: ReadonlyArray<{ charged: boolean; taxRateId: string | null; rate: number; giftCard?: boolean }>
  rates: ReadonlyArray<ShippingRateCandidate>
  destinationCountry: string | null
  shippingAmount: number
}): ShippingRateDecision | { kind: 'server-decides' } {
  const rows = args.lines.map((l) => args.rates.find((r) => r.id === l.taxRateId))
  if (args.shippingAmount > 0 && args.lines.some((l, i) => l.taxRateId && !rows[i])) return { kind: 'server-decides' }
  return decideManualShippingRate({
    orderRateChosen: false,
    shippingAmount: args.shippingAmount,
    destinationCountry: args.destinationCountry,
    lines: args.lines.map((l, i) => {
      const row = rows[i]
      // The server prices a line on the rate as it is now, not on the figure the line was saved with.
      const current = row ? effectiveTaxRateFromComponents((row.components ?? []).filter((c) => c.active !== false)) ?? row.rate : l.rate
      return { charged: l.charged, taxRateId: l.taxRateId, rate: current, accountingTaxType: row?.accountingTaxType ?? null, reverseCharge: row?.reverseCharge ?? false, giftCard: l.giftCard }
    }),
    rates: args.rates,
  })
}

/** A short note, never a block, when the chosen VAT Rate (which shipping uses) is not the one rate all charged products share, or charges VAT on the shipping of a zero-rated export. */
export function shippingRateDifferenceNote(
  chosen: { name: string; rate: number; accountingTaxType: string | null } | undefined,
  goods: ShippingRateDecision | { kind: 'server-decides' } | null,
  rates: ReadonlyArray<ShippingRateCandidate>,
): string | null {
  if (chosen && goods?.kind === 'not-needed' && goods.exportCovered && chosen.rate > 0) return `The goods are zero-rated, shipping still has ${chosen.name} (${percent(chosen.rate)}). Choose "From the products" to zero-rate it.`
  if (!chosen || goods?.kind !== 'goods-rate') return null
  const row = rates.find((r) => r.id === goods.taxRateId)
  if (Math.abs(chosen.rate - goods.rate) < 1e-9 && code(chosen.accountingTaxType) === code(row?.accountingTaxType ?? null)) return null
  return `Shipping uses ${chosen.name} (${percent(chosen.rate)}), the products use ${goods.name} (${percent(goods.rate)}).`
}
