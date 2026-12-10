/**
 * Push purchase invoices as bills (ACCPAY) to Xero.
 */

import { xeroPost, xeroPut } from './api'
import { assertXeroLineQuantitiesKept, planXeroRoundingLine, xeroUnitDpFields, type XeroTaxRateOf } from './write-path'
import { resolveUnitDpRoundingAccount } from './unit-dp-rounding'
import { findOrCreateContact } from './contacts'
import { xeroDocumentRevisionAt } from './document-revision'
import { foreignCurrencyRateProblem, isXeroForeignCurrencyRateError, xeroCurrencyRateOrRefuse } from './fx'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { purchaseDocumentTaxTypeRefusal } from '@/lib/domain/accounting/purchase-document-tax-types'
import type { BillData, InvoiceLine } from '../types'

/** A bill that would have posted a line with no decided tax type. Thrown by the builder; `preparePurchaseBillPayload` turns it into a refusal. */
export class XeroPurchaseDocumentTaxTypeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'XeroPurchaseDocumentTaxTypeError'
  }
}

export function isXeroPurchaseDocumentTaxTypeError(error: unknown): error is XeroPurchaseDocumentTaxTypeError {
  return error instanceof XeroPurchaseDocumentTaxTypeError
}

type XeroInvoiceResponse = {
  Invoices: Array<{
    InvoiceID: string
    InvoiceNumber: string
    Status: string
    // o3d-cvj9 r3: Xero's own revision stamp for the bill, applied by THIS write — the ordering key
    // for two competing revisions of one document. See xeroDocumentRevisionAt.
    UpdatedDateUTC?: string
  }>
}

// Exported for unit tests (o3d-q0x56.3): the CurrencyRate decision is made here.
/** Each line's quantity and exact per-unit price after any line discount, which is folded into the unit price (ACCPAY has no line discount). Quantity is never altered. */
function billEffectiveLines(data: BillData): Array<{ quantity: number; unitAmount: number; taxType?: string }> {
  return data.lines.map((line: InvoiceLine) => {
    let unitAmount = line.unitAmount
    if (line.discountAmount && line.discountAmount > 0 && line.quantity > 0) unitAmount = Math.max(0, line.unitAmount - line.discountAmount / line.quantity)
    return { quantity: line.quantity, unitAmount, taxType: line.taxType }
  })
}

export function buildPurchaseBillPayload(
  data: BillData,
  status: string,
  contactId: string,
  /** The organisation's base currency. REQUIRED: whether a missing CurrencyRate is allowed depends on it (o3d-q0x56.3). */
  baseCurrency: string,
  /** The Rounding account the unitdp=4 penny posts to; required only when the lines need one. */
  roundingAccount?: string | null,
  /** The effective rate of a Xero tax type, to predict the document's total with tax; needed only when the lines need a rounding adjustment. */
  taxRateOf?: XeroTaxRateOf,
): Record<string, unknown> {
  // o3d-q0x56.3: decided FIRST. A foreign bill with no usable IMS rate THROWS; a base-currency bill with none omits the field, unchanged.
  const xeroCurrencyRate = xeroCurrencyRateOrRefuse({
    currency: data.currency,
    baseCurrency,
    rateToBase: data.currencyRateToBase,
    what: `Purchase bill ${data.invoiceNumber ?? '(no number)'}`,
  })
  // Xero mandates TaxType on every line, and there is NO default: a missing one is refused, an explicit NONE only where the
  // line names why it carries no tax (lib/domain/accounting/purchase-document-tax-types.ts). Thrown here so a direct caller of
  // the builder cannot produce a payload either; `preparePurchaseBillPayload` asks first so nothing is created in Xero.
  const taxTypeRefusal = purchaseDocumentTaxTypeRefusal(`Purchase bill ${data.invoiceNumber ?? '(no number)'}`, data)
  if (taxTypeRefusal) throw new XeroPurchaseDocumentTaxTypeError(taxTypeRefusal)

  // Build line items. Xero ACCPAY (bills) does NOT support DiscountRate at
  // the line level — so we apply any generic per-line `discountAmount` by
  // reducing `UnitAmount`. Keeping the Xero-specific handling inside the
  // connector means callers can pass the same generic `discountAmount` field
  // regardless of which accounting system is the target.
  const effectiveLines = billEffectiveLines(data)
  const lineItems = data.lines.map((line: InvoiceLine, i) => {
    const xeroLine: Record<string, unknown> = {
      Description: line.description,
      ...xeroUnitDpFields(line.quantity, effectiveLines[i]!.unitAmount),
      AccountCode: line.accountCode,
      TaxType: line.taxType,
    }
    // Per-event purchase FX PPV split: the exact amount and tax IMS decided for the line (see InvoiceLine.lineAmount / taxAmount).
    if (typeof line.lineAmount === 'number') xeroLine.LineAmount = line.lineAmount
    if (typeof line.taxAmount === 'number') xeroLine.TaxAmount = line.taxAmount
    if (line.itemCode) xeroLine.ItemCode = line.itemCode
    return xeroLine
  })
  const roundingLine = planXeroRoundingLine({ lines: effectiveLines, lineAmountsIncludeTax: false, currency: data.currency, account: roundingAccount, rateOf: taxRateOf, what: `Purchase bill ${data.invoiceNumber ?? '(no number)'}` })
  if (roundingLine) lineItems.push(roundingLine)
  assertXeroLineQuantitiesKept(data.lines, lineItems)

  // DueDate is mandatory for AUTHORISED bills — fall back to the bill date.
  const dueDate = data.dueDate || data.date

  const invoice: Record<string, unknown> = {
    Type: 'ACCPAY',
    Contact: { ContactID: contactId },
    LineItems: lineItems,
    Status: status,
    CurrencyCode: data.currency,
    Date: data.date,
    DueDate: dueDate,
  }
  // Stamp the IMS rate so Xero doesn't apply its own daily XE rate.
  if (xeroCurrencyRate != null) invoice.CurrencyRate = xeroCurrencyRate
  if (data.invoiceNumber) invoice.InvoiceNumber = data.invoiceNumber
  if (data.reference) invoice.Reference = data.reference

  return invoice
}

async function preparePurchaseBillPayload(
  data: BillData,
  status: string,
  opts?: { supplierId?: string; supplierEmail?: string },
): Promise<{ success: true; invoice: Record<string, unknown> } | { success: false; error: string }> {
  // BEFORE every round trip: a line with no decided tax type leaves no trace in Xero.
  const taxTypeRefusal = purchaseDocumentTaxTypeRefusal(`Purchase bill ${data.invoiceNumber ?? '(no number)'}`, data)
  if (taxTypeRefusal) return { success: false, error: taxTypeRefusal }

  // o3d-q0x56.3: BEFORE the contact round trip, which creates a contact in Xero. A foreign bill with no usable rate leaves no trace.
  const baseCurrency = await getBaseCurrencyCode()
  const rateProblem = foreignCurrencyRateProblem({
    currency: data.currency, baseCurrency, rateToBase: data.currencyRateToBase, what: `Purchase bill ${data.invoiceNumber ?? '(no number)'}`,
  })
  if (rateProblem) return { success: false, error: rateProblem }
  const rounding = await resolveUnitDpRoundingAccount({ lines: billEffectiveLines(data), lineAmountsIncludeTax: false, currency: data.currency, what: `Purchase bill ${data.invoiceNumber ?? '(no number)'}` })
  if (!rounding.ok) return { success: false, error: rounding.error }

  // Find or create the supplier contact
  const contactResult = await findOrCreateContact(data.contactName, opts?.supplierEmail, true, { supplierId: opts?.supplierId })
  if (!contactResult.success || !contactResult.contactId) {
    return { success: false, error: `Contact error: ${contactResult.error}` }
  }

  // Validate account codes up front — Xero rejects the whole bill otherwise.
  for (const line of data.lines) {
    if (!line.accountCode) {
      return {
        success: false,
        error: `Line "${line.description}" is missing an account code. Configure Account Mapping → Stock in Transit in the Xero integration settings.`,
      }
    }
  }

  try {
    return {
      success: true,
      invoice: buildPurchaseBillPayload(data, status, contactResult.contactId, baseCurrency, rounding.account, rounding.rateOf),
    }
  } catch (error) {
    if (isXeroForeignCurrencyRateError(error) || isXeroPurchaseDocumentTaxTypeError(error)) return { success: false, error: error.message }
    throw error
  }
}

/**
 * Create a purchase bill (ACCPAY) in Xero.
 *
 * PUT, NOT POST — this is where the safety actually lives (o3d-6l3).
 *
 * Xero's `POST /Invoices` is UPDATE-OR-CREATE: given an InvoiceNumber it already holds for this
 * contact it silently REPLACES that invoice and returns its InvoiceID. `PUT /Invoices` is
 * create-only. Creating via POST therefore made every ACCPAY a potential overwrite of an
 * existing one, keyed on a value Xero does not require to be unique — ACCPAY InvoiceNumber is
 * explicitly non-unique, because suppliers number their own documents.
 *
 * Not theoretical: while InvoiceNumber carried our PO reference (identical for every bill against
 * a PO), the second instalment overwrote the first in the live ledger. Two GBP 25 bills became
 * one, payables understated, no error anywhere.
 *
 * Sending the SUPPLIER's number instead makes that collision rare — suppliers rarely reuse a
 * number — but NOT impossible: one who legitimately reuses "123", or a buyer who types the same
 * number twice, resurrects the identical silent overwrite. So the field mapping fixes the
 * SEMANTICS and PUT fixes the FAILURE MODE. With create-only, a duplicate number is refused
 * loudly instead of destroying a payable quietly, which is the right way round: a rejected bill
 * is a five-minute conversation, an overwritten one is a discrepancy nobody finds until the
 * supplier chases payment.
 */
export async function pushPurchaseBill(
  data: BillData,
  status: string = 'AUTHORISED',
  opts?: { idempotencyKey?: string; supplierId?: string; supplierEmail?: string },
): Promise<{ success: boolean; invoiceId?: string; externalRevisionAt?: Date | null; error?: string }> {
  const prepared = await preparePurchaseBillPayload(data, status, opts)
  if (!prepared.success) return prepared

  const res = await xeroPut<XeroInvoiceResponse>('Invoices', prepared.invoice, opts)
  if (!res.ok || !res.data?.Invoices?.length) {
    return { success: false, error: res.error ?? 'Failed to create bill' }
  }

  return {
    success: true,
    invoiceId: res.data.Invoices[0].InvoiceID,
    externalRevisionAt: xeroDocumentRevisionAt(res.data.Invoices[0]),
  }
}

export async function updatePurchaseBill(
  accountingInvoiceId: string,
  data: BillData,
  status: string = 'AUTHORISED',
  opts?: { idempotencyKey?: string; supplierId?: string; supplierEmail?: string },
): Promise<{ success: boolean; invoiceId?: string; externalRevisionAt?: Date | null; error?: string }> {
  const prepared = await preparePurchaseBillPayload(data, status, opts)
  if (!prepared.success) return prepared

  const res = await xeroPost<XeroInvoiceResponse>(`Invoices/${accountingInvoiceId}`, prepared.invoice, opts)
  if (!res.ok || !res.data?.Invoices?.length) {
    return { success: false, error: res.error ?? 'Failed to update bill' }
  }

  return {
    success: true,
    invoiceId: res.data.Invoices[0].InvoiceID,
    externalRevisionAt: xeroDocumentRevisionAt(res.data.Invoices[0]),
  }
}
