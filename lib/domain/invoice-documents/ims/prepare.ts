/**
 * The facts of one order (or one refund) for an IMS-made invoice or credit note, and the decision what its current version should be: nothing new (the stored one still
 * states the entry), a re-render from what was frozen, or a fresh build. The caller (fetch-service.ts) holds the document's lease, stores the
 * bytes and promotes the version.
 */
import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { renderCustomerDocumentPdf, type DocumentLook } from '@/lib/domain/customer-documents/render'
import type { CustomerDocumentInput } from '@/lib/domain/customer-documents/model'
import { storeCreditBlock } from '@/lib/domain/accounting/store-credit-invoice-refusal'
import { toDecimal } from '@/lib/domain/math/decimal'
import { withProductGiftCardMark } from '@/lib/domain/sales/gift-card-product'
import { predictedPostedTotal, schemePostedPayloadLines, type PostedPayloadLine } from '@/lib/domain/sales/credit-note-document'
import { getBranding, loadLogoBuffer, type Branding } from '@/lib/pdf'
import { expectedInvoiceGross } from '../order-evidence'
import { IMS_ORDER_EVIDENCE_SELECT, imsEvidenceFingerprint } from '../order-fingerprint'
import { buildImsDocumentInput, documentParties, FIGURE_TOLERANCE, ledgerDocumentKey, netApartFromRounding, netTolerance, recordedEuroGoods, statedTax, type ImsDocumentOrder } from './build-input'
import type { PostedLedgerDocument } from './ledger-document'

const REVERSE_CHARGE_TAX_TYPE_SETTING = 'accounting_reverse_charge_sales_tax_type'
const ROUNDING_ACCOUNT_SETTING = 'xero_rounding_difference_account'

export type LedgerTaxRatesRead = { ok: true; rates: ReadonlyMap<string, string> } | { ok: false; error: string }

/** What is frozen on an IMS document row. */
export type ImsDocumentFacts = { ledgerKey: string; input: CustomerDocumentInput }

export type ImsPreparation =
  /** The stored version still states the entry and the order, and its file is intact. */
  | { kind: 'unchanged' }
  | { kind: 'render'; bytes: Buffer; facts: ImsDocumentFacts; language: string | null; fingerprint: string; /** A re-render of what was frozen, for an erased customer. */ afterErasure?: true }
  /** The ledger's figures and IMS's differ, or the entry cannot be stated: store nothing, a person looks. */
  | { kind: 'refused'; reason: string }
  /** The customer was erased and IMS holds no version of its own: none is ever made from the anonymised order. */
  | { kind: 'erased-without-document' }
  /** Nothing can be decided now (the tax-rate list is not readable). */
  | { kind: 'wait'; reason: string }

async function loadOrder(orderId: string) {
  const order = await db.salesOrder.findUniqueOrThrow({
    where: { id: orderId },
    select: {
      ...IMS_ORDER_EVIDENCE_SELECT,
      paidAt: true,
      accountingInvoiceId: true,
      erasedAt: true, customer: { select: { gdprAnonymisedAt: true } },
      euVatRegime: true, euVatLineAccount: true, euVatRegimeBasis: true,
      lines: { select: { id: true, sku: true, description: true, customerDescription: true, wclcFeeKind: true, productId: true, externalLineItemId: true, giftCard: true }, orderBy: { id: 'asc' } },
    },
  })
  // A line that does not say whether it sold a gift card takes its product's mark, as a new line does.
  return { ...order, lines: await withProductGiftCardMark(db, order.lines) }
}

function sellerFrom(branding: Branding, country: string, addressLines: string[]): CustomerDocumentInput['seller'] {
  const email = branding.salesEmail || branding.email
  return {
    name: branding.legalName,
    addressLines,
    country,
    vatNumber: branding.vatNumber || null,
    companyNumber: branding.companyNumber || null,
    email: email || null,
    footerLines: [[branding.legalName, ...addressLines, branding.website].filter(Boolean).join(', ')],
  }
}

async function loadSeller(): Promise<{ seller: CustomerDocumentInput['seller']; look: DocumentLook }> {
  const [branding, org] = await Promise.all([
    getBranding(),
    db.organisation.findFirst({ select: { addressLine1: true, addressLine2: true, city: true, postcode: true, country: true } }),
  ])
  const addressLines = [org?.addressLine1, org?.addressLine2, [org?.postcode, org?.city].filter(Boolean).join(' ')]
    .map((line) => (line ?? '').trim()).filter(Boolean)
  return {
    seller: sellerFrom(branding, org?.country ?? 'GB', addressLines),
    look: { logo: await loadLogoBuffer(branding.documentLogoUrl), primaryColor: branding.primaryColor, accentColor: branding.accentColor },
  }
}

type CurrentImsVersion = { facts: unknown; evidenceKey: string | null; fileIntact: boolean; withdrawn: boolean }

/**
 * AFTER AN ERASURE THE ISSUED DOCUMENT STAYS AS IT WAS ISSUED: it is the statutory record, and the order no longer names the buyer. Nothing is
 * read from the order. A missing or damaged file is rendered again from exactly what was frozen; without a frozen version there is none.
 */
async function prepareAfterErasure(current: CurrentImsVersion | null, document: PostedLedgerDocument, fallbackKey: () => string): Promise<ImsPreparation> {
  const stored = current?.facts as ImsDocumentFacts | null | undefined
  if (!current || !stored) return { kind: 'erased-without-document' }
  // A withdrawn version is served again only for the very entry it was made from.
  if (current.withdrawn ? stored.ledgerKey !== ledgerDocumentKey(document) : current.fileIntact) return { kind: 'unchanged' }
  const { look } = await loadSeller()
  try {
    const bytes = await renderCustomerDocumentPdf(stored.input, look)
    return { kind: 'render', bytes, facts: stored, language: stored.input.language ?? null, fingerprint: current.evidenceKey ?? fallbackKey(), afterErasure: true }
  } catch (error) {
    return { kind: 'refused', reason: error instanceof Error ? error.message : String(error) }
  }
}

type LoadedOrder = Awaited<ReturnType<typeof loadOrder>>

/**
 * What IMS holds about a refund, to compare its posted credit note with: the gross of what IMS sent to be posted (else of the refund's lines),
 * what the refund comes to without VAT, and its lines. Null with a reason where IMS cannot tell what the refund comes to.
 */
async function creditNoteFacts(orderId: string, refundId: string, postedId: string, order: LoadedOrder): Promise<{ ok: true; facts: Pick<ImsDocumentOrder, 'documentNumber' | 'expectedGross' | 'expectedNet' | 'refundLines'>; rate: string | null; roundingAccounts: string[] } | { ok: false; reason: string }> {
  // soft-delete exception: a deleted refund never gets here (fetch-service.ts refuses it before the ledger is read)
  const refund = await db.salesOrderRefund.findFirstOrThrow({
    where: { id: refundId, orderId },
    select: {
      creditNoteNumber: true, totalForeign: true, totalsBasis: true,
      lines: { select: { salesOrderLineId: true, description: true, lineKind: true, totalForeign: true, postedTaxRate: true }, orderBy: { id: 'asc' } },
    },
  })
  const posting = { type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: refundId, payload: { not: Prisma.DbNull } } as const
  // What was sent for THIS credit note; a later attempt that failed or still waits says nothing about it.
  const row = await db.accountingSyncLog.findFirst({
    where: { ...posting, externalTransactionId: postedId },
    orderBy: { createdAt: 'desc' },
    select: { payload: true },
  }) ?? await db.accountingSyncLog.findFirst({
    where: { ...posting, status: { not: 'CANCELLED' } },
    orderBy: { createdAt: 'desc' },
    select: { payload: true },
  })
  const payload = row?.payload && typeof row.payload === 'object' && !Array.isArray(row.payload) ? (row.payload as Record<string, unknown>) : null
  let gross: number | string | null = null
  if (payload && Array.isArray(payload.lines) && payload.lines.length > 0) {
    gross = predictedPostedTotal({
      currency: order.currency,
      payloadLines: schemePostedPayloadLines(payload, payload.lines as Array<PostedPayloadLine & { taxType?: unknown }>),
      lineAmountsIncludeTax: payload.lineAmountsIncludeTax === true,
      orderTotal: typeof payload.orderTotal === 'number' ? payload.orderTotal : null,
    })
  }
  if (gross === null) {
    const { readRefundGrossForeign } = await import('@/lib/domain/sales/shop-refund-tasks')
    const { readPostedInvoiceTaxCodes } = await import('@/lib/domain/sales/posted-invoice-tax-codes')
    const lineGross = await readRefundGrossForeign(db, refundId, await readPostedInvoiceTaxCodes(db, orderId, order.accountingInvoiceId))
    gross = lineGross === null ? null : lineGross.toFixed()
  }
  if (gross === null) return { ok: false, reason: 'IMS cannot tell what this refund comes to with VAT, so the credit note cannot be checked against it' }

  const rates = new Set(refund.lines.filter((line) => !toDecimal(line.totalForeign).isZero() && line.postedTaxRate !== null).map((line) => toDecimal(line.postedTaxRate!).toFixed()))
  return {
    ok: true,
    rate: rates.size === 1 ? [...rates][0]! : null,
    // A rounding line the payload itself carries names its account; the writer's own posts on the configured one.
    roundingAccounts: (Array.isArray(payload?.lines) ? (payload.lines as Array<{ noTaxKind?: unknown; accountCode?: unknown }>) : [])
      .flatMap((line) => (line.noTaxKind === 'rounding-difference' && typeof line.accountCode === 'string' ? [line.accountCode.trim()] : [])),
    facts: {
      documentNumber: refund.creditNoteNumber?.trim() ?? '',
      expectedGross: String(gross),
      expectedNet: refund.totalsBasis === 'NET' ? String(refund.totalForeign) : null,
      refundLines: refund.lines.map((line) => ({
        description: line.description,
        lineKind: line.lineKind,
        orderLine: order.lines.find((l) => l.id === line.salesOrderLineId) ?? null,
      })),
    },
  }
}

export async function prepareImsDocument(params: {
  orderId: string
  /** Set for a credit note: the refund it documents. */
  refundId?: string
  document: PostedLedgerDocument
  /** The stored current version when IMS made it, with whether its file is intact. */
  current: CurrentImsVersion | null
  readRates: () => Promise<LedgerTaxRatesRead>
}): Promise<ImsPreparation> {
  const order = await loadOrder(params.orderId)
  if (order.erasedAt || order.customer?.gdprAnonymisedAt) return prepareAfterErasure(params.current, params.document, () => imsEvidenceFingerprint(order, null))
  const noun = params.refundId ? 'credit note' : 'invoice'
  if (storeCreditBlock(order)) return { kind: 'refused', reason: `the order carries store credit (or is held for store-credit review), so IMS renders no ${noun} for it` }
  const ledgerKey = ledgerDocumentKey(params.document)
  const basis = order.euVatRegimeBasis as { scheme?: { schemePostingTaxType?: string } } | null

  let compared: Pick<ImsDocumentOrder, 'documentNumber' | 'expectedGross' | 'expectedVat' | 'expectedNet' | 'refundLines'>
  let schemeRate: string | null = null
  let payloadRoundingAccounts: string[] = []
  let fingerprint: string
  if (params.refundId) {
    const credit = await creditNoteFacts(params.orderId, params.refundId, params.document.id, order)
    if (!credit.ok) return { kind: 'refused', reason: credit.reason }
    if (!order.invoiceNumber?.trim()) return { kind: 'refused', reason: 'the order has no invoice number, and a credit note names the invoice it corrects' }
    compared = credit.facts
    schemeRate = credit.rate
    payloadRoundingAccounts = credit.roundingAccounts
    fingerprint = imsEvidenceFingerprint(order, credit.facts.documentNumber)
  } else {
    const gross = expectedInvoiceGross(order)
    if (!gross.ok) return { kind: 'refused', reason: gross.reason }
    compared = { documentNumber: order.invoiceNumber?.trim() ?? '', expectedGross: String(gross.total), expectedVat: String(order.taxForeign) }
    fingerprint = imsEvidenceFingerprint(order, null)
  }
  const number = compared.documentNumber

  const facts: ImsDocumentOrder = {
    ...compared,
    orderNumber: order.externalOrderNumber ?? order.orderNumber ?? params.orderId.slice(0, 8),
    language: order.language,
    currency: order.currency,
    customerName: order.customerName,
    customerVatNumber: order.customerVatNumber,
    paid: !params.refundId && order.paidAt !== null,
    billingAddress: order.billingAddress,
    shippingAddress: order.shippingAddress,
    lines: order.lines,
    scheme: order.euVatRegime && order.euVatLineAccount
      ? { regime: order.euVatRegime, vatAccount: order.euVatLineAccount, postingTaxType: basis?.scheme?.schemePostingTaxType ?? '', rate: schemeRate, euroGoods: recordedEuroGoods(order.euVatRegimeBasis, order.currency) }
      : null,
  }

  // AN ISSUED DOCUMENT KEEPS ITS TAX FACTS while the ledger entry is the same: no rate is read again. Its figures are still compared with IMS's.
  const stored = params.current?.facts as ImsDocumentFacts | null | undefined
  const frozen = stored?.ledgerKey === ledgerKey ? stored.input : null
  if (frozen) {
    const differs = (a: string, b: string) => toDecimal(a).sub(toDecimal(b)).abs().gt(FIGURE_TOLERANCE)
    if (number.toLowerCase() !== params.document.number.toLowerCase() || order.currency.toUpperCase() !== frozen.currency || differs(frozen.totals.gross, facts.expectedGross) || (facts.expectedVat !== undefined && differs(statedTax(frozen).toFixed(2), facts.expectedVat))
      || (facts.expectedNet != null && netApartFromRounding(frozen.lines).sub(toDecimal(facts.expectedNet)).abs().gt(netTolerance(frozen.lines.length)))) {
      return { kind: 'refused', reason: `the ledger entry totals ${frozen.totals.gross} ${frozen.currency} with VAT ${statedTax(frozen).toFixed(2)} and the ${params.refundId ? 'refund' : 'order'} no longer agrees (${facts.expectedGross} ${order.currency}${facts.expectedVat === undefined ? '' : `, VAT ${facts.expectedVat}`})` }
    }
    if (params.current!.evidenceKey === fingerprint && params.current!.fileIntact && !params.current!.withdrawn) return { kind: 'unchanged' }
  }

  const { seller, look } = await loadSeller()
  let input: CustomerDocumentInput
  if (frozen) {
    // The same entry: REPAIR (exactly what was rendered before), or the same document in another language, to a corrected address or
    // naming the corrected number of the invoice it credits. No rate is read: only those change.
    input = params.current!.evidenceKey === fingerprint
      ? frozen
      : { ...frozen, language: order.language, ...documentParties(facts, params.document.contactName, frozen.vatCase), ...(params.refundId ? { creditsInvoiceNumber: order.invoiceNumber!.trim() } : {}) }
  } else {
    const rates = await params.readRates()
    if (!rates.ok) return { kind: 'wait', reason: rates.error }
    const reverse = await db.setting.findUnique({ where: { key: REVERSE_CHARGE_TAX_TYPE_SETTING }, select: { value: true } })
    const rounding = await db.setting.findUnique({ where: { key: ROUNDING_ACCOUNT_SETTING }, select: { value: true } })
    const built = buildImsDocumentInput(params.document, facts, {
      kind: params.refundId ? 'credit-note' : 'invoice',
      ...(params.refundId ? { creditsInvoiceNumber: order.invoiceNumber!.trim() } : {}),
      seller,
      baseCurrency: await getBaseCurrencyCode(),
      ratesByTaxType: rates.rates,
      reverseChargeTaxType: reverse?.value?.trim() || null,
      roundingAccounts: new Set([...payloadRoundingAccounts, rounding?.value?.trim() ?? ''].filter(Boolean)),
    })
    if (!built.ok) return { kind: 'refused', reason: built.reason }
    input = built.input
  }
  try {
    const bytes = await renderCustomerDocumentPdf(input, look)
    return { kind: 'render', bytes, facts: { ledgerKey, input }, language: order.language, fingerprint }
  } catch (error) {
    return { kind: 'refused', reason: error instanceof Error ? error.message : String(error) }
  }
}
