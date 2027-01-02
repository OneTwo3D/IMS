/**
 * WHAT A CUSTOMER INVOICE OR CREDIT NOTE SAYS: plain data in, every printed string out, in the order's language. Pure: no database, no settings,
 * no clock. The figures are the caller's (those of the posted accounting entry); nothing here works VAT out. It does refuse figures that do not
 * add up, so a document that contradicts itself is never drawn, and a UK supply with VAT in a currency other than pounds (a person looks at it:
 * no VAT figure in pounds is ever printed). IOSS and VOEC registration numbers are never printed.
 */
import { Prisma } from '@/app/generated/prisma/client'
import type { WclcFeeKind } from '@/lib/connectors/woocommerce/sync/field-mapping'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { countryNameIn, formatDayIn, formatMoneyIn, formatNumberIn, formatRateIn, resolveShopLanguage, translator, type MessageKey, type ShopLanguage } from '@/lib/domain/shop-emails/locale'
import { VAT_WORDING, type VatCase } from './vat-wording'

export type DocumentParty = {
  name: string
  /** Street, town and postcode, line by line, without the country. */
  addressLines?: string[]
  /** ISO code ("DE"), printed as the reader's name for it. */
  country?: string | null
  vatNumber?: string | null
}

export type DocumentLine = {
  /**
   * A product line's own wording (already the customer's). Delivery, discount, rounding and other lines are named by the document.
   * `import-charges` is the import VAT and duty paid on the buyer's behalf (DDP): not VAT of this sale, so its VAT is 0 and it names no rate.
   * `import-fee` is an import duty or customs fee of the order beside it (DDP), named by its own wording and added up with it in the totals.
   */
  kind?: 'item' | 'delivery' | 'discount' | 'rounding' | 'adjustment' | 'import-charges' | 'import-fee'
  description?: string
  sku?: string | null
  /** A landed-cost fee: named by the document after its kind, not by the shop's text. Absent: the text is printed. */
  feeKind?: WclcFeeKind | null
  /** An item that is not goods (a gift card, another fee): the totals beside an import charge then do not call their sum goods. */
  notGoods?: boolean
  quantity?: string | null
  /** Without VAT. */
  unitPrice?: string | null
  /** A fraction ("0.2"); null where the line names no rate. */
  vatRate: string | null
  net: string
  vat: string
  gross: string
}

/** The kinds of landed-cost fee the document has its own name for. */
const FEE_NAME_KEYS: Readonly<Record<WclcFeeKind, MessageKey>> = { duty_flat: 'doc.fee.duty_flat', uhf: 'doc.fee.uhf', duty_fee: 'doc.fee.duty_fee' }

/** The kind where the document can name it; undefined for none and for one this build does not know. */
export function namedFeeKind(kind: string | null | undefined): WclcFeeKind | undefined {
  return kind && Object.hasOwn(FEE_NAME_KEYS, kind) ? (kind as WclcFeeKind) : undefined
}

/** The message that names a landed-cost fee, for the documents and the order e-mails alike; undefined where the line keeps its own text. */
export function feeNameKey(kind: string | null | undefined): MessageKey | undefined {
  const named = namedFeeKind(kind)
  return named && FEE_NAME_KEYS[named]
}

export type CustomerDocumentInput = {
  kind: 'invoice' | 'credit-note'
  language: string | null | undefined
  vatCase: VatCase
  number: string
  orderNumber: string
  /** The invoice a credit note corrects. */
  creditsInvoiceNumber?: string | null
  /** YYYY-MM-DD */
  issueDate: string
  /** YYYY-MM-DD; printed where it differs from the date of issue (the tax point). */
  supplyDate?: string | null
  dueDate?: string | null
  paid?: boolean
  seller: DocumentParty & { companyNumber?: string | null; email?: string | null; footerLines: string[] }
  buyer: DocumentParty
  delivery?: DocumentParty | null
  currency: string
  lines: DocumentLine[]
  totals: { net: string; vat: string; gross: string }
  /**
   * IOSS invoice not in euro only: the goods value without VAT in euro, as the shop recorded it at the sale. Information beside the totals,
   * part of no sum; absent where the shop recorded none.
   */
  goodsValueEur?: string | null
}

/** The reason a UK supply with VAT in another currency gets no document. */
export const UK_FOREIGN_CURRENCY_REFUSAL = 'UK sale in another currency: a person must check how its VAT is to be stated in pounds sterling'


export type CustomerDocumentModel = {
  language: ShopLanguage
  title: string
  number: string
  issueDate: string
  paidLabel: string | null
  meta: { label: string; value: string }[]
  parties: { heading: string; name: string; lines: string[] }[]
  columns: string[]
  rows: string[][]
  totals: { label: string; value: string; strong?: boolean }[]
  /** Figures beside the totals that are part of no sum. */
  information: { label: string; value: string }[]
  notices: { local: string; english: string | null }[]
  /** Thanks for the order, on an invoice only. */
  closing: string | null
  footerLines: string[]
  pageLabel: (page: number, pages: number) => string
}

const clean = (value: string | null | undefined): string => (value ?? '').trim()

function sum(lines: DocumentLine[], field: 'net' | 'vat' | 'gross'): Decimal {
  return lines.reduce((total, line) => total.add(toDecimal(line[field])), new Prisma.Decimal(0))
}

function assertAddsUp(input: CustomerDocumentInput): void {
  for (const line of input.lines) {
    if (!toDecimal(line.net).add(toDecimal(line.vat)).equals(toDecimal(line.gross))) {
      throw new Error(`A line's net and VAT (${line.net} + ${line.vat}) do not add up to its total (${line.gross})`)
    }
  }
  for (const field of ['net', 'vat', 'gross'] as const) {
    const lines = sum(input.lines, field)
    if (!lines.equals(toDecimal(input.totals[field]))) throw new Error(`The lines' ${field} (${lines.toFixed()}) do not add up to the total ${field} (${input.totals[field]})`)
  }
  if (!toDecimal(input.totals.net).add(toDecimal(input.totals.vat)).equals(toDecimal(input.totals.gross))) {
    throw new Error('Net and VAT do not add up to the gross total')
  }
}

export function buildCustomerDocument(input: CustomerDocumentInput): CustomerDocumentModel {
  const language = resolveShopLanguage(input.language)
  const t = translator(language)
  const money = (amount: string | Decimal) => formatMoneyIn(amount, input.currency, language, { euroAsCode: true })
  const credit = input.kind === 'credit-note'
  const number = clean(input.number)
  if (!number) throw new Error('A customer document needs its number')
  if (credit && !clean(input.creditsInvoiceNumber)) throw new Error('A credit note names the invoice it corrects')
  if (input.lines.length === 0) throw new Error('A customer document needs at least one line')
  assertAddsUp(input)
  const foreignUkVat = input.vatCase === 'uk' && input.currency.trim().toUpperCase() !== 'GBP' && !toDecimal(input.totals.vat).isZero()
  if (foreignUkVat) throw new Error(UK_FOREIGN_CURRENCY_REFUSAL)
  /** A label the buyer must be able to read and a customs officer too: the order's language, English beneath. */
  const withEnglish = (key: MessageKey) => (language === 'en' ? t(key) : `${t(key)}\n${translator('en')(key)}`)

  const party = (heading: string, who: DocumentParty, extra: string[] = []) => ({
    heading,
    name: who.name,
    lines: [
      ...(who.addressLines ?? []).map(clean).filter(Boolean),
      ...(clean(who.country) ? [countryNameIn(who.country as string, language)] : []),
      ...(clean(who.vatNumber) ? [t('doc.vatNumber', { number: clean(who.vatNumber) })] : []),
      ...extra,
    ],
  })

  const { seller } = input
  const sellerExtra = [
    ...(clean(seller.companyNumber) ? [t('doc.companyNumber', { number: clean(seller.companyNumber) })] : []),
    ...(clean(seller.email) ? [clean(seller.email)] : []),
  ]

  const meta = [
    { label: t(credit ? 'doc.creditNoteNumber' : 'doc.invoiceNumber'), value: number },
    ...(credit ? [{ label: t('doc.creditsInvoice'), value: clean(input.creditsInvoiceNumber) }] : []),
    { label: t('doc.orderNumber'), value: input.orderNumber },
    { label: t(credit ? 'doc.creditNoteDate' : 'doc.issueDate'), value: formatDayIn(input.issueDate, language) },
    ...(input.supplyDate && input.supplyDate !== input.issueDate ? [{ label: t('doc.supplyDate'), value: formatDayIn(input.supplyDate, language) }] : []),
    ...(input.dueDate && !input.paid && !credit ? [{ label: t('doc.dueDate'), value: formatDayIn(input.dueDate, language) }] : []),
  ]

  // With the duty on lines of its own, the scheme amount is the import VAT alone.
  const chargesLabel = withEnglish(input.lines.some((line) => line.kind === 'import-fee') ? 'doc.line.import-vat' : 'doc.line.import-charges')
  const rows = input.lines.map((line) => {
    const kind = line.kind ?? 'item'
    const feeName = feeNameKey(line.feeKind)
    const description = kind === 'item' || kind === 'import-fee'
      ? feeName ? withEnglish(feeName) : `${clean(line.description)}${clean(line.sku) ? ` (${clean(line.sku)})` : ''}`
      : kind === 'import-charges' ? chargesLabel : t(`doc.line.${kind}`)
    return [
      description,
      line.quantity ? formatNumberIn(line.quantity, language) : '',
      line.unitPrice ? money(line.unitPrice) : '',
      line.vatRate === null ? '-' : formatRateIn(line.vatRate, language),
      money(line.net),
      money(line.vat),
      money(line.gross),
    ]
  })

  // The VAT of each rate, with the value it is on (a zero rate shows its value and that no VAT is payable).
  const byRate = new Map<string, { net: Decimal; vat: Decimal }>()
  for (const line of input.lines) {
    if (line.vatRate === null) continue
    const key = toDecimal(line.vatRate).toFixed()
    const bucket = byRate.get(key) ?? { net: new Prisma.Decimal(0), vat: new Prisma.Decimal(0) }
    byRate.set(key, { net: bucket.net.add(toDecimal(line.net)), vat: bucket.vat.add(toDecimal(line.vat)) })
  }
  const vatByRate = [...byRate.entries()]
    .sort(([a], [b]) => toDecimal(b).comparedTo(toDecimal(a)))
    .map(([rate, bucket]) => ({ label: t('doc.total.vatAtRate', { rate: formatRateIn(rate, language), net: money(bucket.net) }), value: money(bucket.vat) }))
  const grandTotal = { label: t(credit ? 'doc.total.credit' : 'doc.total.invoice'), value: money(input.totals.gross), strong: true }
  // An import charge (DDP) is part of the total without being part of what VAT is worked on: it is shown on its own, so the figures add up
  // as they are read (goods and delivery, VAT on them, the charge, the total).
  const charges = input.lines.filter((line) => line.kind === 'import-charges' || line.kind === 'import-fee')
  const charged = sum(charges, 'net')
  // Their sum is called goods (and delivery) only where nothing else is in it: discounts apart, which are on them.
  const onlyGoods = input.lines.every((line) => {
    const kind = line.kind ?? 'item'
    return kind === 'item' ? !line.notGoods : kind !== 'rounding' && kind !== 'adjustment'
  })
  const restKey: MessageKey = !onlyGoods ? 'doc.total.beforeImportCharges'
    : input.lines.some((line) => line.kind === 'delivery') ? 'doc.total.goodsAndDelivery' : 'doc.total.goods'
  const totals = charges.length > 0
    ? [
        {
          label: withEnglish(restKey),
          value: money(toDecimal(input.totals.net).sub(charged)),
        },
        ...vatByRate,
        { label: withEnglish('doc.line.import-charges'), value: money(charged) },
        grandTotal,
      ]
    : [
        { label: t('doc.total.net'), value: money(input.totals.net) },
        ...vatByRate,
        { label: t('doc.total.vat'), value: money(input.totals.vat) },
        grandTotal,
      ]

  const information = !credit && input.vatCase === 'eu-ioss' && input.currency.trim().toUpperCase() !== 'EUR' && input.goodsValueEur
    ? [{ label: withEnglish('doc.goodsValueEur'), value: formatMoneyIn(input.goodsValueEur, 'EUR', language, { euroAsCode: true }) }]
    : []

  const wording = input.vatCase === 'uk' ? null : VAT_WORDING[input.vatCase]
  const sentence = wording && ((credit && wording.creditNote) || wording.text)
  const notices = sentence ? [{ local: sentence[language], english: language === 'en' ? null : sentence.en }] : []

  return {
    language,
    title: t(credit ? 'doc.title.creditNote' : 'doc.title.invoice'),
    number,
    issueDate: input.issueDate,
    paidLabel: input.paid && !credit ? t('doc.paid') : null,
    meta,
    parties: [
      party(t('doc.from'), seller, sellerExtra),
      party(t('doc.billTo'), input.buyer),
      ...(input.delivery ? [party(t('doc.deliverTo'), input.delivery)] : []),
    ],
    columns: [
      t('doc.col.description'), t('doc.col.quantity'), t('doc.col.unitPrice'), t('doc.col.vatRate'),
      t('doc.col.net'), t('doc.col.vat'), t('doc.col.gross'),
    ],
    rows,
    totals,
    information,
    notices,
    closing: credit ? null : t('doc.thanks'),
    footerLines: seller.footerLines,
    pageLabel: (page, pages) => t('doc.page', { page: String(page), pages: String(pages) }),
  }
}
