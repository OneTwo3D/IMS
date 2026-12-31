import {
  ACCOUNTING_CONNECTORS,
  type AccountingConnectorId as RegistryAccountingConnectorId,
} from '@/lib/connectors/accounting-registry'

// iwrm: connector-agnostic definitions for the accounting account-mapping +
// sync settings form (shared by xero-client.tsx and its tests).
//
// Account/sync settings are keyed per connector (`<connector>_<suffix>`). The field definitions hold
// the connector-agnostic SUFFIX; the form resolves the full key via `${connectorId}_${suffix}`, so one
// form drives every accounting connector. `connectors` restricts a field to the connectors that
// actually define that setting key (omit = available on all of them). Keeping this pure (no React)
// makes the save-payload mapping unit-testable — this is a save-path bug that previously hardcoded
// xero_* keys, silently dropping the other connector's mappings.
//
// `ACCOUNTING_CONNECTOR_IDS` is derived from the registry, so a field
// restricted with `connectors: [...]` cannot name an id the app does not register, and registering one
// widens this list without an edit here.

export const ACCOUNTING_CONNECTOR_IDS: readonly RegistryAccountingConnectorId[] =
  ACCOUNTING_CONNECTORS.map((connector) => connector.id)
export type AccountingConnectorId = RegistryAccountingConnectorId

export type AccountFieldDef = {
  suffix: string
  label: string
  description: string
  connectors?: AccountingConnectorId[]
}

export const ACCOUNT_FIELDS: AccountFieldDef[] = [
  { suffix: 'sales_account', label: 'Sales Revenue', description: 'Revenue from sales invoices' },
  { suffix: 'shipping_account', label: 'Shipping Income', description: 'Shipping charges on sales' },
  { suffix: 'discount_account', label: 'Discounts Given', description: 'Order-level discounts' },
  { suffix: 'transit_account', label: 'Stock in Transit', description: 'Purchase bills and goods ordered but not yet received' },
  // Xero-only: the GR/IR reclass journal is the Xero daily batch's.
  { suffix: 'grir_account', label: 'GR/IR (goods received, not invoiced)', description: 'Clearing account the daily batch moves goods received but not yet billed into, out of Stock in Transit. Used only while GR/IR posting is switched on (Sub-Ledger section); leave blank otherwise. Must differ from Stock in Transit.', connectors: ['xero'] },
  { suffix: 'inventory_account', label: 'Inventory Asset', description: 'Stock on hand value' },
  { suffix: 'allocated_inventory_account', label: 'Allocated Inventory', description: 'Stock allocated to paid orders awaiting dispatch' },
  { suffix: 'cogs_account', label: 'Cost of Goods Sold', description: 'COGS booked on dispatch' },
  { suffix: 'manufacturing_overhead_account', label: 'Manufacturing Overhead', description: 'Overhead absorbed into manufactured stock cost on production completion. Leave blank to capitalise components at material cost only.' },
  // Xero-only: the retrospective COGS revaluation path is Xero-specific.
  { suffix: 'inventory_revaluation_account', label: 'Inventory Revaluation', description: 'P&L offset for retrospective COGS corrections on goods already sold (e.g. freight cancelled after dispatch). Leave blank to use Stock in Transit.', connectors: ['xero'] },
  { suffix: 'rounding_difference_account', label: 'Rounding Difference', description: 'Optional. Absorbs the sub-penny residue when 6dp inventory values post to the 2dp ledger, so the inventory subledger ties to the GL exactly. Leave blank to keep accepting residue within tolerance (no rounding line posted).' },
  // Xero-only: the EU IOSS / VOEC / DDP treatment is the Xero connector's. Configuration only until the invoice treatment reads these.
  { suffix: 'eu_vat_ioss_account', label: 'EU IOSS/VOEC VAT collected', description: 'Liability account for the VAT collected on IOSS and VOEC sales, which is remitted outside the UK VAT return (Xero "Non-UK VAT"). Leave blank until the EU VAT treatment is switched on.', connectors: ['xero'] },
  { suffix: 'eu_vat_ddp_account', label: 'EU DDP charges collected', description: 'Account for the VAT and duty collected on over-threshold (DDP) EU sales. Leave blank until the EU VAT treatment is switched on.', connectors: ['xero'] },
  { suffix: 'eu_fee_account', label: 'EU landed-cost fees', description: 'Account for marked landed-cost fee lines (customs, handling) on EU sales, posted without VAT. Leave blank until the EU VAT treatment is switched on.', connectors: ['xero'] },
  // Xero-only: store-credit settlement is the Xero connector's. Needed only while `xero_store_credit_settlement_enabled` is on.
  { suffix: 'store_credit_issued_account', label: 'Customer Credits (store credit issued)', description: 'Liability account (813 Customer Credits) that store credit IMS issued clears when the credit cannot be applied from its refund credit note, and that issued goodwill credit clears. Posted as a marked No-VAT line on the invoice. Leave blank until store-credit settlement is switched on; it cannot be switched on while this is blank.', connectors: ['xero'] },
  { suffix: 'store_credit_sold_account', label: 'Gift Card Sales (gift cards sold)', description: 'Liability account (816 Gift Card Sales) for gift cards. A gift card sold is money owed to its holder, so its invoice line posts here with No VAT, not to Sales, and its redemption clears the same account. Needed to sell gift cards (their invoices are refused while it is blank or is the Sales account) and before store-credit settlement can be switched on.', connectors: ['xero'] },
  { suffix: 'unearned_revenue_account', label: 'Unearned Revenue', description: 'Liability account for revenue deferred until shipment' },
  { suffix: 'accounts_receivable_account', label: 'Accounts Receivable', description: 'Your Accounts Receivable control account. Shown as the control side on the FX Gain/Loss report (information only); IMS posts no FX journal to it, because Xero books realised and unrealised currency gains itself' },
  { suffix: 'accounts_payable_account', label: 'Accounts Payable', description: 'Your Accounts Payable control account. Shown as the control side on the FX Gain/Loss report (information only); IMS posts no FX journal to it, because Xero books realised and unrealised currency gains itself' },
  { suffix: 'realised_fx_gain_loss_account', label: 'Realised FX Gain/Loss', description: 'Shown on the FX Gain/Loss report (information only). Xero books realised currency gains to its own system account, at the settlement rate IMS sends on each payment' },
  { suffix: 'unrealised_fx_gain_loss_account', label: 'Unrealised FX Gain/Loss', description: 'Not used: IMS no longer posts unrealised FX revaluation journals. Xero revalues open foreign-currency invoices, bills and bank balances itself' },
  // Xero-only: the per-event FX purchase journals are the Xero connector's.
  { suffix: 'purchase_price_variance_account', label: 'Purchase Price Variance', description: 'P&L (cost of sales) account for any difference between a supplier bill and the order price, posted as its own line on the bill. Used only while per-event FX rates for purchasing are switched on; leave blank otherwise. Must differ from Stock in Transit, GR/IR and Inventory Asset.', connectors: ['xero'] },
]

export const SYNC_TYPE_TOGGLES: AccountFieldDef[] = [
  { suffix: 'sync_sales_invoice', label: 'Sales Invoices', description: 'Push invoices when generated' },
  { suffix: 'sync_credit_note', label: 'Credit Notes', description: 'Push credit notes on refund' },
  { suffix: 'sync_purchase_invoice', label: 'Purchase Bills', description: 'Push supplier bills when PO is invoiced' },
  // Xero-only: supplier credit notes (ACCPAYCREDIT) are Xero-specific.
  { suffix: 'sync_purchase_credit_note', label: 'Supplier Credit Notes', description: 'Push supplier credit notes (e.g. a credited duplicate freight bill) as ACCPAYCREDIT', connectors: ['xero'] },
  { suffix: 'sync_stock_receipt', label: 'Stock Receipts', description: 'Journal: DR Inventory / CR Stock in Transit on goods received' },
  { suffix: 'sync_cogs_reversal', label: 'COGS Reversals', description: 'Reverse COGS on stock returns' },
  { suffix: 'sync_inventory_adjustment', label: 'Inventory Adjustments', description: 'Journal for manual stock adjustments' },
  // o3d-n2ci4 (#1135 review LOW-3): the realised and unrealised FX journal switches are NOT offered. Both journals are retired (nothing is
  // posted whichever way the switch is set), so a toggle would be a control that controls nothing. Their stored values are still saved back
  // unchanged (SAVED_SETTING_SUFFIXES), so hiding them rewrites nothing.
]

// Connector-prefixed setting suffixes persisted by the form alongside the
// ACCOUNT_FIELDS. Sending a suffix the active connector does not define is
// harmless — the connector's saveSettings allowlists by its own key set.
export const SAVED_SETTING_SUFFIXES = [
  'sync_enabled',
  'sync_sales_invoice', 'sync_credit_note', 'sync_purchase_invoice',
  'sync_cogs_journal', 'sync_cogs_reversal', 'sync_stock_receipt',
  'sync_inventory_adjustment', 'sync_stock_allocation',
  'sync_realised_fx_journal', 'sync_unrealised_fx_journal',
  'sync_attach_pdf',
  'daily_batch_enabled', 'payment_polling_enabled',
]

export function isFieldAvailableForConnector(def: AccountFieldDef, connectorId: AccountingConnectorId): boolean {
  return !def.connectors || def.connectors.includes(connectorId)
}

export function settingKeyFor(connectorId: AccountingConnectorId, suffix: string): string {
  return `${connectorId}_${suffix}`
}

/**
 * Account mappings that MUST NOT share a code, with the reason the reconciliation breaks
 * if they do. Pure data so the rule is reviewable next to the fields it governs.
 */
const MUST_BE_DISTINCT: Array<{ a: string; b: string; why: string }> = [
  {
    a: 'transit_account',
    b: 'purchase_price_variance_account',
    why:
      'the purchase price variance journal moves value from Stock in Transit to the variance account, so on one code it would post a journal that nets to ' +
      'nothing and the price difference would stay in Stock in Transit',
  },
  {
    a: 'grir_account',
    b: 'purchase_price_variance_account',
    why: 'GR/IR holds goods received and not billed; a price difference written to it would read as an open accrual that no bill ever clears',
  },
  {
    a: 'inventory_account',
    b: 'purchase_price_variance_account',
    why: 'a price difference at or below the capitalise threshold is an expense, never stock cost; on the inventory code it would revalue stock the layers do not hold',
  },
  {
    a: 'transit_account',
    b: 'grir_account',
    why:
      'the GR/IR reclass journal moves value between Stock in Transit and GR/IR, so on one code it would post a journal that nets to ' +
      'nothing and the accrual would stay hidden in Stock in Transit',
  },
  {
    a: 'transit_account',
    b: 'allocated_inventory_account',
    why:
      'the transit GL reconciliation compares the period movement of the transit account against the ' +
      'transit subledger, on the premise that ONLY the enumerated purchase streams move that account. ' +
      'The daily batch codes allocated inventory (DR on allocation, CR on COGS) and those movements are ' +
      'not in the transit subledger, so sharing a code makes the sweep flag every window with sales ' +
      'activity — permanently, and never swept. Allocated stock would also be reported inside Stock in ' +
      'Transit on the balance sheet',
  },
]

/** Every setting key the collision rules could involve, across all connectors. */
export function accountMappingRuleKeys(): string[] {
  return ACCOUNTING_CONNECTOR_IDS.flatMap((c) =>
    MUST_BE_DISTINCT.flatMap((r) => [settingKeyFor(c, r.a), settingKeyFor(c, r.b)]),
  )
}

export type AccountMappingError = {
  /** The setting keys involved, so a caller can tell whether THIS save touched them. */
  keys: string[]
  message: string
}

/**
 * Reject account mappings whose collision would silently corrupt a reconciliation.
 *
 * Pure, so it can be unit-tested and reused by both the save path and any readiness view.
 * Empty result means valid.
 *
 * This exists because stage ran with allocated_inventory_account == transit_account (both
 * 632) and NOTHING complained — not the save path, not a readiness check (o3d-f82). The
 * misconfiguration is invisible until a reconciliation sweep flags a gap that looks like a
 * data problem rather than a settings one.
 *
 * @param payload the settings about to be saved (connector-prefixed keys).
 * @param current the settings as currently stored, when known. Supplying it makes the
 *   check "you may not INTRODUCE a collision" rather than "you may not save anything while
 *   one exists" — see the lockout note below. Omit to validate the payload alone.
 */
export function validateAccountingAccountMapping(
  payload: Record<string, string>,
  current?: Record<string, string>,
): AccountMappingError[] {
  const labelFor = (suffix: string) => ACCOUNT_FIELDS.find((f) => f.suffix === suffix)?.label ?? suffix
  const errors: AccountMappingError[] = []
  // Validate whatever prefixes are actually PRESENT in the payload rather than trusting a
  // caller-supplied connector id.
  //
  // The first cut took the connector from saveAccountingSettings' getActiveAccountingConnector(),
  // which is xero-first and independent of the ?connector= URL param the client builds its
  // payload from (xero-client.tsx:157). So a save for another connector would be checked against
  // xero_* keys, find nothing, and the guard would silently never fire — a guard that
  // reports success is worse than no guard. Keys absent from the payload are skipped
  // anyway, so checking both prefixes costs nothing and cannot mis-fire.
  for (const connectorId of ACCOUNTING_CONNECTOR_IDS) {
    for (const rule of MUST_BE_DISTINCT) {
      const aKey = settingKeyFor(connectorId, rule.a)
      const bKey = settingKeyFor(connectorId, rule.b)
      const aVal = (payload[aKey] ?? '').trim()
      const bVal = (payload[bKey] ?? '').trim()
      // Blank is "not configured", not a collision — several of these are legitimately unset.
      if (!aVal || !bVal || aVal !== bVal) continue

      // Do not punish an admin for a collision that ALREADY exists and that this save does
      // not touch. Otherwise: settings already collide, the account cache is empty or the
      // connector is disconnected so the UI hides the account selectors entirely, the
      // admin tries to turn sync OFF — and the save is refused over two fields they
      // cannot even see. The guard would lock them out of repairing it. Rule is therefore
      // "you may not INTRODUCE the collision", not "nothing works while one exists".
      if (current) {
        const unchanged =
          (current[aKey] ?? '').trim() === aVal && (current[bKey] ?? '').trim() === bVal
        if (unchanged) continue
      }

      errors.push({
        keys: [aKey, bKey],
        message:
          `"${labelFor(rule.a)}" and "${labelFor(rule.b)}" are both set to account ${aVal}. ` +
          `They must be different accounts: ${rule.why}.`,
      })
    }
  }
  return errors
}

/**
 * Build the connector-prefixed settings payload from the in-form state. Uses the
 * active connector's prefix for every sync/flag suffix plus every account field
 * available on that connector, so account mappings persist under that connector's own keys.
 */
export function buildAccountingSettingsPayload(
  connectorId: AccountingConnectorId,
  state: Record<string, string>,
): Record<string, string> {
  const payload: Record<string, string> = {}
  for (const suffix of SAVED_SETTING_SUFFIXES) {
    const key = settingKeyFor(connectorId, suffix)
    payload[key] = state[key] ?? ''
  }
  for (const field of ACCOUNT_FIELDS) {
    if (!isFieldAvailableForConnector(field, connectorId)) continue
    const key = settingKeyFor(connectorId, field.suffix)
    payload[key] = state[key] ?? ''
  }
  // The GR/IR posting switch is a Xero daily-batch setting with no connector prefix (grir_xero_posting_enabled).
  if (connectorId === 'xero') payload[GRIR_POSTING_SETTING_KEY] = state[GRIR_POSTING_SETTING_KEY] ?? ''
  // The reverse-charge tax types are Xero tax codes with no connector prefix (accounting_reverse_charge_*), like the GR/IR switch.
  if (connectorId === 'xero') {
    for (const key of REVERSE_CHARGE_TAX_TYPE_SETTING_KEYS) payload[key] = state[key] ?? ''
  }
  return payload
}

/** The setting that switches the daily batch's GR/IR reclass journal on. Default off. */
export const GRIR_POSTING_SETTING_KEY = 'grir_xero_posting_enabled'

/**
 * The reverse-charge tax-type settings (accounting tax codes, org-keyed, shared row names). Edited on Sync > Xero > Accounts > "Reverse-charge tax types".
 * The sales one is what a reverse-charge SALES line posts on; empty holds a WooCommerce order / refuses a native sales invoice with a reverse-charge line.
 */
export const REVERSE_CHARGE_SALES_SETTING_KEY = 'accounting_reverse_charge_sales_tax_type'
export const REVERSE_CHARGE_PURCHASE_SETTING_KEY = 'accounting_reverse_charge_purchase_tax_type'
export const REVERSE_CHARGE_TAX_TYPE_SETTING_KEYS = [REVERSE_CHARGE_SALES_SETTING_KEY, REVERSE_CHARGE_PURCHASE_SETTING_KEY] as const
/** The screen and field label the hold message and docs name. */
export const REVERSE_CHARGE_SALES_FIELD_LABEL = 'Reverse-charge sales tax type'
