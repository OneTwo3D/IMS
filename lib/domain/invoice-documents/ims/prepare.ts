/**
 * The facts of one order for an IMS-made invoice, and the decision what its current version should be: nothing new (the stored one still
 * states the entry), a re-render from what was frozen, or a fresh build. The caller (fetch-service.ts) holds the document's lease, stores the
 * bytes and promotes the version.
 */
import { db } from '@/lib/db'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { renderCustomerDocumentPdf, type DocumentLook } from '@/lib/domain/customer-documents/render'
import type { CustomerDocumentInput } from '@/lib/domain/customer-documents/model'
import { storeCreditBlock } from '@/lib/domain/accounting/store-credit-invoice-refusal'
import { toDecimal } from '@/lib/domain/math/decimal'
import { getBranding, loadLogoBuffer, type Branding } from '@/lib/pdf'
import { expectedInvoiceGross } from '../order-evidence'
import { IMS_ORDER_EVIDENCE_SELECT, imsEvidenceFingerprint } from '../order-fingerprint'
import { buildImsDocumentInput, documentParties, FIGURE_TOLERANCE, ledgerDocumentKey, type ImsDocumentOrder } from './build-input'
import type { PostedLedgerDocument } from './ledger-document'

const REVERSE_CHARGE_TAX_TYPE_SETTING = 'accounting_reverse_charge_sales_tax_type'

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
  return db.salesOrder.findUniqueOrThrow({
    where: { id: orderId },
    select: {
      ...IMS_ORDER_EVIDENCE_SELECT,
      paidAt: true,
      erasedAt: true, customer: { select: { gdprAnonymisedAt: true } },
      euVatRegime: true, euVatLineAccount: true, euVatRegimeBasis: true,
      lines: { select: { sku: true, description: true, customerDescription: true }, orderBy: { id: 'asc' } },
    },
  })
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
 * AFTER AN ERASURE THE ISSUED INVOICE STAYS AS IT WAS ISSUED: it is the statutory record, and the order no longer names the buyer. Nothing is
 * read from the order. A missing or damaged file is rendered again from exactly what was frozen; without a frozen version there is no invoice.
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

export async function prepareImsInvoice(params: {
  orderId: string
  document: PostedLedgerDocument
  /** The stored current version when IMS made it, with whether its file is intact. */
  current: CurrentImsVersion | null
  readRates: () => Promise<LedgerTaxRatesRead>
}): Promise<ImsPreparation> {
  const order = await loadOrder(params.orderId)
  if (order.erasedAt || order.customer?.gdprAnonymisedAt) return prepareAfterErasure(params.current, params.document, () => imsEvidenceFingerprint(order, null))
  if (storeCreditBlock(order)) return { kind: 'refused', reason: 'the order carries store credit (or is held for store-credit review), so IMS renders no invoice for it' }
  const gross = expectedInvoiceGross(order)
  if (!gross.ok) return { kind: 'refused', reason: gross.reason }
  const number = order.invoiceNumber?.trim() ?? ''
  const fingerprint = imsEvidenceFingerprint(order, null)
  const ledgerKey = ledgerDocumentKey(params.document)

  const basis = order.euVatRegimeBasis as { scheme?: { schemePostingTaxType?: string } } | null
  const facts: ImsDocumentOrder = {
    documentNumber: number,
    orderNumber: order.externalOrderNumber ?? order.orderNumber ?? params.orderId.slice(0, 8),
    language: order.language,
    currency: order.currency,
    expectedGross: String(gross.total),
    expectedVat: String(order.taxForeign),
    customerName: order.customerName,
    customerVatNumber: order.customerVatNumber,
    paid: order.paidAt !== null,
    billingAddress: order.billingAddress,
    shippingAddress: order.shippingAddress,
    lines: order.lines,
    scheme: order.euVatRegime && order.euVatLineAccount
      ? { regime: order.euVatRegime, vatAccount: order.euVatLineAccount, postingTaxType: basis?.scheme?.schemePostingTaxType ?? '' }
      : null,
  }

  // AN ISSUED DOCUMENT KEEPS ITS TAX FACTS while the ledger entry is the same: no rate is read again. Its figures are still compared with IMS's.
  const stored = params.current?.facts as ImsDocumentFacts | null | undefined
  const frozen = stored?.ledgerKey === ledgerKey ? stored.input : null
  if (frozen) {
    const differs = (a: string, b: string) => toDecimal(a).sub(toDecimal(b)).abs().gt(FIGURE_TOLERANCE)
    if (number.toLowerCase() !== params.document.number.toLowerCase() || order.currency.toUpperCase() !== frozen.currency || differs(frozen.totals.gross, facts.expectedGross) || differs(frozen.totals.vat, facts.expectedVat)) {
      return { kind: 'refused', reason: `the ledger entry totals ${frozen.totals.gross} ${frozen.currency} with VAT ${frozen.totals.vat} and the order no longer agrees (${facts.expectedGross} ${order.currency}, VAT ${facts.expectedVat})` }
    }
    if (params.current!.evidenceKey === fingerprint && params.current!.fileIntact && !params.current!.withdrawn) return { kind: 'unchanged' }
  }

  const { seller, look } = await loadSeller()
  let input: CustomerDocumentInput
  if (frozen) {
    // The same entry: REPAIR (exactly what was rendered before), or the same document in another language or to a corrected address.
    // No rate is read: only those two change.
    input = params.current!.evidenceKey === fingerprint
      ? frozen
      : { ...frozen, language: order.language, ...documentParties(facts, params.document.contactName, frozen.vatCase) }
  } else {
    const rates = await params.readRates()
    if (!rates.ok) return { kind: 'wait', reason: rates.error }
    const reverse = await db.setting.findUnique({ where: { key: REVERSE_CHARGE_TAX_TYPE_SETTING }, select: { value: true } })
    const built = buildImsDocumentInput(params.document, facts, {
      kind: 'invoice',
      seller,
      baseCurrency: await getBaseCurrencyCode(),
      ratesByTaxType: rates.rates,
      reverseChargeTaxType: reverse?.value?.trim() || null,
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
