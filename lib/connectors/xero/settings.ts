/**
 * Xero-specific settings helpers.
 * Moved from app/actions/xero-sync.ts — these are internal utilities, not server actions.
 */

import { getSettingValues } from '@/lib/settings-store'

export type XeroSettings = {
  xero_client_id: string
  xero_client_secret: string
  xero_sync_enabled: string
  xero_sync_sales_invoice: string
  xero_sync_credit_note: string
  xero_sync_purchase_credit_note: string
  xero_sync_purchase_invoice: string
  xero_sync_cogs_journal: string
  xero_sync_cogs_reversal: string
  xero_sync_stock_receipt: string
  xero_sync_inventory_adjustment: string
  xero_sync_stock_allocation: string
  xero_sync_realised_fx_journal: string
  xero_sync_unrealised_fx_journal: string
  xero_sync_manufacturing_journal: string
  xero_sync_tax_rate: string
  xero_sync_attach_pdf: string
  xero_sales_account: string
  xero_shipping_account: string
  xero_discount_account: string
  xero_cogs_account: string
  /** Comma-separated warranty coupon codes (case-insensitive); empty = warranty handling off. See lib/domain/accounting/warranty-coupons.ts. */
  xero_warranty_coupon_codes: string
  /** Account a warranty line's dispatch cost is debited to instead of COGS; blank reads as 360. */
  xero_warranty_cost_account: string
  xero_inventory_revaluation_account: string
  xero_inventory_account: string
  xero_allocated_inventory_account: string
  xero_unearned_revenue_account: string
  xero_transit_account: string
  /** The GR/IR (goods received, not invoiced) clearing account the daily-batch reclass journal posts to. Used only while `grir_xero_posting_enabled` is 'true'. */
  xero_grir_account: string
  xero_rounding_difference_account: string
  xero_eu_vat_ioss_account: string
  xero_eu_vat_ddp_account: string
  xero_eu_fee_account: string
  /** Store-credit settlement (switch `xero_store_credit_settlement_enabled`): the liability account credit IMS issued clears ("Customer Credits", 813 in the OneTwo3D chart). Blank = unmapped; the switch refuses to turn on while it is blank. */
  xero_store_credit_issued_account: string
  /** Store-credit settlement: the liability account a gift card someone paid for clears ("Gift Card Sales", 816). Blank = unmapped. */
  xero_store_credit_sold_account: string
  xero_accounts_receivable_account: string
  xero_accounts_payable_account: string
  xero_realised_fx_gain_loss_account: string
  /** Per-event FX (switch `purchase_event_fx_rates_enabled`): the P&L account a small bill-vs-order price difference posts to. Blank = unmapped; the switch refuses to turn on while Xero sync is on and this is blank. */
  xero_purchase_price_variance_account: string
  xero_unrealised_fx_gain_loss_account: string
  xero_manufacturing_overhead_account: string
  xero_daily_batch_enabled: string
  xero_payment_polling_enabled: string
  /** 'true' = the daily batch posts the GR/IR reclass journal (Stock in Transit <-> GR/IR). Default 'false': nothing is posted and the sub-ledger still accrues. */
  grir_xero_posting_enabled: string
  /**
   * Allow an operator to delete a synced invoice or bill in IMS and Xero together (renumber, then DELETE or VOID in Xero). 'true' or 'false'; off by default.
   * Every Xero write it makes goes through the ordinary outbox and the outbound-write hold.
   */
  xero_document_delete_enabled: string
  /** The Xero tax code a reverse-charge SALES line posts on instead of its rate's own code (typical `ECOUTPUTSERVICES`). Empty = no swap: a WooCommerce order with a reverse-charge line is then held, a native sales invoice refused. Unprefixed (shared with the other connectors' reader, `getAccountingSettingsFor`). */
  accounting_reverse_charge_sales_tax_type: string
  /** The Xero tax code a reverse-charge PURCHASE line posts on (typical `REVERSECHARGES`). Empty = the bill line keeps its rate's own code. */
  accounting_reverse_charge_purchase_tax_type: string
  /**
   * Last LOCKED day in Xero (`YYYY-MM-DD`), IMPORTED from the Organisation endpoint (books-lock-date.ts); empty = none
   * read or none set. Read-only: deliberately not in XERO_SETTING_KEYS, so the settings save cannot write it.
   */
  xero_books_lock_date: string
  /** ISO instant the lock date was last read from Xero; empty = never read. */
  xero_books_lock_date_read_at: string
}

export const XERO_SETTING_KEYS = [
  'xero_client_id', 'xero_client_secret', 'xero_sync_enabled',
  'xero_sync_sales_invoice', 'xero_sync_credit_note', 'xero_sync_purchase_credit_note', 'xero_sync_purchase_invoice',
  'xero_sync_cogs_journal', 'xero_sync_cogs_reversal',
  'xero_sync_stock_receipt', 'xero_sync_inventory_adjustment', 'xero_sync_stock_allocation',
  'xero_sync_realised_fx_journal', 'xero_sync_unrealised_fx_journal',
  'xero_sync_manufacturing_journal',
  'xero_sync_tax_rate',
  'xero_sync_attach_pdf',
  'xero_sales_account', 'xero_shipping_account', 'xero_discount_account',
  'xero_cogs_account', 'xero_inventory_revaluation_account',
  'xero_warranty_coupon_codes', 'xero_warranty_cost_account',
  'xero_inventory_account', 'xero_allocated_inventory_account',
  'xero_unearned_revenue_account',
  'xero_transit_account',
  'xero_grir_account',
  'xero_rounding_difference_account',
  'xero_eu_vat_ioss_account', 'xero_eu_vat_ddp_account', 'xero_eu_fee_account',
  'xero_store_credit_issued_account', 'xero_store_credit_sold_account',
  'xero_accounts_receivable_account', 'xero_accounts_payable_account',
  'xero_realised_fx_gain_loss_account', 'xero_unrealised_fx_gain_loss_account',
  'xero_purchase_price_variance_account',
  'xero_manufacturing_overhead_account',
  'xero_daily_batch_enabled', 'xero_payment_polling_enabled',
  'grir_xero_posting_enabled',
  'xero_document_delete_enabled',
  'accounting_reverse_charge_sales_tax_type', 'accounting_reverse_charge_purchase_tax_type',
]

/** Imported from Xero, never saved from the settings form: read by getXeroSettings, absent from the save allowlist above. */
export const XERO_IMPORTED_SETTING_KEYS = ['xero_books_lock_date', 'xero_books_lock_date_read_at'] as const

const XERO_DEFAULTS: XeroSettings = {
  xero_client_id: '',
  xero_client_secret: '',
  xero_sync_enabled: 'false',
  xero_sync_sales_invoice: 'submitted',
  xero_sync_credit_note: 'submitted',
  xero_sync_purchase_credit_note: 'submitted',
  xero_sync_purchase_invoice: 'submitted',
  xero_sync_cogs_journal: 'submitted',
  xero_sync_cogs_reversal: 'submitted',
  xero_sync_stock_receipt: 'submitted',
  xero_sync_inventory_adjustment: 'submitted',
  xero_sync_stock_allocation: 'submitted',
  xero_sync_realised_fx_journal: 'submitted',
  xero_sync_unrealised_fx_journal: 'submitted',
  xero_sync_manufacturing_journal: 'submitted',
  xero_sync_tax_rate: 'submitted',
  xero_sync_attach_pdf: 'true',
  xero_sales_account: '',
  xero_shipping_account: '',
  xero_discount_account: '',
  xero_cogs_account: '',
  xero_warranty_coupon_codes: '',
  xero_warranty_cost_account: '360',
  xero_inventory_revaluation_account: '',
  xero_inventory_account: '',
  xero_allocated_inventory_account: '',
  xero_unearned_revenue_account: '',
  xero_transit_account: '',
  xero_grir_account: '',
  xero_rounding_difference_account: '',
  xero_eu_vat_ioss_account: '',
  xero_eu_vat_ddp_account: '',
  xero_eu_fee_account: '',
  xero_store_credit_issued_account: '',
  xero_store_credit_sold_account: '',
  xero_accounts_receivable_account: '',
  xero_accounts_payable_account: '',
  xero_realised_fx_gain_loss_account: '',
  xero_purchase_price_variance_account: '',
  xero_unrealised_fx_gain_loss_account: '',
  xero_manufacturing_overhead_account: '',
  xero_daily_batch_enabled: 'false',
  xero_payment_polling_enabled: 'false',
  grir_xero_posting_enabled: 'false',
  xero_document_delete_enabled: 'false',
  accounting_reverse_charge_sales_tax_type: '',
  accounting_reverse_charge_purchase_tax_type: '',
  xero_books_lock_date: '',
  xero_books_lock_date_read_at: '',
}

export async function getXeroSettings(): Promise<XeroSettings> {
  const map = await getSettingValues([...XERO_SETTING_KEYS, ...XERO_IMPORTED_SETTING_KEYS])
  const result = { ...XERO_DEFAULTS }
  for (const k of Object.keys(result) as (keyof XeroSettings)[]) {
    const v = map.get(k)
    if (v) result[k] = v
  }
  return result
}
