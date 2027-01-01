/**
 * Read ONE posted sales invoice or credit note back from Xero, as data, for the PDF IMS renders itself. READ ONLY: one GET, through the client's budget,
 * egress authorisation and tenant pinning. Fails closed: a field the document depends on that is missing or unreadable is a failure, never a
 * guessed value.
 */
import type { PostedLedgerDocument, PostedLedgerLine } from '@/lib/domain/invoice-documents/ims/ledger-document'
import { xeroGet, type RequiredXeroConnection } from './api'
import { xeroDocumentDate } from './order-credit-notes'

export type PostedDocumentRead =
  | { ok: true; document: PostedLedgerDocument; connection?: RequiredXeroConnection }
  | { ok: false; error: string; /** Rate-limited, refused or not sent: the sweep stops. */ stop?: boolean }

type Row = Record<string, unknown>

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
const amount = (value: unknown): string | null => (typeof value === 'number' && Number.isFinite(value) ? String(value) : null)

function readLine(row: Row): PostedLedgerLine | null {
  const lineAmount = amount(row.LineAmount)
  const taxAmount = amount(row.TaxAmount ?? 0)
  const quantity = amount(row.Quantity ?? 0)
  if (lineAmount === null || taxAmount === null || quantity === null) return null
  return {
    description: text(row.Description), quantity, lineAmount, taxAmount,
    taxType: text(row.TaxType), accountCode: text(row.AccountCode), itemCode: text(row.ItemCode),
  }
}

export function parsePostedInvoice(inv: Row): PostedLedgerDocument | null {
  const id = text(inv.InvoiceID)
  const number = text(inv.InvoiceNumber)
  const status = text(inv.Status).toUpperCase()
  const currency = text(inv.CurrencyCode).toUpperCase()
  const date = xeroDocumentDate(inv)
  const subTotal = amount(inv.SubTotal)
  const totalTax = amount(inv.TotalTax)
  const total = amount(inv.Total)
  const mode = text(inv.LineAmountTypes)
  if (!id || !number || !status || !currency || !date || subTotal === null || totalTax === null || total === null) return null
  if (!['Exclusive', 'Inclusive', 'NoTax'].includes(mode) || !Array.isArray(inv.LineItems)) return null
  const lines = inv.LineItems.map((line) => readLine(line as Row))
  if (lines.some((line) => line === null)) return null
  const rate = amount(inv.CurrencyRate)
  return {
    id, number, status, date, currency, subTotal, totalTax, total,
    dueDate: xeroDocumentDate({ DateString: inv.DueDateString, Date: inv.DueDate }),
    currencyRate: rate,
    amountsInclusive: mode === 'Inclusive',
    amountDue: amount(inv.AmountDue),
    reference: text(inv.Reference) || null,
    contactName: text((inv.Contact as Row | undefined)?.Name) || null,
    lines: lines as PostedLedgerLine[],
  }
}

export async function readPostedXeroInvoice(
  invoiceId: string,
  deps: { get: <T>(path: string) => Promise<{ ok: boolean; status: number; data?: T; error?: string; tenantId?: string; connectionGeneration?: string | null }> } = { get: (path) => xeroGet(path) },
): Promise<PostedDocumentRead> {
  let res: Awaited<ReturnType<typeof deps.get<{ Invoices?: Row[] }>>>
  try {
    res = await deps.get<{ Invoices?: Row[] }>(`Invoices/${encodeURIComponent(invoiceId)}`)
  } catch (error) {
    return { ok: false, error: `the invoice read threw: ${String(error)}` }
  }
  if (!res.ok) return { ok: false, error: res.error ?? `the invoice read failed with HTTP ${res.status}`, stop: [0, 401, 403, 429].includes(res.status) }
  const row = res.data?.Invoices?.length === 1 ? res.data.Invoices[0] : undefined
  if (!row || text(row.Type) !== 'ACCREC') return { ok: false, error: 'the invoice read did not return one sales invoice' }
  const document = parsePostedInvoice(row)
  if (!document || document.id.toLowerCase() !== invoiceId.toLowerCase()) return { ok: false, error: 'the invoice came back without the fields IMS needs to state it' }
  const tenantId = text(res.tenantId)
  return { ok: true, document, connection: tenantId ? { tenantId, connectionGeneration: res.connectionGeneration ?? null } : undefined }
}

/** A sales credit note in the same shape: its own id and number, and nothing due. */
export async function readPostedXeroCreditNote(
  creditNoteId: string,
  deps: { get: <T>(path: string) => Promise<{ ok: boolean; status: number; data?: T; error?: string; tenantId?: string; connectionGeneration?: string | null }> } = { get: (path) => xeroGet(path) },
): Promise<PostedDocumentRead> {
  let res: Awaited<ReturnType<typeof deps.get<{ CreditNotes?: Row[] }>>>
  try {
    res = await deps.get<{ CreditNotes?: Row[] }>(`CreditNotes/${encodeURIComponent(creditNoteId)}`)
  } catch (error) {
    return { ok: false, error: `the credit note read threw: ${String(error)}` }
  }
  if (!res.ok) return { ok: false, error: res.error ?? `the credit note read failed with HTTP ${res.status}`, stop: [0, 401, 403, 429].includes(res.status) }
  const row = res.data?.CreditNotes?.length === 1 ? res.data.CreditNotes[0] : undefined
  if (!row || text(row.Type) !== 'ACCRECCREDIT') return { ok: false, error: 'the credit note read did not return one sales credit note' }
  const document = parsePostedInvoice({ ...row, InvoiceID: row.CreditNoteID, InvoiceNumber: row.CreditNoteNumber, DueDate: undefined, DueDateString: undefined, AmountDue: undefined })
  if (!document || document.id.toLowerCase() !== creditNoteId.toLowerCase()) return { ok: false, error: 'the credit note came back without the fields IMS needs to state it' }
  const tenantId = text(res.tenantId)
  return { ok: true, document, connection: tenantId ? { tenantId, connectionGeneration: res.connectionGeneration ?? null } : undefined }
}
