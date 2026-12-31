import type { XeroSettings } from '@/lib/connectors/xero/settings'

/**
 * Which Xero account mappings must be set before Xero sync may be switched on (`getXeroSyncReadiness`), and which are only reported.
 * Pure and import-light, so the split is pinned by a unit test (tests/connectors/xero-readiness-accounts.test.ts).
 */
export const REQUIRED_ACCOUNTS: Array<{ key: keyof XeroSettings; label: string }> = [
  { key: 'xero_sales_account', label: 'Sales Revenue' },
  { key: 'xero_shipping_account', label: 'Shipping Income' },
  { key: 'xero_discount_account', label: 'Discounts Given' },
  { key: 'xero_transit_account', label: 'Stock in Transit' },
  { key: 'xero_inventory_account', label: 'Inventory Asset' },
  { key: 'xero_allocated_inventory_account', label: 'Allocated Inventory' },
  { key: 'xero_cogs_account', label: 'Cost of Goods Sold' },
  { key: 'xero_unearned_revenue_account', label: 'Unearned Revenue' },
]

/**
 * o3d-n2ci4 (#1135 review MED-3): MAPPINGS THAT ARE REPORTED, NOT REQUIRED.
 *
 * IMS posts no FX journal to Xero any more (Xero books realised and unrealised currency gains itself), so the AR / AP control accounts
 * and the realised FX account are read only by the IMS FX gain/loss report. Requiring them before sync could be enabled made a fresh
 * install map accounts nothing posts to. They are still listed when unmapped, as information, and never block `ready`. The Unrealised
 * FX account is not listed at all: nothing reads it.
 *
 * NOT A WAY ROUND A POSTING THAT NEEDS ONE: nothing posts to these today (the realised FX journal is suppressed at the enqueue). A
 * future path that posts with one of them (for example a per-event purchase FX difference journal on the Realised FX account) must refuse
 * at its OWN switch while the account is unmapped; it cannot rely on this list.
 */
export const REPORT_ONLY_ACCOUNTS: Array<{ key: keyof XeroSettings; label: string }> = [
  { key: 'xero_accounts_receivable_account', label: 'Accounts Receivable' },
  { key: 'xero_accounts_payable_account', label: 'Accounts Payable' },
  { key: 'xero_realised_fx_gain_loss_account', label: 'Realised FX Gain/Loss' },
  // Needed only by a shop that sells gift cards: an invoice with a gift card line is refused while it is blank (lib/domain/accounting/gift-card-sold-account.ts).
  { key: 'xero_store_credit_sold_account', label: 'Gift Card Sales (needed to sell gift cards)' },
]

/**
 * #1140 LOW-1 / purchase FX step-2 LOW-14: WHILE `purchase_event_fx_rates_enabled` IS ON these two accounts are REQUIRED, not reported. The per-event
 * purchase FX journals post the FX difference to Realised FX Gain/Loss and the bill-vs-order price difference to Purchase Price Variance, so a sync
 * that is "ready" without them is ready to refuse (the receipt valuation refuses while either is blank). Realised FX moves from the report-only list
 * to the required one while the switch is on, so it is never listed twice.
 */
export const PURCHASE_FX_REQUIRED_ACCOUNTS: Array<{ key: keyof XeroSettings; label: string }> = [
  { key: 'xero_realised_fx_gain_loss_account', label: 'Realised FX Gain/Loss' },
  { key: 'xero_purchase_price_variance_account', label: 'Purchase Price Variance' },
]

/**
 * WHILE `xero_store_credit_settlement_enabled` IS ON these two liability accounts are REQUIRED: a store-credit invoice is refused (nothing sent) while the account its credit clears
 * is unmapped, so a sync that is "ready" without them is ready to refuse. The switch cannot be turned on while either is blank (lib/domain/settings/system-switches.ts).
 */
export const STORE_CREDIT_REQUIRED_ACCOUNTS: Array<{ key: keyof XeroSettings; label: string }> = [
  { key: 'xero_store_credit_issued_account', label: 'Customer Credits (store credit issued)' },
  { key: 'xero_store_credit_sold_account', label: 'Gift Card Sales (gift cards sold)' },
]

/** The pure split, exported so a test pins which mappings block `ready` and which are only reported. */
export function xeroMissingAccountMappings(settings: XeroSettings, options: { purchaseEventFxEnabled?: boolean; storeCreditSettlementEnabled?: boolean; /** Sales invoices are posted as DRAFT (xero_sync_sales_invoice): store-credit settlement cannot allocate a credit note to a draft. */ salesInvoiceDraft?: boolean; /** Set only while warranty coupon codes are configured: the warranty cost account IMS will debit and where it stands in the cached Xero chart ('unknown' = no chart cached, never blocks). */ warranty?: { account: string; chartState: 'active' | 'archived' | 'absent' | 'unknown' } } = {}): {
  missingAccounts: Array<{ key: string; label: string }>
  reportOnlyMissingAccounts: Array<{ key: string; label: string }>
} {
  const missing = (list: Array<{ key: keyof XeroSettings; label: string }>) => list
    .filter(a => !settings[a.key])
    .map(a => ({ key: a.key as string, label: a.label }))
  const purchaseFx = options.purchaseEventFxEnabled === true
  const storeCredit = options.storeCreditSettlementEnabled === true
  const required = [...REQUIRED_ACCOUNTS, ...(purchaseFx ? PURCHASE_FX_REQUIRED_ACCOUNTS : []), ...(storeCredit ? STORE_CREDIT_REQUIRED_ACCOUNTS : [])]
  const requiredKeys = new Set<string>(required.map((a) => a.key as string))
  const reportOnly = REPORT_ONLY_ACCOUNTS.filter((a) => !requiredKeys.has(a.key as string))
  const missingAccounts = missing(required)
  // Not an account, but a blocker of the same kind while settlement is on: listed with the others so the readiness check says what to change.
  if (storeCredit && options.salesInvoiceDraft === true) missingAccounts.push({ key: 'xero_sync_sales_invoice', label: 'Sales Invoices must not post as drafts while store-credit settlement is on (Xero does not apply a credit note to a draft)' })
  // Warranty replacement orders debit this account in the daily shipment journal; a missing or archived account would fail the WHOLE day's journal at Xero, so it is a blocker (named) while codes are configured.
  if (options.warranty && (options.warranty.chartState === 'archived' || options.warranty.chartState === 'absent')) {
    missingAccounts.push({ key: 'xero_warranty_cost_account', label: `Warranty cost account ${options.warranty.account} (${options.warranty.chartState === 'archived' ? 'archived' : 'not found'} in the Xero chart of accounts)` })
  }
  return { missingAccounts, reportOnlyMissingAccounts: missing(reportOnly) }
}
