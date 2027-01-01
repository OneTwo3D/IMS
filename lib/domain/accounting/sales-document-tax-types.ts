/**
 * THE TAX CODE ON A SALES DOCUMENT IS A DECISION, NEVER A DEFAULT.
 *
 * The Xero connector used to send `NONE` ("No VAT") on any sales invoice or credit-note line that arrived
 * without a tax type. That made a missing mapping, an unresolved rate, or a rate row whose code had been
 * cleared indistinguishable from "this line carries no VAT" - and on an EU sale that was charged VAT the
 * result is a document that silently books the VAT as turnover-free. A missing code now REFUSES, and
 * `NONE` itself is only accepted on a line that names WHY it carries no tax.
 *
 * TWO WAYS A LINE REACHES `NONE`, BOTH CLOSED HERE
 *
 *   1. By default: `line.taxType || 'NONE'`. Removed from the connectors; an absent or blank code is a problem.
 *   2. By configuration: a mapped rate whose own code is literally `NONE` (WooCommerce rate 182, "Taxes & Duties",
 *      is mapped that way). Removing the default alone would not catch it, so an explicit `NONE` is a problem
 *      too, unless the line carries one of the named kinds below.
 *
 * WHAT A NAMED KIND IS. A line kind whose accounting treatment IS "outside the VAT return" by design, decided
 * by the code that builds the line - never inferred from the rate. A kind is added here only together with the
 * producer that sets it, so the list is exactly the set of lines IMS can currently emit on `NONE`. The EU
 * IOSS/VOEC/DDP invoice treatment (lib/domain/accounting/eu-vat-treatment.ts) added the recovered-VAT line and the
 * rounding line; the store-credit lines and the gift-card line (below) joined with the producers that emit them.
 *
 * Shipping and the order-level discount can never be a named kind: they must carry a real tax type.
 *
 * Pure: no database, no network. The connectors, the poster and the importer all call this one function, so
 * the importer's view of a document and the connector's cannot drift.
 */

/** Xero's "No VAT" code. Compared case-insensitively and trimmed, as Xero treats it. */
export const NO_TAX_TYPE = 'NONE'

/**
 * Line kinds allowed to post on `NONE`.
 *
 *   - `fee-no-tax`: a WooCommerce FEE line the shop charged no tax on and named no tax rate for (a legacy untaxed
 *     fee, or the over-threshold non-taxable import duty). Left to the order default it would pick up the
 *     order's taxable code and Xero would add VAT to a line the shop charged none on, so the importer decides
 *     it and says so (resolveWcLineAccountingTaxType `forceNoTax`). Marked landed-cost fees of the EU treatment
 *     (posted on the fee account, net, their VAT carried by the one VAT line) are the same kind.
 *   - `eu-vat-recovery`: THE ONE LINE of an IOSS, VOEC or DDP invoice that carries all the VAT the customer paid, on
 *     the stamped VAT account (821, or 232 for DDP). VAT collected is not turnover and must stay out of the VAT return.
 *   - `rounding-difference`: the line that carries a rounding difference between the EU-treated document and the
 *     order total, on the rounding account (860). Bounded by the treatment (a few minor units), never a way to absorb
 *     a real difference.
 *   - `store-credit-no-tax`: a marked store-credit liability line (813 issued credit, 816 gift card) or the exchange-difference line carried with an allocated credit note
 *     (lib/domain/accounting/store-credit-settlement.ts). The credit settles an invoice that already carries the VAT on the goods, so the line carries none.

 *   - `gift-card-no-tax`: a WooCommerce goods line the plugin marked as a multi-purpose voucher / gift card (`_o3d_is_voucher` yes) with no tax rate id and no tax. A multi-purpose voucher is not a supply for VAT
 *     when issued (owner ruling: vouchers = No VAT), so it posts on NONE instead of falling to the order default (field-mapping.ts `giftCardNoTax`).
 */
export const SALES_NO_TAX_LINE_KINDS = ['fee-no-tax', 'eu-vat-recovery', 'rounding-difference', 'store-credit-no-tax', 'gift-card-no-tax'] as const
export type SalesNoTaxLineKind = (typeof SALES_NO_TAX_LINE_KINDS)[number]

export function isSalesNoTaxLineKind(value: unknown): value is SalesNoTaxLineKind {
  return typeof value === 'string' && (SALES_NO_TAX_LINE_KINDS as readonly string[]).includes(value)
}

/** True for `NONE` in any case, with surrounding whitespace ignored. */
export function isNoTaxType(taxType: string | null | undefined): boolean {
  return typeof taxType === 'string' && taxType.trim().toUpperCase() === NO_TAX_TYPE
}

export type SalesDocumentTaxTypeProblem = {
  /** Where on the document: `line 2 "Widget"`, `shipping`, `order discount`. */
  where: string
  kind: 'missing' | 'explicit-none' | 'inconsistent'
}

type TaxTypedLine = { description?: unknown; taxType?: unknown; noTaxKind?: unknown }

export type SalesDocumentTaxTypeInput = {
  lines?: ReadonlyArray<TaxTypedLine> | null
  shippingAmount?: unknown
  shippingAccountCode?: unknown
  shippingTaxType?: unknown
  discountAmount?: unknown
  discountAccountCode?: unknown
  discountTaxType?: unknown
  /** The order discount split by tax code (its tax was apportioned across the line rates): when present each part carries its own code and they add up to `discountAmount`. */
  discountParts?: ReadonlyArray<{ amount?: unknown; taxType?: unknown; noTaxKind?: unknown }> | null
}

function isBlank(value: unknown): boolean {
  return typeof value !== 'string' || value.trim() === ''
}

function isPositive(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function lineLabel(line: TaxTypedLine, index: number): string {
  const description = typeof line.description === 'string' ? line.description.trim() : ''
  return description ? `line ${index + 1} "${description}"` : `line ${index + 1}`
}

/**
 * Every part of a sales invoice or credit note that would reach the ledger without a decided tax code.
 *
 * Shipping and the discount are only inspected when the connector would actually emit them (a positive amount),
 * (a positive amount AND an account code: the Xero builder drops either one without the other), because a line that
 * is not sent has no code to get wrong. A credit note has neither field and is covered by
 * the same function.
 */
/**
 * WHICH OF A SALES DOCUMENT'S SHIPPING AND DISCOUNT LINES THE CONNECTOR WILL ACTUALLY SEND. One decision, used by the Xero builder when it assembles the
 * lines, by the tax-type check below and by the invoice-to-order reconciliation, so what is checked is exactly what goes out: an amount with no account
 * code is dropped by the builder, and a reconciliation that counted it would pass an invoice short of that money.
 */
export type SalesDocumentExtras = Pick<SalesDocumentTaxTypeInput, 'shippingAmount' | 'shippingAccountCode' | 'discountAmount' | 'discountAccountCode'>

export function connectorEmitsShipping<T extends SalesDocumentExtras>(doc: T): doc is T & { shippingAmount: number; shippingAccountCode: string } {
  return isPositive(doc.shippingAmount) && !isBlank(doc.shippingAccountCode)
}

/** The valid parts of an order discount split by tax code, or null when the document carries none (the single discount line then). A malformed or non-adding set is reported by findSalesDocumentTaxTypeProblems, never silently dropped. */
export function discountPartsOf(doc: Pick<SalesDocumentTaxTypeInput, 'discountParts'>): ReadonlyArray<{ amount: number; taxType?: string; noTaxKind?: string }> | null {
  const parts = doc.discountParts
  if (!Array.isArray(parts) || parts.length === 0) return null
  return parts as ReadonlyArray<{ amount: number; taxType?: string; noTaxKind?: string }>
}

function discountPartsAddUp(doc: SalesDocumentTaxTypeInput): boolean {
  const parts = discountPartsOf(doc)
  if (!parts) return true
  if (parts.some((p) => !isPositive(p.amount))) return false
  const sum = parts.reduce((t, p) => t + Number(p.amount), 0)
  return Math.abs(sum - Number(doc.discountAmount)) < 0.005 + 1e-9
}

export function connectorEmitsDiscount<T extends SalesDocumentExtras>(doc: T): doc is T & { discountAmount: number; discountAccountCode: string } {
  return isPositive(doc.discountAmount) && !isBlank(doc.discountAccountCode)
}

/** The mapping setting an amount is waiting on when the connector would drop it (a positive amount with no account code), else null. */
export function droppedExtraMapping(doc: SalesDocumentExtras): 'shipping' | 'discount' | null {
  if (isPositive(doc.shippingAmount) && !connectorEmitsShipping(doc)) return 'shipping'
  if (isPositive(doc.discountAmount) && !connectorEmitsDiscount(doc)) return 'discount'
  return null
}

export function findSalesDocumentTaxTypeProblems(doc: SalesDocumentTaxTypeInput): SalesDocumentTaxTypeProblem[] {
  const problems: SalesDocumentTaxTypeProblem[] = []
  const lines = Array.isArray(doc.lines) ? doc.lines : []
  lines.forEach((line, index) => {
    if (isBlank(line.taxType)) {
      problems.push({ where: lineLabel(line, index), kind: 'missing' })
    } else if (isNoTaxType(line.taxType as string) && !isSalesNoTaxLineKind(line.noTaxKind)) {
      problems.push({ where: lineLabel(line, index), kind: 'explicit-none' })
    }
  })
  const parts = connectorEmitsDiscount(doc) ? discountPartsOf(doc) : null
  if (parts && !discountPartsAddUp(doc)) problems.push({ where: 'order discount (its per-rate parts do not add up to the discount)', kind: 'inconsistent' })
  for (const [where, emitted, taxType] of [
    ['shipping', connectorEmitsShipping(doc), doc.shippingTaxType],
    // With per-rate parts the discount is sent on the parts' codes, so those are what is checked; the header code is then not sent.
    ...(parts ? [] : [['order discount', connectorEmitsDiscount(doc), doc.discountTaxType] as const]),
  ] as const) {
    if (!emitted) continue
    if (isBlank(taxType)) problems.push({ where, kind: 'missing' })
    else if (isNoTaxType(taxType as string)) problems.push({ where, kind: 'explicit-none' })
  }
  parts?.forEach((part, index) => {
    const where = `order discount part ${index + 1}`
    if (isBlank(part.taxType)) problems.push({ where, kind: 'missing' })
    // Only the gift cards' share of a discount may carry No VAT.
    else if (isNoTaxType(part.taxType as string) && part.noTaxKind !== 'gift-card-no-tax') problems.push({ where, kind: 'explicit-none' })
  })
  return problems
}

/**
 * The operator-facing refusal, or `null` when every part carries a decided code. The text names each part and
 * says what to fix; it is the `error` of an ordinary failed sync row, so it shows on /sync.
 */
export function describeSalesDocumentTaxTypeRefusal(
  document: string,
  problems: ReadonlyArray<SalesDocumentTaxTypeProblem>,
): string | null {
  if (problems.length === 0) return null
  const missing = problems.filter((p) => p.kind === 'missing').map((p) => p.where)
  const none = problems.filter((p) => p.kind === 'explicit-none').map((p) => p.where)
  const parts: string[] = []
  if (missing.length > 0) parts.push(`no tax type on ${missing.join(', ')}`)
  if (none.length > 0) parts.push(`"No VAT" (NONE) on ${none.join(', ')}, which is not a line kind allowed to carry it`)
  const inconsistent = problems.filter((p) => p.kind === 'inconsistent').map((p) => p.where)
  if (inconsistent.length > 0) parts.push(`${inconsistent.join(', ')}`)
  return (
    `NOTHING WAS SENT. ${document} was refused: ${parts.join('; ')}. IMS never posts a sales line on "No VAT" by default - `
    + `a missing code is a mapping fault, and an explicit "No VAT" is only accepted on a line that names why it carries no tax. `
    + `Map the tax rate to a real accounting tax type in IMS (or, for a rate that is deliberately NONE, give it a real type), `
    + `then queue the document again: re-import an order that came from WooCommerce, or use Build again on /sync for a webshop order's sales invoice.`
  )
}

/** Convenience for the poster and the connectors: the refusal text for a document, or `null` to proceed. */
export function salesDocumentTaxTypeRefusal(document: string, doc: SalesDocumentTaxTypeInput): string | null {
  return describeSalesDocumentTaxTypeRefusal(document, findSalesDocumentTaxTypeProblems(doc))
}
