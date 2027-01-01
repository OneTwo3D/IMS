/**
 * WHAT AN IMS-MADE CUSTOMER DOCUMENT IS BUILT FROM: the posted ledger entry (number, lines, VAT, total, rate) and the order's language, addresses
 * and wording, turned into the renderer's input. Pure: no database, no clock. Refuses, rather than draws, whenever the ledger's figures differ
 * from IMS's or do not add up. Shared with credit notes (a credit note passes its own figures to compare and `kind`).
 */
import { createHash } from 'node:crypto'

import { Prisma } from '@/app/generated/prisma/client'
import { PLUGIN_VALUE_TOLERANCE } from '@/lib/domain/accounting/eu-vat-regime'
import { ROUNDING_ADJUSTMENT_DESCRIPTION, ROUNDING_REVERSED_DESCRIPTION } from '@/lib/domain/accounting/eu-vat-shadow-compare'
import type { CustomerDocumentInput, DocumentLine, DocumentParty } from '@/lib/domain/customer-documents/model'
import { buildCustomerDocument, namedFeeKind } from '@/lib/domain/customer-documents/model'
import type { VatCase } from '@/lib/domain/customer-documents/vat-wording'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { customerLineText } from '@/lib/domain/sales/line-wording'
import { isFeeLine, isGiftCardLine } from '@/lib/domain/sales/order-figures'
import { isEuDestination, isExportDestination } from '@/lib/tax/export-shipping-zero-rate'
import type { PostedLedgerDocument, PostedLedgerLine } from './ledger-document'

export type ImsDocumentOrderLine = {
  sku: string | null
  description: string
  customerDescription: string | null
  /** Set on a landed-cost fee (import duty, customs fee). */
  wclcFeeKind?: string | null
  /** With `sku` and `wclcFeeKind`: what tells a fee line from goods (`isFeeLine`). */
  productId?: string | null
  externalLineItemId?: number | null
  /** The line's own mark, else its product's (`withProductGiftCardMark`). */
  giftCard?: boolean | null
}

/** What IMS holds about the order, and what the document is compared with. */
export type ImsDocumentOrder = {
  /** The number the order's invoice carries. */
  documentNumber: string
  orderNumber: string
  language: string | null
  currency: string
  /** The gross the ledger entry must state, and its VAT (an invoice) or what it states without VAT, rounding lines apart (a credit note). */
  expectedGross: string
  expectedVat?: string
  expectedNet?: string | null
  customerName: string | null
  customerVatNumber: string | null
  paid: boolean
  billingAddress: unknown
  shippingAddress: unknown
  lines: ImsDocumentOrderLine[]
  /** The regime stamp: 'IOSS', 'VOEC', 'DDP' or null, with the account of the one VAT line and the zero-rated type goods post on. `rate` is used where that line names none. */
  scheme: {
    regime: string
    vatAccount: string
    postingTaxType: string
    rate?: string | null
    /** IOSS: what the shop recorded at the sale about the goods in euro (recordedEuroGoods). */
    euroGoods?: RecordedEuroGoods | null
  } | null
  /**
   * CREDIT NOTE ONLY. The refund's lines. A posted line is then named by the ORDER line of the refund line that carries its text, or by its kind,
   * and never by its own text: a person may have typed that, or it may be the reason of the refund.
   */
  refundLines?: { description: string; lineKind: string | null; orderLine: ImsDocumentOrderLine | null }[]
}

export type ImsDocumentContext = {
  kind: 'invoice' | 'credit-note'
  creditsInvoiceNumber?: string
  seller: CustomerDocumentInput['seller']
  baseCurrency: string
  /** Fraction per ledger tax type ("0.2"), from the stored ledger tax-rate list. */
  ratesByTaxType: ReadonlyMap<string, string>
  /** The ledger type a reverse-charged line posts on, when one is configured. */
  reverseChargeTaxType: string | null
  /** The accounts a rounding line posts on, where any is known. */
  roundingAccounts?: ReadonlySet<string>
}

export type ImsDocumentBuild = { ok: true; input: CustomerDocumentInput } | { ok: false; reason: string }

/** Rounding difference between the ledger and IMS that is still the same figure. */
export const FIGURE_TOLERANCE = 0.02

/** The goods value without VAT as the shop recorded it at the sale: in euro, and the same goods in the order currency. */
export type RecordedEuroGoods = { eur: string; goods: string }

const PLAIN_DECIMAL = /^\d+(\.\d+)?$/

/**
 * FROM THE REGIME STAMP (`euVatRegimeBasis`), the storefront's own conversion at checkout and nothing else: `scheme.pluginFx`
 * (`_o3d_ioss_fx_rate`, `_o3d_ioss_fx_pair` "GBP>EUR" = euro per one pound, `_o3d_ioss_threshold_value` = the goods in euro at that rate,
 * lib/domain/accounting/eu-vat-regime.ts). The recorded euro figure is printed as it is: nothing is converted here. `scheme.fx`, IMS's own
 * order-date rate, is not what the shop recorded and is never used. Null where the shop recorded nothing, or for another pair.
 *
 * The recorded value must be that of ALL the goods: the regime check also accepts one that leaves out lines with no gift-card flag (they may
 * be vouchers), and such a value beside the whole of the goods would state too little. So it is given only where it is `intrinsicValue` at the
 * recorded rate, within the same rounding the regime check allows.
 */
export function recordedEuroGoods(basis: unknown, currency: string): RecordedEuroGoods | null {
  const scheme = (basis as { scheme?: { thresholdCurrency?: unknown; intrinsicValue?: unknown; pluginFx?: { recorded?: unknown; rate?: unknown; pair?: unknown; thresholdValue?: unknown } } } | null)?.scheme
  const fx = scheme?.pluginFx
  if (scheme?.thresholdCurrency !== 'EUR' || fx?.recorded !== true || fx.pair !== `${currency.toUpperCase()}>EUR` || currency.toUpperCase() === 'EUR') return null
  const eur = clean(fx.thresholdValue)
  const goods = clean(scheme.intrinsicValue)
  const rate = clean(fx.rate)
  if (![eur, goods, rate].every((figure) => PLAIN_DECIMAL.test(figure)) || !toDecimal(eur).gt(0)) return null
  if (!close(cents(toDecimal(goods).mul(rate)), toDecimal(eur), Number(PLUGIN_VALUE_TOLERANCE))) return null
  return { eur: toDecimal(eur).toFixed(2), goods }
}

const ZERO = () => new Prisma.Decimal(0)
const clean = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
const close = (a: Decimal, b: Decimal, tolerance = FIGURE_TOLERANCE): boolean => a.sub(b).abs().lte(tolerance)
const cents = (value: Decimal): Decimal => value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)

type Address = { lines: string[]; country: string }

function address(value: unknown): Address {
  const a = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const town = [clean(a.postcode), clean(a.city)].filter(Boolean).join(' ')
  return { lines: [clean(a.line1), clean(a.line2), town, clean(a.county)].filter(Boolean), country: clean(a.country).toUpperCase() }
}

/**
 * The fingerprint of the ledger ENTRY: what an issued document states. A change of it is an amendment. Payment state is not part of it, so a
 * payment never re-issues an invoice.
 */
export function ledgerDocumentKey(doc: PostedLedgerDocument): string {
  const status = doc.status.toUpperCase()
  return createHash('sha256').update(JSON.stringify([
    doc.id, doc.number, status === 'PAID' ? 'AUTHORISED' : status, doc.date, doc.dueDate, doc.currency, doc.currencyRate, doc.amountsInclusive,
    doc.subTotal, doc.totalTax, doc.total,
    doc.lines.map((l) => [l.description, l.quantity, l.lineAmount, l.taxAmount, l.taxType, l.accountCode, l.itemCode]),
  ])).digest('hex')
}

type Figures = { line: PostedLedgerLine; net: Decimal; vat: Decimal; rate: string | null }

function isSchemeVatLine(line: PostedLedgerLine, scheme: NonNullable<ImsDocumentOrder['scheme']>): boolean {
  return line.accountCode.trim() === scheme.vatAccount.trim() && line.taxType.trim().toUpperCase() === 'NONE' && /VAT collected/i.test(line.description)
}

/**
 * The scheme's VAT sits in Xero as one untaxed line (lib/domain/accounting/eu-vat-treatment.ts) beside goods on a zero-rated type. Printed as what
 * it is: VAT at the destination rate named on that line, shared over the goods lines.
 */
function shareSchemeVat(lines: Figures[], vatLine: PostedLedgerLine, scheme: NonNullable<ImsDocumentOrder['scheme']>): string | null {
  const percent = /(\d+(?:\.\d+)?)\s*%\s*$/.exec(vatLine.description.trim())?.[1] ?? (scheme.rate ? toDecimal(scheme.rate).mul(100).toFixed() : null)
  if (!percent) return `the ${scheme.regime} VAT line names no single rate ("${vatLine.description}"), so its VAT cannot be shown per line`
  const rate = toDecimal(percent).div(100)
  const collected = toDecimal(vatLine.lineAmount)
  const taxed = lines.filter((f) => f.line.taxType === scheme.postingTaxType)
  let shared = ZERO()
  for (const figure of taxed) {
    figure.rate = rate.toFixed()
    figure.vat = cents(figure.net.mul(rate))
    shared = shared.add(figure.vat)
  }
  const residual = collected.sub(shared)
  if (taxed.length === 0 || residual.abs().gt(0.01 * taxed.length + 0.01)) {
    return `the ${scheme.regime} VAT line (${collected.toFixed(2)}) is not ${percent}% of the goods and delivery on the ledger entry`
  }
  const largest = taxed.reduce((best, f) => (f.net.abs().gt(best.net.abs()) ? f : best))
  largest.vat = largest.vat.add(residual)
  return null
}

function vatCaseOf(order: ImsDocumentOrder, doc: PostedLedgerDocument, context: ImsDocumentContext, destination: string, vat: Decimal): VatCase {
  if (order.scheme?.regime === 'IOSS') return 'eu-ioss'
  if (order.scheme?.regime === 'VOEC') return 'no-voec'
  if (order.scheme?.regime === 'DDP') return 'eu-ddp'
  if (context.reverseChargeTaxType && doc.lines.some((l) => l.taxType === context.reverseChargeTaxType)) return 'reverse-charge'
  if (!vat.isZero()) return 'uk'
  if (isEuDestination(destination)) return clean(order.customerVatNumber) ? 'eu-business' : 'export'
  return isExportDestination(destination) ? 'export' : 'uk'
}

/** The goods' amounts without VAT that are not a rounding line or an import charge: what IMS's own net figure is compared with. */
export function netApartFromRounding(lines: DocumentLine[]): Decimal {
  return lines.reduce((sum, line) => (line.kind === 'rounding' || line.kind === 'import-charges' ? sum : sum.add(toDecimal(line.net))), ZERO())
}

/**
 * What the document states as the tax collected, as the order holds it (`taxForeign`): its VAT, plus the import VAT and duty a DDP document
 * prints as a charge of its own.
 */
export function statedTax(input: Pick<CustomerDocumentInput, 'lines' | 'totals'>): Decimal {
  return input.lines.reduce((sum, line) => (line.kind === 'import-charges' ? sum.add(toDecimal(line.net)) : sum), toDecimal(input.totals.vat))
}

/**
 * DDP: a landed-cost fee of the order (import duty, customs fee), which the ledger writer posts untaxed beside the scheme line. Known by the
 * order's own mark on the line that carries the text, never by the text alone: where an unmarked line carries it too, it is not decided.
 */
function isLandedCostFee(line: PostedLedgerLine, order: ImsDocumentOrder): boolean {
  if (order.scheme?.regime !== 'DDP' || line.taxType.trim().toUpperCase() !== 'NONE') return false
  const text = clean(line.description)
  const sources = order.refundLines
    ? order.refundLines.filter((l) => clean(l.description) === text).map((l) => l.orderLine)
    : order.lines.filter((l) => clean(l.description) === text)
  return text !== '' && sources.length > 0 && sources.every((l) => Boolean(clean(l?.wclcFeeKind)))
}

/** A goods line of a scheme entry, or a discount on goods, as the ledger writer words them. Fees, delivery and rounding are not goods. */
function isGoodsValueLine(line: PostedLedgerLine): boolean {
  const text = clean(line.description)
  return Boolean(clean(line.itemCode)) || text === 'Order discount' || text.startsWith('Coupon discount: ')
}

/** Rounding per line: half a minor unit each, and never less than the tolerance of one figure. */
export function netTolerance(lineCount: number): number {
  return Math.max(FIGURE_TOLERANCE, 0.005 * lineCount)
}

type CreditLineName = { kind: NonNullable<DocumentLine['kind']>; description?: string; sku?: string | null }

const isGiftCard = (line: ImsDocumentOrderLine): boolean => isGiftCardLine({ giftCard: line.giftCard ?? null })

/**
 * What the order lines behind a printed item say about it: the fee kind it is named after (only where every one of them has the same), and
 * whether it is something else than goods. A posted line without an item code is goods only where an order line shows it; a coupon's
 * discount is a discount on goods.
 */
function itemFacts(line: PostedLedgerLine, sources: (ImsDocumentOrderLine | null)[]): Pick<DocumentLine, 'feeKind' | 'notGoods'> {
  const known = sources.filter((source): source is ImsDocumentOrderLine => source !== null)
  const kinds = new Set(sources.map((source) => namedFeeKind(source?.wclcFeeKind)))
  const feeKind = !clean(line.itemCode) && kinds.size === 1 ? [...kinds][0] : undefined
  const notGoods = known.some(isGiftCard)
    || (!isGoodsValueLine(line) && (sources.length === 0 || known.length < sources.length || known.some(isFeeLine)))
  return { ...(feeKind ? { feeKind } : {}), ...(notGoods ? { notGoods: true } : {}) }
}

/** The refund lines that carry the posted line's text (a line without one is sent as "Refund line"). */
function refundLinesOf(text: string, refundLines: NonNullable<ImsDocumentOrder['refundLines']>) {
  return refundLines.filter((line) => (clean(line.description) || 'Refund line') === text)
}

/** The one untaxed line the ledger writer adds, or takes back, to make a document total: its exact text and shape, never a look-alike name. */
function isRoundingLine(line: PostedLedgerLine, accounts: ReadonlySet<string> | undefined): boolean {
  const text = clean(line.description)
  return (text === ROUNDING_ADJUSTMENT_DESCRIPTION || text === ROUNDING_REVERSED_DESCRIPTION)
    && !clean(line.itemCode) && line.taxType.trim().toUpperCase() === 'NONE' && toDecimal(line.taxAmount).isZero()
    && (!accounts?.size || accounts.has(line.accountCode.trim()))
}

/**
 * A posted credit note line as the customer reads it, from the refund line that carries the same text (see ImsDocumentOrder.refundLines).
 * A refund line comes first: only a line none accounts for can be the writer's rounding.
 */
function creditLineName(text: string, rounding: boolean, refundLines: NonNullable<ImsDocumentOrder['refundLines']>): CreditLineName {
  const names = refundLinesOf(text, refundLines).map((line): CreditLineName => {
    if (line.lineKind === 'shipping') return { kind: 'delivery' }
    if (line.lineKind === 'discount') return { kind: 'discount' }
    return line.orderLine ? { kind: 'item', description: customerLineText(line.orderLine), sku: clean(line.orderLine.sku) || null } : { kind: 'adjustment' }
  })
  if (names.length === 0 && rounding) return { kind: 'rounding' }
  return names.length > 0 && names.every((name) => JSON.stringify(name) === JSON.stringify(names[0])) ? names[0]! : { kind: 'adjustment' }
}

/** Who the document is to: the only part of an issued document, with its language, that a later correction of the order may change. */
export function documentParties(order: ImsDocumentOrder, contactName: string | null, vatCase: VatCase): Pick<CustomerDocumentInput, 'buyer' | 'delivery'> {
  const billing = address(order.billingAddress)
  const shipping = address(order.shippingAddress)
  const name = clean(order.customerName) || clean(contactName) || 'Customer'
  const party = (a: Address, extra: Partial<DocumentParty> = {}): DocumentParty => ({ name, addressLines: a.lines, country: a.country || null, ...extra })
  return {
    buyer: party(billing, vatCase === 'eu-business' || vatCase === 'reverse-charge' ? { vatNumber: clean(order.customerVatNumber) || null } : {}),
    delivery: shipping.lines.length > 0 && JSON.stringify(shipping) !== JSON.stringify(billing) ? party(shipping) : null,
  }
}

export function buildImsDocumentInput(doc: PostedLedgerDocument, order: ImsDocumentOrder, context: ImsDocumentContext): ImsDocumentBuild {
  const refuse = (reason: string): ImsDocumentBuild => ({ ok: false, reason })
  if (doc.number.trim().toLowerCase() !== order.documentNumber.trim().toLowerCase()) return refuse(`the ledger entry is numbered ${doc.number} and IMS has ${order.documentNumber}`)
  if (doc.currency.toUpperCase() !== order.currency.toUpperCase()) return refuse(`the ledger entry is in ${doc.currency} and the order is in ${order.currency}`)
  if (doc.lines.length === 0) return refuse('the ledger entry has no lines')

  const figures: Figures[] = []
  let sumNet = ZERO()
  let sumTax = ZERO()
  for (const line of doc.lines) {
    const amount = toDecimal(line.lineAmount)
    const vat = toDecimal(line.taxAmount)
    const net = doc.amountsInclusive ? amount.sub(vat) : amount
    figures.push({ line, net, vat, rate: null })
    sumNet = sumNet.add(net)
    sumTax = sumTax.add(vat)
  }
  if (!close(sumNet, toDecimal(doc.subTotal), 0.005) || !close(sumTax, toDecimal(doc.totalTax), 0.005) || !close(toDecimal(doc.subTotal).add(doc.totalTax), toDecimal(doc.total), 0.005)) {
    return refuse('the lines of the ledger entry do not add up to its totals')
  }

  let goods = figures
  let schemeVat = ZERO()
  // DDP: the scheme line is NOT VAT of this sale. It is import VAT and duty paid for the buyer, printed as a charge of its own beside goods at 0%.
  let importCharge: PostedLedgerLine | null = null
  if (order.scheme) {
    const vatLines = figures.filter((f) => isSchemeVatLine(f.line, order.scheme!))
    if (vatLines.length > 1) return refuse(`the ledger entry has ${vatLines.length} ${order.scheme.regime} VAT lines, not one`)
    if (order.scheme.regime === 'DDP') {
      importCharge = vatLines[0]?.line ?? null
      if (figures.some((f) => !f.vat.isZero())) return refuse('the DDP ledger entry states VAT on its lines, and a DDP sale carries none')
      for (const figure of figures) if (figure.line !== importCharge && figure.line.taxType === order.scheme.postingTaxType) figure.rate = '0'
    } else {
      goods = figures.filter((f) => !vatLines.includes(f))
      if (vatLines.length === 1) {
        schemeVat = toDecimal(vatLines[0]!.line.lineAmount)
        const problem = shareSchemeVat(goods, vatLines[0]!.line, order.scheme)
        if (problem) return refuse(problem)
      }
    }
  }

  const total = toDecimal(doc.total)
  const totalVat = toDecimal(doc.totalTax).add(schemeVat)
  const tax = importCharge ? totalVat.add(toDecimal(importCharge.lineAmount)) : totalVat
  if (!close(total, toDecimal(order.expectedGross))) return refuse(`the ledger entry totals ${total.toFixed(2)} and IMS has ${toDecimal(order.expectedGross).toFixed(2)}`)
  if (order.expectedVat !== undefined && !close(tax, toDecimal(order.expectedVat))) return refuse(`the ledger entry states VAT of ${tax.toFixed(2)} and IMS has ${toDecimal(order.expectedVat).toFixed(2)}`)

  for (const figure of goods) {
    if (figure.rate !== null) continue
    const { taxType } = figure.line
    const known = context.ratesByTaxType.get(taxType)
    if (known !== undefined && taxType !== 'NONE') {
      figure.rate = known
      if (!close(cents(figure.net.mul(known)), figure.vat)) return refuse(`the VAT of the line "${figure.line.description}" is not the rate of its ledger tax type ${taxType}`)
    } else if (!figure.vat.isZero()) {
      return refuse(`the rate of the ledger tax type ${taxType || '(none)'} is not known, so the line "${figure.line.description}" cannot be stated`)
    }
  }

  const wording = new Map<string, Set<string>>()
  for (const line of order.lines) {
    const sku = clean(line.sku)
    if (!sku) continue
    const texts = wording.get(sku) ?? new Set<string>()
    texts.add(customerLineText(line))
    wording.set(sku, texts)
  }

  const lines: DocumentLine[] = goods.map(({ line, net, vat, rate }) => {
    const item = clean(line.itemCode)
    const description = clean(line.description)
    const rounding = isRoundingLine(line, context.roundingAccounts)
    const kind: DocumentLine['kind'] = !item && description === 'Shipping' ? 'delivery'
      : !item && description === 'Order discount' ? 'discount'
      : rounding ? 'rounding'
      : 'item'
    const texts = item ? wording.get(item) : undefined
    const credit = order.refundLines ? creditLineName(description, rounding, order.refundLines) : null
    const quantity = toDecimal(line.quantity)
    const priced = (credit?.kind ?? kind) === 'item' && !quantity.isZero()
    // An invoice's item is found on the order by its item code, else by its text; a credit note's by the refund lines that carry its text.
    const facts = (credit?.kind ?? kind) !== 'item' ? {} : itemFacts(line, order.refundLines
      ? refundLinesOf(description, order.refundLines).map((l) => l.orderLine)
      : order.lines.filter((l) => (item ? clean(l.sku) === item : clean(l.description) === description)))
    if (line === importCharge) {
      return { kind: 'import-charges', quantity: null, unitPrice: null, vatRate: null, net: net.toFixed(2), vat: vat.toFixed(2), gross: net.add(vat).toFixed(2) }
    }
    return {
      kind,
      ...(kind === 'item' ? { description: texts?.size === 1 ? [...texts][0] : description, sku: item || null } : {}),
      ...(credit ? { kind: credit.kind, description: credit.description, sku: credit.sku } : {}),
      ...(isLandedCostFee(line, order) ? { kind: 'import-fee' as const } : {}),
      ...facts,
      quantity: priced ? quantity.toFixed() : null,
      unitPrice: priced ? cents(net.div(quantity)).toFixed(2) : null,
      vatRate: rate,
      net: net.toFixed(2),
      vat: vat.toFixed(2),
      gross: net.add(vat).toFixed(2),
    }
  })

  if (order.expectedNet != null && netApartFromRounding(lines).sub(toDecimal(order.expectedNet)).abs().gt(netTolerance(lines.length))) {
    return refuse(`the ledger entry states ${netApartFromRounding(lines).toFixed(2)} without VAT and the IMS refund ${toDecimal(order.expectedNet).toFixed(2)}`)
  }

  const destination = address(order.shippingAddress).country || address(order.billingAddress).country || 'GB'
  const vatCase = vatCaseOf(order, doc, context, destination, totalVat)
  const net = toDecimal(doc.subTotal).sub(schemeVat)

  // The shop's recorded euro figure describes the goods as sold: printed only while the entry still states those very goods.
  const euroGoods = context.kind === 'invoice' && vatCase === 'eu-ioss' ? order.scheme?.euroGoods : null
  const entryGoods = goods
    .filter((f) => f.line.taxType === order.scheme?.postingTaxType && isGoodsValueLine(f.line))
    .reduce((sum, f) => sum.add(f.net), ZERO())
  const goodsValueEur = euroGoods && close(entryGoods, toDecimal(euroGoods.goods), netTolerance(goods.length)) ? euroGoods.eur : null

  const input: CustomerDocumentInput = {
    kind: context.kind,
    language: order.language,
    vatCase,
    number: doc.number,
    orderNumber: order.orderNumber,
    ...(context.creditsInvoiceNumber ? { creditsInvoiceNumber: context.creditsInvoiceNumber } : {}),
    issueDate: doc.date,
    dueDate: doc.dueDate,
    paid: order.paid || (doc.amountDue !== null && toDecimal(doc.amountDue).isZero()),
    seller: context.seller,
    ...documentParties(order, doc.contactName, vatCase),
    currency: doc.currency.toUpperCase(),
    lines,
    totals: { net: net.toFixed(2), vat: totalVat.toFixed(2), gross: total.toFixed(2) },
    ...(goodsValueEur ? { goodsValueEur } : {}),
  }
  // The renderer's own refusals (figures that do not add up), asked before anything is stored.
  try {
    buildCustomerDocument(input)
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error))
  }
  return { ok: true, input }
}
