/**
 * WHERE THE XERO SWITCH (STEP X) STANDS, AND WHICH SYNC ROWS MUST NAME A XERO DOCUMENT: the two facts reconciliation-pack item R10
 * needs at P2 (ledger-items.ts). Environment only, through the same readings the producers obey: no database, no network. It is
 * imported by the pack command before the application's database client may load, so it imports nothing that opens one.
 */

import type { AccountingSyncType } from '@/app/generated/prisma/client'
import type { PackReasonCode } from '@/lib/reconciliation-pack/constants'
import { OUTBOUND_GRANT_ENV } from '@/lib/security/outbound-write-hold-constants'
import { parseProducerCutoff, producerGrantCutoffAgreement } from '@/lib/security/producer-disposition'
import { PRODUCER_CUTOFF_ENV, PRODUCER_HOLD_ENFORCED_ENV } from '@/lib/security/producer-disposition-constants'
import { readProducerEnforcement } from '@/lib/security/producer-seam'

/** The variables the reading uses. The pack command hands exactly these on as data; it never puts them into its own process environment. */
export const XERO_SWITCH_ENV: readonly string[] = [PRODUCER_HOLD_ENFORCED_ENV, OUTBOUND_GRANT_ENV.xero, PRODUCER_CUTOFF_ENV.xero]

export type XeroSwitchEnv = Readonly<Record<string, string | undefined>>

export function pickXeroSwitchEnv(source: XeroSwitchEnv): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of XERO_SWITCH_ENV) {
    const value = source[name]
    if (value !== undefined && value !== '') env[name] = value
  }
  return env
}

export type XeroSwitchState =
  | { state: 'held' }
  | { state: 'live'; liveFrom: string }
  | { state: 'unclear'; reason: PackReasonCode }

/**
 * HELD: enforcement names Xero and neither the grant nor the live-from instant is set (the reading of xeroHoldState). LIVE: enforcement
 * names Xero, the grant and the instant are both readable, and the instant has been reached. Everything else is UNCLEAR, never either:
 * no environment, enforcement not in force, one of the two set, a value that cannot be read, an instant still to come.
 */
export function readXeroSwitchState(env: XeroSwitchEnv | undefined, now: Date): XeroSwitchState {
  const unclear = (reason: PackReasonCode): XeroSwitchState => ({ state: 'unclear', reason })
  try {
    if (env === undefined) return unclear('SOURCE_UNREADABLE')
    const own = pickXeroSwitchEnv(env)
    const enforcement = readProducerEnforcement(own)
    if (enforcement.enforced && !enforcement.readable) return unclear('SOURCE_UNREADABLE')
    if (!enforcement.enforced || !enforcement.destinations.has('xero')) return unclear('NO_POPULATION_RECORD')
    const agreement = producerGrantCutoffAgreement('xero', own)
    if (agreement.state === 'agreed_held') return { state: 'held' }
    if (agreement.state === 'unreadable') return unclear('SOURCE_UNREADABLE')
    if (agreement.state !== 'agreed_live') return unclear('NO_POPULATION_RECORD')
    const cutoff = parseProducerCutoff(own[PRODUCER_CUTOFF_ENV.xero])
    if (!cutoff.ok) return unclear('SOURCE_UNREADABLE')
    if (!(cutoff.ms <= now.getTime())) return unclear('NO_POPULATION_RECORD')
    return { state: 'live', liveFrom: cutoff.at.toISOString() }
  } catch {
    return unclear('SOURCE_UNREADABLE')
  }
}

/**
 * Must a SYNCED row of this type name a Xero document? Read off the sync processor (lib/connectors/xero/sync-processor.ts):
 *   - `document`: every success carries an external id (the document created, or for an update, delete or void the document acted on).
 *   - `refund-payment`: CREDIT_NOTE_ALLOCATION. Paying a credit note out creates a payment with an id; allocating it to an invoice
 *     creates none. The row's payload says which (`operation`).
 *   - `none`: nothing with an id is made. Attachment, PDF download, e-mail, WooCommerce note, the retired tax-rate push, and the
 *     allocation of a supplier credit note to its bill.
 * Exhaustive over the enum, so a new type does not compile until it is placed.
 */
export const XERO_DOCUMENT_ID_RULE: Record<AccountingSyncType, 'document' | 'refund-payment' | 'none'> = {
  PURCHASE_INVOICE: 'document',
  PURCHASE_INVOICE_UPDATE: 'document',
  SALES_INVOICE_DELETE: 'document',
  PURCHASE_INVOICE_DELETE: 'document',
  COGS_JOURNAL: 'document',
  INVENTORY_ADJUSTMENT: 'document',
  SALES_INVOICE: 'document',
  SALES_INVOICE_UPDATE: 'document',
  INVOICE_PAYMENT: 'document',
  BILL_ATTACHMENT: 'none',
  INVOICE_PDF: 'none',
  INVOICE_EMAIL: 'none',
  WC_INVOICE_NOTE: 'none',
  CREDIT_NOTE: 'document',
  CREDIT_NOTE_VOID: 'document',
  CREDIT_NOTE_ALLOCATION: 'refund-payment',
  PURCHASE_CREDIT_NOTE: 'document',
  PURCHASE_CREDIT_NOTE_ALLOCATION: 'none',
  STOCK_IN_TRANSIT: 'document',
  STOCK_RECEIPT: 'document',
  COGS_REVERSAL: 'document',
  STOCK_ALLOCATION: 'document',
  DAILY_BATCH_REVENUE_DEFERRAL: 'document',
  DAILY_BATCH_INVENTORY_ALLOC: 'document',
  DAILY_BATCH_GROUP_B: 'document',
  DAILY_BATCH_INVENTORY_RECONCILIATION: 'document',
  DAILY_BATCH_COGS_RECONCILIATION: 'document',
  DAILY_BATCH_TRANSIT_RECONCILIATION: 'document',
  DAILY_BATCH_GRIR_RECLASS: 'document',
  UNEARNED_REV_REVERSAL: 'document',
  ALLOCATION_REVERSAL: 'document',
  BILL_PAYMENT: 'document',
  REALISED_FX_JOURNAL: 'document',
  UNREALISED_FX_JOURNAL: 'document',
  MANUFACTURING_JOURNAL: 'document',
  MANUFACTURING_RECLASS: 'document',
  TAX_RATE_SYNC: 'none',
  PURCHASE_FX_VARIANCE: 'document',
}

export function typesWithRule(rule: 'document' | 'refund-payment' | 'none'): string[] {
  return Object.entries(XERO_DOCUMENT_ID_RULE).filter(([, value]) => value === rule).map(([type]) => type)
}
