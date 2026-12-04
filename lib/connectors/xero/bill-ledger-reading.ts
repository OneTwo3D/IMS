/**
 * Read-only reading of a bill's standing in the ledger (amount still due), for the bill payment guard
 * (lib/domain/accounting/bill-payment-ledger-guard.ts). One GET by id, bound to the document asked for
 * (readSingleXeroDocument), amounts read through the shared ledger reader. Anything unreadable is
 * reported as such, never as "unpaid".
 */
import type { BillLedgerReading } from '@/lib/domain/accounting/bill-payment-ledger-guard'
import { ledgerCurrencyCode, readLedgerStatedAmount } from './invoice-delta'
import { readSingleXeroDocument } from './single-document'

export type BillGet = <T>(path: string) => Promise<{ ok: boolean; status: number; data?: T; error?: string }>

type XeroBillBody = { InvoiceID?: string; InvoiceNumber?: string; CurrencyCode?: string; AmountDue?: unknown; Status?: unknown }

export async function readBillLedgerStanding(accountingInvoiceId: string, get: BillGet): Promise<BillLedgerReading> {
  let res: Awaited<ReturnType<BillGet>>
  try {
    res = await get<unknown>(`Invoices/${encodeURIComponent(accountingInvoiceId)}`)
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
  if (!res.ok) return { ok: false, reason: res.error ?? `HTTP ${res.status}` }
  const read = readSingleXeroDocument<XeroBillBody>(res.data, 'Invoices', 'InvoiceID', accountingInvoiceId)
  if (read.status === 'unreadable') return { ok: false, reason: read.reason }
  const currency = ledgerCurrencyCode(read.document.CurrencyCode)
  const number = typeof read.document.InvoiceNumber === 'string' ? read.document.InvoiceNumber.trim() : ''
  return {
    ok: true,
    billNumber: number || null,
    amountDue: readLedgerStatedAmount(read.document.AmountDue, currency),
    currency,
    status: typeof read.document.Status === 'string' && read.document.Status.trim() ? read.document.Status.trim().toUpperCase() : null,
  }
}
