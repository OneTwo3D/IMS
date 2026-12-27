/**
 * THE EU VAT TREATMENT OF AN UPDATE OF AN IMPORTED ORDER'S POSTED INVOICE (an order edit, an exchange).
 *
 * The update is built from the order's lines like any other, so on an IOSS, VOEC or DDP order it would carry the ordinary VAT codes and book the collected VAT as ordinary VAT.
 * This puts the order's own treatment back on it: the regime and VAT account from the write-once stamp, the figures from the stamp and the invoice that was posted, through the same pure
 * `applyEuVatTreatment` the importer uses. VAT collected at checkout cannot be changed here, so an update that would change it, or move the order to another country, is REFUSED (the caller
 * rolls the whole edit or exchange back). Where IMS has no evidence that it treated the invoice, the update is left exactly as it was built.
 */
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { currentRegimePolicy } from '@/lib/domain/accounting/eu-vat-regime-policy'
import { EU27, normaliseDestination } from '@/lib/domain/accounting/eu-vat-regime'
import {
  applyEuVatTreatment, EU_VAT_TREATMENT_PAYLOAD_KEY, ROUNDING_MINOR_UNITS_CAP, ROUNDING_MINOR_UNITS_PER_COMPONENT, storedLineKindOf,
  type EuVatTreatmentRoute, type TreatablePayload,
} from '@/lib/domain/accounting/eu-vat-treatment'
import { currencyMinorUnits, roundMoney, toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { storedSchemePostingTypeProblem } from '@/lib/connectors/xero/scheme-posting-check'
import { toIsoCountryCode } from '@/lib/countries'
import { hasImportedWooLink, type ShoppingLinkBasis } from './imported-woo-link'
import {
  isSchemeMarker, isTreatedMarker, readImportedInvoiceEvidence, treatmentMarkerOf, type EvidenceReader, type StampEvidence,
} from './imported-order-invoice-evidence'

export type ImportedOrderUpdateInput<P extends TreatablePayload> = {
  accountingInvoiceId: string
  /** The update as built from the order's lines; `lines` align with `order.lines`. */
  payload: P
  order: {
    id: string
    currency: string
    totalForeign: unknown
    storeCreditForeign: unknown
    taxForeign: unknown
    shippingAddress: unknown
    billingAddress: unknown
    shoppingLinks: ReadonlyArray<ShoppingLinkBasis>
    lines: ReadonlyArray<{ sku: string | null; productId: string | null; taxRateId: string | null; taxForeign: unknown; wclcFeeKind: string | null }>
  }
  feeAccount: string | null
  roundingAccount: string | null
}

export type ImportedOrderUpdateTreatment<P> =
  | { kind: 'untouched' }
  | { kind: 'treated'; payload: P }
  | { kind: 'refused'; reason: string }

const refused = (reason: string): { kind: 'refused'; reason: string } => ({ kind: 'refused', reason })
const evidenceMissing = (regime: string | null): { kind: 'refused'; reason: string } =>
  refused(withLedgerCheck(`This order was sold under ${regime ?? 'an EU VAT treatment'}, but IMS has no reliable record of how its invoice was posted, so it cannot build a correct update. Correct the invoice in Xero by hand.`))

type InvoiceLine = TreatablePayload['lines'][number]

const goodsLinesOf = (lines: unknown): InvoiceLine[] =>
  (Array.isArray(lines) ? (lines as InvoiceLine[]) : []).filter((line) => line.noTaxKind !== 'eu-vat-recovery' && line.noTaxKind !== 'rounding-difference')

function money(value: unknown, currency: string): string {
  return roundMoney(toDecimal(Number(value ?? 0)), currency).toFixed(currencyMinorUnits(currency))
}

/** Each line's quantity and net amount, order-independent. */
function lineMoney(lines: readonly InvoiceLine[], currency: string): string {
  return lines.map((l) => {
    const discount = l.discountAmount !== undefined && l.discountAmount > 0 ? toDecimal(l.discountAmount).toDecimalPlaces(2, 4) : toDecimal(0)
    return `${Number(l.quantity)}x${money(toDecimal(l.quantity).times(toDecimal(l.unitAmount)).minus(discount).toNumber(), currency)}`
  }).sort().join('|')
}

/** The rounding the treatment itself allows on a document of this many parts. */
function roundingAllowance(payload: TreatablePayload): Decimal {
  const components = payload.lines.length + (payload.shippingAmount ? 1 : 0) + (payload.discountAmount ? 1 : 0)
  const minor = toDecimal(1).div(toDecimal(10).pow(currencyMinorUnits(payload.currency)))
  return minor.times(Math.min(ROUNDING_MINOR_UNITS_CAP, Math.max(1, components * ROUNDING_MINOR_UNITS_PER_COMPONENT)))
}

/** True when the update charges the same money as the invoice that was posted: the same line amounts, shipping and discount, and the same total within rounding. */
function sameMoney(payload: TreatablePayload, original: Record<string, unknown>, orderTotal: string): boolean {
  const currency = payload.currency
  const postedTotal = Number(treatmentMarkerOf(original)?.orderTotal ?? Number.NaN)
  return Number.isFinite(postedTotal)
    && toDecimal(orderTotal).minus(toDecimal(postedTotal)).abs().lte(roundingAllowance(payload))
    && lineMoney(payload.lines, currency) === lineMoney(goodsLinesOf(original.lines), currency)
    && money(payload.shippingAmount, currency) === money(original.shippingAmount, currency)
    && money(payload.discountAmount, currency) === money(original.discountAmount, currency)
}

function destinationOf(address: unknown): string {
  const country = (address as { country?: unknown } | null | undefined)?.country
  return typeof country === 'string' ? normaliseDestination(toIsoCountryCode(country) ?? country) : ''
}

export async function treatImportedOrderUpdate<P extends TreatablePayload>(client: EvidenceReader, input: ImportedOrderUpdateInput<P>): Promise<ImportedOrderUpdateTreatment<P>> {
  const { order, payload, accountingInvoiceId } = input
  if (!hasImportedWooLink(order.shoppingLinks)) return { kind: 'untouched' }
  const { stamp, original, unlinkedScheme } = await readImportedInvoiceEvidence(client, order.id, accountingInvoiceId)
  const marker = treatmentMarkerOf(original)
  const currency = order.currency
  const orderTotal = toDecimal(Number(order.totalForeign ?? 0)).plus(toDecimal(Number(order.storeCreditForeign ?? 0))).toString()
  const orderVat = money(order.taxForeign, currency)

  const destination = destinationOf(order.shippingAddress) || destinationOf(order.billingAddress)

  let route: EuVatTreatmentRoute
  let postingTypeProblem: string | null = null
  if (stamp === null) {
    if (unlinkedScheme || isSchemeMarker(marker)) return evidenceMissing(typeof marker?.regime === 'string' ? marker.regime : null)
    if (!isTreatedMarker(marker)) return { kind: 'untouched' }
    if (marker?.route !== 'b2b_zero_rate') return refused(withLedgerCheck('This order\'s invoice carries landed-cost fees posted on their own account, and IMS cannot rebuild it. Correct the invoice in Xero by hand.'))
    if (!EU27.has(destination)) {
      return refused('This order\'s invoice is a VAT-exempt EU business sale and cannot be changed to a country outside the EU, or to an address with no recognised country.')
    }
    if (Number(orderVat) !== 0) {
      return refused(withLedgerCheck(`This order was invoiced as a VAT-exempt EU business sale. After this change it would carry ${orderVat} ${currency} of VAT, which that invoice cannot. If goods are being exchanged, refund what is returned and put the new items on a new order. If the VAT exemption is no longer right, credit the order and place it again with VAT.`))
    }
    route = { kind: 'b2b_zero_rate' }
  } else {
    // An invoice IMS did not post (Xeroom, or linked by hand) has no create to build from: left as it was built.
    if (original === null) return unlinkedScheme ? evidenceMissing(stamp.regime) : { kind: 'untouched' }
    const problem = stampProblem(stamp, original)
    if (problem !== null) return problem
    if (destination !== normaliseDestination(stamp.destination)) {
      return refused(`This order was sold under ${stamp.regime} for delivery to ${normaliseDestination(stamp.destination)}. Its invoice cannot be changed to another country.`)
    }
    const collected = money(stamp.vatTotal, currency)
    // A change of no money (a note, an address line) whose re-pricing rounds the VAT a minor unit or so apart keeps the VAT already collected.
    const onlyRounding = toDecimal(orderVat).minus(toDecimal(collected)).abs().lte(roundingAllowance(payload)) && sameMoney(payload, original, orderTotal)
    if (orderVat !== collected && !onlyRounding) {
      return refused(`This order was sold under ${stamp.regime} and its invoice carries ${collected} ${currency} of VAT collected at checkout. After this change the VAT would be ${orderVat}, and IMS cannot change VAT already collected under the scheme. Refund what is returned and put the new items on a new order.`)
    }
    const postingType = stamp.schemePostingTaxType ?? (typeof marker?.schemePostingTaxType === 'string' ? marker.schemePostingTaxType.trim() : '')
    if (postingType === '') return evidenceMissing(stamp.regime)
    postingTypeProblem = await storedSchemePostingTypeProblem(postingType, new Date(), client as unknown as Parameters<typeof storedSchemePostingTypeProblem>[2])
    const posted = (Array.isArray(original.lines) ? (original.lines as InvoiceLine[]) : []).find((line) => line.noTaxKind === 'eu-vat-recovery')
    route = {
      kind: 'scheme',
      regime: stamp.regime as 'IOSS' | 'VOEC' | 'DDP',
      vatAccount: stamp.vatAccount!,
      vatAmount: collected,
      schemePostingTaxType: postingType,
      vatDescription: posted?.description ?? `${stamp.regime} VAT collected — ${normaliseDestination(stamp.destination)}`,
    }
  }

  // A gift card or voucher line stays on No VAT: the posted invoice says which items those were.
  const giftCards = new Set(goodsLinesOf(original?.lines).filter((line) => line.noTaxKind === 'gift-card-no-tax').map((line) => String(line.itemCode ?? '')).filter((sku) => sku !== ''))
  const treated = applyEuVatTreatment(payload, {
    route,
    lineKinds: order.lines.map((line) => storedLineKindOf(line)),
    feeAccount: input.feeAccount,
    roundingAccount: input.roundingAccount,
    orderTotal,
    lineTax: order.lines.map((line) => String(line.taxForeign ?? 0)),
    schemePostingTypeProblem: postingTypeProblem,
    operatorGiftCardLines: order.lines.map((line) => line.sku !== null && giftCards.has(line.sku) && !line.taxRateId && Number(line.taxForeign ?? 0) === 0),
  })
  if (!treated.ok) return refused(`The updated invoice cannot be given its EU VAT treatment: ${treated.reason}.`)
  return {
    kind: 'treated',
    payload: {
      ...treated.payload,
      [EU_VAT_TREATMENT_PAYLOAD_KEY]: {
        applied: true,
        route: treated.applied.route,
        regime: treated.applied.regime,
        orderTotal,
        schemePostingTaxType: route.kind === 'scheme' ? route.schemePostingTaxType : null,
        vatAccount: route.kind === 'scheme' ? route.vatAccount : null,
        feesRecoded: treated.applied.feesRecoded,
        roundingAdjustment: treated.applied.roundingAdjustment,
        regimePolicy: await currentRegimePolicy(),
      },
    },
  }
}

/** The stamp and the posted create must tell the same story: same regime, same VAT account, and a VAT line that carries the stamped VAT. */
function stampProblem(stamp: StampEvidence, original: Record<string, unknown>): { kind: 'refused'; reason: string } | null {
  const marker = treatmentMarkerOf(original)
  if (!isSchemeMarker(marker) || marker!.regime !== stamp.regime) return evidenceMissing(stamp.regime)
  if (stamp.vatAccount === null || String(marker!.vatAccount ?? '').trim() !== stamp.vatAccount) return evidenceMissing(stamp.regime)
  if (stamp.destination === null || stamp.vatTotal === null || !Number.isFinite(Number(stamp.vatTotal))) return evidenceMissing(stamp.regime)
  const line = (Array.isArray(original.lines) ? (original.lines as InvoiceLine[]) : []).find((l) => l.noTaxKind === 'eu-vat-recovery')
  const currency = String(original.currency ?? '')
  if (!line || money(line.unitAmount, currency) !== money(stamp.vatTotal, currency)) return evidenceMissing(stamp.regime)
  return null
}
