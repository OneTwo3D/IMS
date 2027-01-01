import { invoiceToReverse } from '@/lib/domain/accounting/eu-vat-credit-note'
import { LEDGER_STANDING_SELECT, type LedgerStandingRow } from '@/lib/domain/accounting/ledger-standing'
import { orderTotalRoundingBound } from '@/lib/connectors/xero/write-path'
import { toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { countedStoreCredit, orderRefundTotals, type StoreCreditFacts } from '@/lib/domain/sales/refund-remaining'

/**
 * o3d-hqvrp.389: whether a credit note that FULLY reverses an invoice carries the order total follows HOW THE INVOICE WAS POSTED, never the setting's current value.
 * An invoice posted with `xero_round_to_order_total_enabled` on carries a Rounding line and totals the order total; one posted with it off totals the per-line figure. A credit
 * note raised after the setting was flipped must still match the invoice it clears, in both directions. The invoice's own payload (the sync row that posted it, which keeps
 * `orderTotal` even though it is not part of the posting key) is the record of that.
 */
export interface InvoiceSyncRowReader {
  accountingSyncLog: {
    findMany(args: {
      where: { referenceType: 'SalesOrder'; referenceId: string; type: { in: Array<'SALES_INVOICE' | 'SALES_INVOICE_UPDATE'> } }
      select: typeof LEDGER_STANDING_SELECT & { createdAt: true; payload: true }
    }): Promise<Array<LedgerStandingRow & { createdAt: Date; payload: unknown }>>
  }
}

/**
 * The order total of the invoice VERSION XERO HOLDS; null when it carried none (posted per line) or when which version Xero holds is not known.
 * The version is chosen by `invoiceToReverse`, the same rule a whole-order reversal uses: the newest row not proven unposted must be CONFIRMED_POSTED. A newer queued, failed-unknown
 * or cancelled-unproven row is never read from, and when the newest version's standing is unknown nothing is carried (the credit note posts per line, which can differ by pennies).
 * The document at full goods value: store credit lines the connector adds when it posts (store-credit-settlement.ts) are not taken off, as a credit note carries none.
 */
export async function invoicePostedOrderTotal(client: InvoiceSyncRowReader, orderId: string): Promise<number | null> {
  const rows = await client.accountingSyncLog.findMany({
    where: { referenceType: 'SalesOrder', referenceId: orderId, type: { in: ['SALES_INVOICE', 'SALES_INVOICE_UPDATE'] } },
    select: { ...LEDGER_STANDING_SELECT, createdAt: true, payload: true },
  })
  const picked = invoiceToReverse(rows)
  if (!picked.ok) return null
  const payload = picked.payload
  if (!payload || typeof payload !== 'object') return null
  const total = (payload as { orderTotal?: unknown }).orderTotal
  return typeof total === 'number' && Number.isFinite(total) && total > 0 ? total : null
}

type ReversingRefund = {
  id: string
  chargeback: boolean
  /** Net, in the order's currency (`totalsBasis` 'NET'; older rows hold gross). */
  totalForeign: DecimalInput
  /** Gross, as the refund's source stated it; stored for EU scheme orders only. */
  statedGrossForeign: DecimalInput | null
  totalsBasis: string | null
}

/** The order as it stands, in its own currency: what was left to pay after store credit, the VAT on all it sold, and the store credit used. */
type OrderAmounts = StoreCreditFacts & { totalForeign: DecimalInput; taxForeign: DecimalInput }

function netWithOrderVat(net: Decimal, order: OrderAmounts): Decimal {
  const tax = toDecimal(order.taxForeign)
  const orderNet = orderRefundTotals({ total: order.totalForeign, tax, storeCredit: countedStoreCredit(order) }).net
  // Multiplied before it is divided, so that the order's own net gives back its VAT exactly.
  return net.add(orderNet.isZero() ? tax : tax.mul(net).div(orderNet))
}

/**
 * Whether the refund's OWN amount is the whole invoice, within what the rounding planner accepts for the note. Its gross is the source's stated figure where one is stored,
 * else its net plus the order's VAT in proportion to that net (a part kept back is kept with its VAT). The order's net takes in its counted store credit (`orderRefundTotals`). An order with no net (its total is all VAT) has no proportion to take:
 * the whole VAT is added. The proportion is the order's AVERAGE rate: on mixed rates a part kept at a higher rate than that is counted with too little VAT, so it can still be taken as whole. Never the sum of the note's lines: a note that should
 * reverse the whole invoice and lacks a line must still be refused when it is sent. A refund stored before the net basis cannot be judged and is taken as whole.
 */
function refundsWholeInvoice(refund: ReversingRefund, order: OrderAmounts, invoiceTotal: number, noteLines: ReadonlyArray<{ quantity: number }>): boolean {
  if (refund.totalsBasis !== 'NET') return true
  const gross = refund.statedGrossForeign != null ? toDecimal(refund.statedGrossForeign) : netWithOrderVat(toDecimal(refund.totalForeign), order)
  return gross.sub(invoiceTotal).abs().lte(orderTotalRoundingBound({ lines: noteLines, lineAmountsIncludeTax: false }))
}

/**
 * The `orderTotal` a credit note carries: the invoice's own, for a chargeback, or for the order's single FULL refund when that refund's amount is the invoice total at full goods value (`invoicePostedOrderTotal`).
 * "FULL" alone is not enough: a rounding allowance of the net total may still be left.
 */
export async function fullReversalOrderTotal(
  client: InvoiceSyncRowReader,
  orderId: string,
  order: (OrderAmounts & { refundStatus: string; refunds: ReversingRefund[] }) | null,
  refundId: string,
  noteLines: ReadonlyArray<{ quantity: number }>,
): Promise<{ orderTotal?: number }> {
  if (!order) return {}
  const only = order.refunds.length === 1 && order.refunds[0]!.id === refundId ? order.refunds[0]! : null
  if (!only || !(only.chargeback || order.refundStatus === 'FULL')) return {}
  const total = await invoicePostedOrderTotal(client, orderId)
  if (total == null || !(only.chargeback || refundsWholeInvoice(only, order, total, noteLines))) return {}
  return { orderTotal: total }
}
