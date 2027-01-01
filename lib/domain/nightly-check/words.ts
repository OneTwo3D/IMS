/**
 * WHAT THE NIGHTLY CHECK SAYS TO A PERSON. The reports name their findings by code for the tools that read them (the go-live gate, the
 * preflight, the reconciliation pack); a shop owner is told what was compared, in these words. No severity is changed here: this module only
 * words and sorts the findings for the notification and for the list on the Sync Exceptions page.
 */

import { formatIntlMoney } from '@/lib/money-symbol'
import { XERO_CONNECTION_MISSING_CODE, XERO_CONNECTION_MISSING_SENTENCE } from './ledger-not-compared'

/** One plain sentence per finding code that can be critical. tests/cron/nightly-check-notification.test.ts fails when a report gains a code without one. */
export const PROBLEM_TEXT: Record<string, string> = {
  invariant_report_truncated: 'There were too many problems to list them all',
  stock_negative_quantity: 'Stock on hand is below zero',
  stock_negative_reserved_quantity: 'Reserved stock is below zero',
  stock_reserved_exceeds_quantity: 'More stock is reserved than is on hand',
  stock_reserved_source_mismatch: 'Reserved stock does not match the orders that reserve it',
  allocation_committed_shipment_uncovered: 'A shipment holds more units than are set aside for it',
  allocation_committed_kit_disproportionate: 'The parts of a kit are not set aside in the right proportions',
  cost_layer_negative_received_quantity: 'A stock cost record has a received quantity below zero',
  cost_layer_negative_remaining_quantity: 'A stock cost record has a remaining quantity below zero',
  cost_layer_remaining_exceeds_received: 'A stock cost record has more left than was received',
  stock_movement_negative_quantity: 'A stock movement has a quantity below zero',
  stock_movement_missing_cost_layer: 'A stock movement has no cost recorded behind it',
  stock_movement_missing_cogs_entry: 'A stock movement has no cost of goods recorded',
  shipped_line_missing_cogs_snapshot: 'A shipped order line has no cost of goods recorded',
  sales_order_allocation_passes_do_not_account_for_amount: 'The stock value set aside for an order does not add up',
  shipment_posted_missing_revenue_amount: 'A shipment is marked as sent to the accounts with no sales amount',
  shipment_posted_missing_cogs_amount: 'A shipment is marked as sent to the accounts with no cost amount',
  accounting_sync_missing_reference: 'An entry marked as sent to the accounts has no reference there',
  accounting_sync_journal_unbalanced: 'A journal for the accounts does not balance',
  accounting_sync_failed_without_error: 'An entry for the accounts failed without saying why',
  revenue_posted_without_payment: 'Sales income is recorded for an order that no longer shows as paid',
  sales_order_inventory_allocated_without_revenue_deferral: 'An order has stock value set aside but its sales income was never held back',
  sales_order_shipment_posted_without_prior_stage: 'A shipment reached the accounts before the steps that come first',
  refund_accounting_retry_not_visible: 'A refund still needs its accounting and nothing shows it is being retried',
  refund_accounting_retry_incomplete: 'A refund’s accounting was only partly done',
  sales_order_refund_unearned_reversal_parked: 'Part of a refund’s accounting is waiting for you to confirm an earlier entry',
  sales_order_refund_allocation_basis_unresolved: 'The stock value behind a refund could not be worked out',
  refund_reversal_staged_never_recorded: 'A refund’s accounting entry was prepared but never recorded',
  sales_order_deferred_revenue_stranded: 'Held-back sales income is left on an order that will not ship',
  invoice_basis_allocation_stranded: 'Stock value set aside for an order was left behind',
  sales_order_refund_status_mismatch: 'An order’s status does not match the money refunded on it',
  sales_order_refund_status_without_refunds: 'An order is marked as refunded but has no refund',
}

export const UNKNOWN_PROBLEM_TEXT = 'A records check failed'

/** The named warnings the nightly check tells admins about (NOTIFIABLE_WARNING_CODES), in plain words. */
export const WARNING_TEXT: Record<string, string> = {
  stock_cost_layer_quantity_mismatch: 'Stock on hand does not match its cost records',
  transfer_stranded_in_transit: 'A transfer was sent and has not been received',
  return_in_transit_overdue: 'Returned goods have been on their way back too long',
  return_in_transit_check_failed: 'Returns on their way back could not be checked',
  accounting_sync_failed: 'An entry for the accounts failed to send',
  refund_missing_credit_note_sync: 'A refund has no credit note in the accounts',
  refund_missing_reversal_sync: 'A refund has not been taken back out of the accounts',
  refund_reversal_record_undecidable: 'A refund’s accounting has to be decided by a person',
  refund_return_stock_not_booked: 'Returned goods were not put back into stock',
  allocated_inventory_shipped_order_residue: 'A shipped order still has stock value set aside for it',
  allocated_inventory_comparison_withheld: 'The value of stock set aside for orders could not be compared',
  allocated_inventory_level_difference: 'The value of stock set aside for orders does not match the accounts',
  allocated_inventory_foreign_posting_while_held: 'Something else has written to the account for stock set aside for orders',
  allocated_inventory_check_unavailable: 'The value of stock set aside for orders was not checked',
  allocated_inventory_check_failed: 'The check of stock set aside for orders did not run',
  allocated_inventory_residue_check_failed: 'The check of shipped orders for leftover stock value did not run',
}

/** Findings that say a part of the check did not run, or stopped at its row limit (whatever their severity). Never shown as fine. */
export function isNotCheckedCode(code: string): boolean {
  return /(_row_cap_reached|_report_truncated|_check_failed|_check_unavailable|_unavailable|_inconclusive)$/.test(code)
}

export const NOT_CHECKED_TEXT: Record<string, string> = {
  allocated_inventory_check_failed: 'Stock value set aside for orders',
  allocated_inventory_check_unavailable: 'Stock value set aside for orders',
  allocated_inventory_residue_check_failed: 'Leftover stock value on shipped orders',
  return_in_transit_check_failed: 'Returns on their way back',
  invariant_report_truncated: 'Everything beyond the first records found: there were more than one run can list',
  refund_status_reconciliation_row_cap_reached: 'Some refunds: there were more than one run can check',
  store_credit_allocation_check_failed: 'Store credit used on orders',
  inventory_gl_comparison_unavailable: 'Stock value against Xero',
  cogs_gl_comparison_unavailable: 'Cost of goods sold against Xero',
  transit_gl_comparison_unavailable: 'Stock in transit against Xero',
  [XERO_CONNECTION_MISSING_CODE]: XERO_CONNECTION_MISSING_SENTENCE,
  cogs_subledger_queued_journal_mismatch_unavailable: 'Cost of goods against the journals waiting to be sent',
  cogs_subledger_queued_journal_mismatch_inconclusive: 'Cost of goods against the journals waiting to be sent',
  transit_subledger_queued_journal_mismatch_unavailable: 'Stock in transit against the journals waiting to be sent',
  transit_subledger_queued_journal_mismatch_inconclusive: 'Stock in transit against the journals waiting to be sent',
}

export type CheckDomain = 'inventory' | 'accounting' | 'sales'

export const DOMAIN_TEXT: Record<CheckDomain, string> = {
  inventory: 'stock',
  accounting: 'accounting records',
  sales: 'refunds',
}

/** The comparisons of an IMS figure with a Xero figure. While Xero writes are held the old system posts there, so these are expected to differ. */
export const XERO_COMPARISON_TEXT: Record<string, string> = {
  inventory_gl_subledger_mismatch: 'Stock value',
  cogs_gl_subledger_mismatch: 'Cost of goods sold',
  transit_gl_subledger_mismatch: 'Stock in transit',
}

export type XeroComparison = {
  code: string
  date: string | null
  ims: number | null
  xero: number | null
}

export function xeroComparisonOf(finding: { code: string; details: unknown }): XeroComparison | null {
  if (!Object.prototype.hasOwnProperty.call(XERO_COMPARISON_TEXT, finding.code)) return null
  const details = (finding.details ?? {}) as { balanceDate?: unknown; subledgerValue?: unknown; glBalance?: unknown }
  const figure = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)
  return {
    code: finding.code,
    date: typeof details.balanceDate === 'string' ? details.balanceDate : null,
    ims: figure(details.subledgerValue),
    xero: figure(details.glBalance),
  }
}

export function moneyText(value: number, currency: string): string {
  const number = { minimumFractionDigits: 2, maximumFractionDigits: 2 }
  if (/^[A-Z]{3}$/.test(currency)) return formatIntlMoney(new Intl.NumberFormat('en-GB', { style: 'currency', currency, ...number }), value)
  return new Intl.NumberFormat('en-GB', number).format(value)
}

export function dateText(date: string): string {
  const parsed = new Date(`${date.slice(0, 10)}T00:00:00.000Z`)
  if (Number.isNaN(parsed.getTime())) return date
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(parsed)
}

/** "Stock value on 28 Dec 2026: IMS £10.00, Xero £8.00. IMS is £2.00 higher." */
export function xeroComparisonSentence(comparison: XeroComparison, currency: string): string {
  const what = XERO_COMPARISON_TEXT[comparison.code] ?? UNKNOWN_PROBLEM_TEXT
  const when = comparison.date ? ` on ${dateText(comparison.date)}` : ''
  if (comparison.ims === null || comparison.xero === null) return `${what}${when}: IMS and Xero do not match.`
  const difference = Math.round((comparison.ims - comparison.xero) * 100) / 100
  const direction = difference >= 0 ? 'higher' : 'lower'
  return `${what}${when}: IMS ${moneyText(comparison.ims, currency)}, Xero ${moneyText(comparison.xero, currency)}. IMS is ${moneyText(Math.abs(difference), currency)} ${direction}.`
}

export const HELD_EXPLANATION = 'IMS is not yet sending entries to Xero, so the old system still posts there and these figures are expected to differ.'
