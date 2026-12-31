/**
 * A COMPARISON WITH THE LEDGER THAT COULD NOT RUN, IN PLAIN WORDS: which figure was not compared, why, and what to do.
 * No imports: the words are read by the notification, the Sync Exceptions page and the report alike.
 */

export type LedgerComparisonName = 'inventory' | 'cogs' | 'transit'

/** One code per comparison. The `_unavailable` ending is what lists it under "Could not be checked" (isNotCheckedCode). */
export const LEDGER_NOT_COMPARED_CODES: Readonly<Record<LedgerComparisonName, string>> = {
  inventory: 'inventory_gl_comparison_unavailable',
  cogs: 'cogs_gl_comparison_unavailable',
  transit: 'transit_gl_comparison_unavailable',
}

const FIGURES: Record<string, { figure: string; accounts: string }> = {
  inventory_gl_comparison_unavailable: { figure: 'Stock value', accounts: 'the Inventory and Allocated Inventory accounts' },
  cogs_gl_comparison_unavailable: { figure: 'Cost of goods sold', accounts: 'the Cost of Goods Sold account' },
  transit_gl_comparison_unavailable: { figure: 'Stock in transit', accounts: 'the Stock in Transit account' },
}

const WHY: Record<string, (accounts: string) => string> = {
  no_account_configured: (accounts) => `No Xero account is mapped for it. Map ${accounts} under Integrations → Xero, Account Mapping.`,
  no_gl_snapshot: (accounts) => `IMS has no usable Xero balance yet for ${accounts}. Wait for the next balance download; if it stays, check the Xero connection.`,
  no_opening_snapshot: () => 'IMS has only one day’s Xero balance so far and needs an earlier one to compare with. Wait for the next day’s balance.',
  account_identity_unproven: (accounts) => `The stored Xero balance cannot be shown to belong to ${accounts} now mapped. Check the account mapping, then wait for the next balance download.`,
  gl_balance_unproven: () => 'The stored balance is not one Xero is known to have reported. Wait for the next balance download; if it stays, ask an administrator to download the Xero balances again.',
  financial_year_boundary: () => 'The two Xero balances cannot be subtracted: a new financial year starts between them, or the account type or financial year end is not known. Wait for the next day’s balance; if it stays, check the mapped account.',
  ledger_not_covering_window: () => 'IMS’s own record of entries does not yet go back to the older Xero balance. Wait for later balances; if it stays for more than a few days, tell an administrator.',
  no_subledger_snapshot: () => 'IMS has no stock snapshot for the date of the Xero balance. Check that the nightly stock snapshot job runs.',
  unreliable_subledger_snapshot: () => 'IMS’s stock snapshot for the date of the Xero balance cannot be relied on. Wait for a later date; if it stays, tell an administrator.',
}

/** Xero is meant to be posting and IMS holds no connection to it. The `_unavailable` ending lists it under "Could not be checked". */
export const XERO_CONNECTION_MISSING_CODE = 'xero_connection_unavailable'
export const XERO_CONNECTION_MISSING_SENTENCE = 'Xero is not connected, although Xero sync is on: IMS holds no connection to it, so nothing is being sent to Xero or compared with it. Reconnect it under Integrations → Xero, Connection tab, Connect to Xero.'

export function isLedgerNotComparedCode(code: string): boolean {
  return Object.prototype.hasOwnProperty.call(FIGURES, code)
}

/** "Stock in transit was not compared with Xero. No Xero account is mapped for it. Map …" */
export function ledgerNotComparedSentence(code: string, reason: string): string {
  const { figure, accounts } = FIGURES[code] ?? { figure: 'A figure', accounts: 'the account' }
  const why = Object.prototype.hasOwnProperty.call(WHY, reason) ? WHY[reason](accounts) : 'Ask an administrator to look at the Xero balance download.'
  return `${figure} was not compared with Xero. ${why}`
}
