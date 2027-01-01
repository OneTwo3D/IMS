/**
 * THE CREDIT NOTE THAT CLOSES AN ORDER TOTALS WHAT IS LEFT OF THE INVOICE. The last of several refunds (or a chargeback) is told the total it has to
 * come to: the invoice as posted, less the earlier credit notes. It travels in the payload's `orderTotal`, which the Xero writer turns into a Rounding line.
 *
 * THE RULE ABOVE EVERYTHING ELSE HERE: this can never stop, delay or alter a credit note that posts without it, other than by that Rounding line. So a
 * target is set only when every figure behind it can be established; anything unknown, unreadable or thrown leaves the payload exactly as it was. A target
 * that is set records what it replaced (`closingTarget`), and the writer falls back to that if it cannot plan the line when it posts (the Rounding account
 * or the tax-rate list can change between queueing and posting).
 */
import type { XeroTaxRateOf, XeroTotalLine } from '@/lib/connectors/xero/write-path'
import { planXeroRoundingLine, predictXeroDocumentTotal, xeroUnitDpFields } from '@/lib/connectors/xero/write-path'
import { salesInvoiceRoundingInput } from '@/lib/connectors/xero/invoices'
import type { InvoiceData } from '@/lib/connectors/types'
import { EU_VAT_TREATMENT_PAYLOAD_KEY } from '@/lib/domain/accounting/eu-vat-treatment'
import { invoiceToReverse, refusedCreditNoteError } from '@/lib/domain/accounting/eu-vat-credit-note'
import { LEDGER_STANDING_SELECT, ledgerStanding, type LedgerStandingRow } from '@/lib/domain/accounting/ledger-standing'
import { STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY } from '@/lib/domain/accounting/store-credit-settlement'
import { currencyMinorUnits, roundQuantity, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { typedRefundGross } from '@/lib/domain/sales/refund-remaining'

export type ClosingCreditNoteReader = {
  salesOrder: {
    findUnique(args: { where: { id: string }; select: { refundStatus: true; accountingInvoiceId: true } }): Promise<{ refundStatus: string; accountingInvoiceId: string | null } | null>
  }
  salesOrderRefund: {
    findMany(args: { where: { orderId: string; deletedAt: null }; select: { id: true; chargeback: true; createdAt: true } }): Promise<Array<{ id: string; chargeback: boolean; createdAt: Date }>>
  }
  accountingSyncLog: {
    findMany(args: {
      where:
        | { referenceType: 'SalesOrder'; referenceId: string; type: { in: Array<'SALES_INVOICE' | 'SALES_INVOICE_UPDATE'> } }
        | { referenceType: 'SalesOrderRefund'; referenceId: { in: string[] }; type: 'CREDIT_NOTE' }
      select: typeof LEDGER_STANDING_SELECT & { createdAt: true; payload: true; referenceId: true; connector: true }
    }): Promise<Array<LedgerStandingRow & { createdAt: Date; payload: unknown; referenceId: string; connector: string }>>
  }
}

export type ClosingCreditNoteDeps = {
  /** The effective rates of the stored Xero tax-rate list: the ones the writer predicts with. */
  loadRates: () => Promise<{ ok: true; rateOf: XeroTaxRateOf } | { ok: false; error: string }>
}

type Payload = Record<string, unknown>

/** The total Xero holds for a document built from these lines, the writer's own Rounding line included. Null when it cannot be predicted. */
function documentTotal(lines: unknown, extraLines: readonly XeroTotalLine[], inclusive: boolean, orderTotal: number | null, rateOf: XeroTaxRateOf): Decimal | null {
  if (!Array.isArray(lines) || lines.length === 0) return null
  const priced: XeroTotalLine[] = []
  for (const l of lines as Array<Record<string, unknown>>) {
    const quantity = Number(l?.quantity)
    const unitAmount = Number(l?.unitAmount)
    if (!Number.isFinite(quantity) || !Number.isFinite(unitAmount)) return null
    priced.push({ quantity, unitAmount, taxType: typeof l.taxType === 'string' ? l.taxType : null, discountAmount: typeof l.discountAmount === 'number' ? l.discountAmount : null })
  }
  try {
    // Any non-blank account lets the planner size the line: a document that posted, posted with one.
    const adjustment = planXeroRoundingLine({ lines: priced, extraLines, lineAmountsIncludeTax: inclusive, orderTotal, account: 'rounding', rateOf, what: 'This document' })
    const sent: XeroTotalLine[] = [...priced.map((l) => ({ ...l, unitAmount: xeroUnitDpFields(l.quantity, l.unitAmount).UnitAmount })), ...extraLines]
    if (adjustment) sent.push({ quantity: 1, unitAmount: Number(adjustment.UnitAmount), taxType: 'NONE' })
    const predicted = predictXeroDocumentTotal(sent, inclusive, rateOf)
    return predicted.ok ? predicted.total : null
  } catch {
    return null
  }
}

const statedOrderTotal = (payload: Payload): number | null => (typeof payload.orderTotal === 'number' && Number.isFinite(payload.orderTotal) ? payload.orderTotal : null)

/** A document the EU scheme treatment rebuilt: its total is proven against the refund's own stated figures, so it is left alone. */
function euSchemeShaped(payload: Payload): boolean {
  const marker = payload[EU_VAT_TREATMENT_PAYLOAD_KEY] as { route?: unknown } | null | undefined
  return marker != null && marker.route !== 'none'
}

/** What the invoice VERSION XERO HOLDS totals there; null when that is not known. */
function postedInvoiceTotal(rows: ReadonlyArray<LedgerStandingRow & { createdAt: Date; payload: unknown }>, accountingInvoiceId: string | null, rateOf: XeroTaxRateOf): Decimal | null {
  const picked = invoiceToReverse(rows)
  if (!picked.ok || !picked.payload) return null
  // The order must still be linked to that very document: an invoice voided and deleted (or re-issued) releases or changes the link.
  const row = rows.find((r) => r.payload === picked.payload)
  if (!accountingInvoiceId || row?.externalTransactionId !== accountingInvoiceId) return null
  const payload = picked.payload
  // Store-credit lines are added when the invoice is posted, so the payload alone does not say what it totals.
  if (payload[STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY] != null || euSchemeShaped(payload)) return null
  try {
    const input = salesInvoiceRoundingInput(payload as unknown as InvoiceData)
    return documentTotal(input.lines, input.extraLines ?? [], input.lineAmountsIncludeTax, input.orderTotal ?? null, rateOf)
  } catch {
    return null
  }
}

/**
 * What an earlier live refund's credit note comes to; null when unsure. Exactly ONE row not proven unposted, on Xero, either confirmed posted or still
 * queued (its frozen payload is what posts). Failed, cancelled without proof, settled by a person, shadowed, refused, compacted or never queued: null.
 */
function earlierCreditNoteTotal(rows: ReadonlyArray<LedgerStandingRow & { payload: unknown; connector: string }>, rateOf: XeroTaxRateOf): Decimal | null {
  const live = rows.filter((row) => ledgerStanding(row) !== 'PROVEN_NOT_POSTED')
  if (live.length !== 1) return null
  const row = live[0]!
  const standing = ledgerStanding(row)
  if (row.connector !== 'xero' || (standing !== 'CONFIRMED_POSTED' && standing !== 'LIVE_WORK')) return null
  const payload = row.payload
  if (!payload || typeof payload !== 'object' || refusedCreditNoteError(payload as Payload) !== null) return null
  const p = payload as Payload
  return documentTotal(p.lines, [], p.lineAmountsIncludeTax === true, statedOrderTotal(p), rateOf)
}

/** The payload to queue: `payload` itself, or `payload` with the closing target in `orderTotal`. Never throws. */
export async function closingCreditNoteTotal(
  client: ClosingCreditNoteReader,
  input: { orderId: string; refundId: string; connector: string | null; currency: string; roundingAccount: string | null | undefined; payload: Payload },
  deps: ClosingCreditNoteDeps,
): Promise<Payload> {
  const { payload } = input
  try {
    const account = input.roundingAccount?.trim() ?? ''
    // How Xero rounds a currency with more than two decimals is unverified: no target there.
    if (input.connector !== 'xero' || !account || currencyMinorUnits(input.currency) > 2) return payload
    if (refusedCreditNoteError(payload) !== null || euSchemeShaped(payload)) return payload

    const [order, refunds] = await Promise.all([
      client.salesOrder.findUnique({ where: { id: input.orderId }, select: { refundStatus: true, accountingInvoiceId: true } }),
      client.salesOrderRefund.findMany({ where: { orderId: input.orderId, deletedAt: null }, select: { id: true, chargeback: true, createdAt: true } }),
    ])
    const self = refunds.find((r) => r.id === input.refundId)
    if (!order || !self || !(self.chargeback || order.refundStatus === 'FULL')) return payload
    const others = refunds.filter((r) => r.id !== self.id)
    // Only the LAST refund closes the order: an earlier one retried after it must not take the remainder too.
    if (others.some((r) => r.createdAt.getTime() >= self.createdAt.getTime())) return payload

    const select = { ...LEDGER_STANDING_SELECT, createdAt: true, payload: true, referenceId: true, connector: true } as const
    const [invoiceRows, creditRows, rates] = await Promise.all([
      client.accountingSyncLog.findMany({ where: { referenceType: 'SalesOrder', referenceId: input.orderId, type: { in: ['SALES_INVOICE', 'SALES_INVOICE_UPDATE'] } }, select }),
      others.length === 0 ? Promise.resolve([]) : client.accountingSyncLog.findMany({ where: { referenceType: 'SalesOrderRefund', referenceId: { in: others.map((r) => r.id) }, type: 'CREDIT_NOTE' }, select }),
      deps.loadRates(),
    ])
    if (!rates.ok) return payload
    const invoiceTotal = postedInvoiceTotal(invoiceRows, order.accountingInvoiceId, rates.rateOf)
    if (invoiceTotal === null) return payload

    let target = invoiceTotal
    for (const other of others) {
      const total = earlierCreditNoteTotal(creditRows.filter((row) => row.referenceId === other.id), rates.rateOf)
      if (total === null) return payload
      target = target.sub(total)
    }
    const inclusive = payload.lineAmountsIncludeTax === true
    const stated = statedOrderTotal(payload)
    // What the writer falls back to. A typed refund's own target (`typedRefundCreditNoteTotal`) is no safer than this one, so it is skipped over.
    const previous = payload.closingTarget ? (payload.closingTarget as { previous: number | null }).previous : stated
    const own = documentTotal(payload.lines, [], inclusive, stated, rates.rateOf)
    // A gap of zero is not carried: the document already comes to it, and the payload stays exactly what it was.
    if (own === null || target.lte(toDecimal(0)) || roundQuantity(target, 2).eq(own)) return payload
    const orderTotal = roundQuantity(target, 2).toNumber()
    // The planner's own cap, on the writer's own inputs: past it the difference is not rounding, and it throws.
    const planned = documentTotal(payload.lines, [], inclusive, orderTotal, rates.rateOf)
    if (planned === null || !planned.eq(roundQuantity(target, 2))) return payload
    return { ...payload, orderTotal, closingTarget: { previous } }
  } catch {
    return payload
  }
}

export type TypedRefundCreditNoteReader = {
  salesOrderRefund: {
    findUnique(args: { where: { id: string }; select: { storefrontAmountForeign: true; easFeeGapForeign: true } }): Promise<{ storefrontAmountForeign: DecimalInput | null; easFeeGapForeign: DecimalInput | null } | null>
  }
}

/**
 * THE CREDIT NOTE OF A REFUND TYPED WITH ITS VAT INCLUDED TOTALS THAT FIGURE. The stored line is net, and Xero adds VAT to it rounded to 2dp, which
 * misses some figures by a penny (0.15 at 20% becomes 0.16, and no 2dp net gives 0.15). Where it does, the typed figure travels in `orderTotal` and
 * the writer posts the difference as its Rounding line; where the lines already total it, the payload is left alone. The same rule as above: never
 * stops a credit note, and a difference past a minor unit per line is not this rounding and changes nothing. Never throws.
 */
export async function typedRefundCreditNoteTotal(
  client: TypedRefundCreditNoteReader,
  input: { refundId: string; connector: string | null; currency: string; roundingAccount: string | null | undefined; payload: Payload },
  deps: ClosingCreditNoteDeps,
): Promise<Payload> {
  const { payload } = input
  try {
    if (input.connector !== 'xero' || !input.roundingAccount?.trim() || currencyMinorUnits(input.currency) > 2) return payload
    // A stated order total (the whole invoice reversed) is the ledger's figure and stands.
    if (statedOrderTotal(payload) !== null || refusedCreditNoteError(payload) !== null || euSchemeShaped(payload)) return payload
    const refund = await client.salesOrderRefund.findUnique({ where: { id: input.refundId }, select: { storefrontAmountForeign: true, easFeeGapForeign: true } })
    const typed = refund ? typedRefundGross(refund) : null
    if (typed === null) return payload
    const rates = await deps.loadRates()
    if (!rates.ok) return payload
    const inclusive = payload.lineAmountsIncludeTax === true
    const target = roundQuantity(toDecimal(typed), 2)
    const own = documentTotal(payload.lines, [], inclusive, null, rates.rateOf)
    const lineCount = (payload.lines as unknown[]).length
    if (own === null || own.eq(target) || target.lte(toDecimal(0)) || own.sub(target).abs().gt(toDecimal('0.01').mul(lineCount))) return payload
    const orderTotal = target.toNumber()
    const planned = documentTotal(payload.lines, [], inclusive, orderTotal, rates.rateOf)
    if (planned === null || !planned.eq(target)) return payload
    return { ...payload, orderTotal, closingTarget: { previous: null } }
  } catch {
    return payload
  }
}
