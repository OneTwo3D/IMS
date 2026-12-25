/**
 * Generic accounting facade — core code imports ONLY from here, never from connector modules.
 */

import { withScannerActivity } from '@/lib/mobile/principal'
import { handPostStepFor, MARK_REMEDY_TAIL, withHandPostSafety } from '@/lib/domain/accounting/hand-post-instruction'
import { createAccountingSyncLogRow, HeldShadowOccupiedError } from '@/lib/domain/accounting/sync-log-row'
import type { AccountingSyncType, Prisma } from '@/app/generated/prisma/client'
import {
  ACCOUNTING_CONNECTORS,
  getAccountingConnectorDefinition,
  type AccountingConnectorId,
} from '@/lib/connectors/accounting-registry'
import { isIntegrationPluginEnabled } from '@/lib/integration-plugins'
import { ACCOUNTING_MAPPING_SETTING_KEYS, pinnedLedgerIsServicedUnderLock } from '@/lib/integration-plugin-selection-lock'
import { getSettingValues, type SettingValueReadClient } from '@/lib/settings-store'
import { resolveAccountingEnqueueOrderScope } from '@/lib/domain/accounting/enqueue-order-guard'
import { hasLockedSalesOrder } from '@/lib/domain/sales/allocation-service'
import { journalSentPennyImbalance } from '@/lib/domain/accounting/journal-balance'
import { lockFollowUpScope } from '@/lib/domain/accounting/followup-scope-lock'
import { stampingCustodyOnCreate } from '@/lib/domain/accounting/money-attempt-provenance'
import { notConfiguredUnderPinnedLedgerFence } from '@/lib/domain/accounting/pinned-enqueue-fence'
import { withSavepoint } from '@/lib/db/savepoint'
import { readPostingSuppression, reportSuppressedPosting, type PostingSuppressionClient } from '@/lib/domain/accounting/posting-suppression'
import {
  classifyPriorAttempts,
  describeAssertedPriorAttempt,
  describeBlockedPriorAttempt,
  describeHeldShadowOccupied,
  heldShadowRemedy,
  describeUnresolvedPriorAttempt,
  isIdempotencyKeyIndexCollision,
  PRIOR_ATTEMPT_SELECT,
  priorAttemptsWhere,
} from '@/lib/domain/accounting/prior-posting-evidence'
import { connectorNativePayloadIdKeys, type StoredAccountingConnector } from '@/lib/accounting/connector-provenance'
import { isRegisteredAccountingConnector } from '@/lib/connectors/accounting-registry'
import { settleQueuedEnqueueAgainstHandPostClaim } from '@/lib/domain/accounting/enqueue-outcome'
import { clearAccountingPostingRefusal, recordAccountingPostingRefusal, type PostingRefusalClient } from '@/lib/domain/accounting/posting-refusal-inbox'
import { defaultPostingRefusalKind, heldShadowRefusalKind, type PostingRefusalKind } from '@/lib/domain/accounting/posting-refusal-kinds'

export type AccountingSettings = {
  syncEnabled: boolean
  salesAccount: string
  shippingAccount: string
  discountAccount: string
  cogsAccount: string
  /** Account a warranty replacement line's cost is booked to instead of COGS (blank = 360). Optional so settings built without it keep working. */
  warrantyCostAccount?: string
  /**
   * Inventory-revaluation P&L account (audit-o3yb). Offsets retrospective COGS
   * corrections on goods ALREADY SOLD (consumed qty) — e.g. a freight-PO
   * cancellation or freight-cost change after dispatch. On-hand stock revaluation
   * stays on inventory/transit; the consumed portion lands here so the clearing
   * (transit) account doesn't accumulate balances that never reconcile to stock.
   * Empty falls back to transitAccount (prior behaviour) until configured.
   */
  inventoryRevaluationAccount: string
  inventoryAccount: string
  allocatedInventoryAccount: string
  unearnedRevenueAccount: string
  transitAccount: string
  accountsReceivableAccount: string
  accountsPayableAccount: string
  realisedFxGainLossAccount: string
  unrealisedFxGainLossAccount: string
  manufacturingOverheadAccount: string
  /**
   * EU IOSS / VOEC / DDP treatment (read by the sales-invoice treatment, lib/domain/accounting/eu-vat-treatment.ts): the account the single recovered-VAT line of a
   * scheme sale posts to under IOSS or VOEC (Xero "Non-UK VAT", 821 in the OneTwo3D chart), the account it posts to under DDP, and the account a
   * marked landed-cost fee posts to. Empty = not configured; whoever needs one refuses rather than guessing.
   */
  euVatIossAccount: string
  euVatDdpAccount: string
  euFeeAccount: string
  /** Store-credit settlement (switch `xero_store_credit_settlement_enabled`): the liability accounts a marked store-credit line posts to. Empty = not configured; the switch refuses to turn on, and the poster refuses, while a needed one is empty. */
  storeCreditIssuedAccount?: string
  storeCreditSoldAccount?: string
  /** The account a rounding difference on an EU-treated sales invoice posts to ("Rounding", 860 in the OneTwo3D chart; the Xero setting `xero_rounding_difference_account`). Empty = not configured. */
  roundingDifferenceAccount: string
  paymentAccountMap: string
  invoiceUrlTemplate: string
  billUrlTemplate: string
  /**
   * Connector-specific accounting tax type code applied to invoice lines whose
   * resolved TaxRate has reverseCharge=true. Empty string disables the swap
   * (the original accountingTaxType is sent through). Typical Xero value:
   * ECOUTPUTSERVICES for B2B services to EU customers post-Brexit.
   */
  reverseChargeSalesTaxType: string
  /** Same as reverseChargeSalesTaxType but applied to bills (ACCPAY). Typical
   *  Xero value: REVERSECHARGES for EU services purchased into the UK. */
  reverseChargePurchaseTaxType: string
  /**
   * o3d-j625 — WHOSE CHART THIS IS. NOT A CONVENIENCE FIELD; IT IS WHAT MAKES THE ACCOUNT CODES
   * ABOVE ATTRIBUTABLE.
   *
   * Every account code on this object is ONE CONNECTOR'S account code — `salesAccount` belongs to one
   * connector (Xero's, say), never "the business's" (`getAccountingSettingsFor` says so already). A caller that
   * read these codes and then let an enqueue resolve "the active connector" for itself was building a
   * payload from one resolution and writing a row under a second, so a connector switch between the
   * two committed connector B's row carrying connector A's codes: the document posts to accounts that
   * do not exist in the books it lands in, or is rejected there, and the row is durable and claimable.
   *
   * Carrying the connector ON THE CHART is what closes that, because the chart is the thing that
   * crosses the gap — it is passed between functions (`queueRefundAccountingActions`,
   * `applyStockAdjustment`), persisted onto staged retry requests, and read minutes later. A caller
   * hands it back to {@link queueAccountingSync} as `chartConnector` and the row is written under the
   * SAME resolution the codes came from. There is no second resolution left to disagree with.
   *
   * REQUIRED, not optional: an optional field would let a caller silently omit it and get the old
   * unattributed behaviour back, which is the defect. `null` is the honest answer when no accounting
   * connector is switched on at all — the codes are then the empty-string defaults, and an enqueue
   * handed `null` writes nothing rather than posting empty accounts into whatever came on afterwards.
   */
  connector: AccountingConnectorInfo['id'] | null
}

// `id` and `name` come from the registry rather than hand-written unions — a copy of the accounting
// id union, and of a label the registry already carries, would drift. Registering a connector widens
// this by construction and its label has ONE source.
export type AccountingConnectorInfo = {
  id: AccountingConnectorId
  name: string
}

const XERO_SYNC_TYPE_SETTING: Partial<Record<AccountingSyncType, string>> = {
  SALES_INVOICE: 'xero_sync_sales_invoice',
  SALES_INVOICE_UPDATE: 'xero_sync_sales_invoice',
  CREDIT_NOTE: 'xero_sync_credit_note',
  CREDIT_NOTE_VOID: 'xero_sync_credit_note',
  PURCHASE_CREDIT_NOTE: 'xero_sync_purchase_credit_note',
  PURCHASE_INVOICE: 'xero_sync_purchase_invoice',
  PURCHASE_INVOICE_UPDATE: 'xero_sync_purchase_invoice',
  // Deleting a document is gated by the same per-document switch as posting it: a ledger that is not sent invoices has none to delete.
  SALES_INVOICE_DELETE: 'xero_sync_sales_invoice',
  PURCHASE_INVOICE_DELETE: 'xero_sync_purchase_invoice',
  COGS_JOURNAL: 'xero_sync_cogs_journal',
  COGS_REVERSAL: 'xero_sync_cogs_reversal',
  STOCK_RECEIPT: 'xero_sync_stock_receipt',
  INVENTORY_ADJUSTMENT: 'xero_sync_inventory_adjustment',
  STOCK_ALLOCATION: 'xero_sync_stock_allocation',
  REALISED_FX_JOURNAL: 'xero_sync_realised_fx_journal',
  UNREALISED_FX_JOURNAL: 'xero_sync_unrealised_fx_journal',
  MANUFACTURING_JOURNAL: 'xero_sync_manufacturing_journal',
  MANUFACTURING_RECLASS: 'xero_sync_manufacturing_journal',
  // Per-event FX for purchasing: rides the stock receipt switch, the journal it completes.
  PURCHASE_FX_VARIANCE: 'xero_sync_stock_receipt',
  TAX_RATE_SYNC: 'xero_sync_tax_rate',
}


const DEFAULT_ACCOUNTING_SETTINGS: AccountingSettings = {
  syncEnabled: false,
  salesAccount: '',
  shippingAccount: '',
  discountAccount: '',
  cogsAccount: '',
  inventoryRevaluationAccount: '',
  inventoryAccount: '',
  allocatedInventoryAccount: '',
  unearnedRevenueAccount: '',
  transitAccount: '',
  accountsReceivableAccount: '',
  accountsPayableAccount: '',
  realisedFxGainLossAccount: '',
  unrealisedFxGainLossAccount: '',
  manufacturingOverheadAccount: '',
  euVatIossAccount: '',
  euVatDdpAccount: '',
  euFeeAccount: '',
  roundingDifferenceAccount: '',
  paymentAccountMap: '{}',
  invoiceUrlTemplate: '',
  billUrlTemplate: '',
  reverseChargeSalesTaxType: '',
  reverseChargePurchaseTaxType: '',
  connector: null,
}

/**
 * The first registered accounting connector whose plugin is enabled, or null.
 *
 * Walks `ACCOUNTING_CONNECTORS` in its declared order (not a hand-written `if` chain), so the precedence
 * lives in the registry — the same shape `resolveActiveAccountingConnector` (the LOCKED form, in
 * lib/integration-plugin-selection-lock.ts) uses, which is what keeps the two one rule over two
 * sources rather than two rules. With one connector registered they are indistinguishable.
 */
export async function getActiveAccountingConnectorId(): Promise<AccountingConnectorInfo['id'] | null> {
  for (const connector of ACCOUNTING_CONNECTORS) {
    if (await isIntegrationPluginEnabled(connector.id)) return connector.id
  }
  return null
}

/**
 * o3d-i0o6 r7 (Codex round 6, HIGH 1) — A PIN NAMES THE LEDGER A CREDIT BELONGS TO. IT SAYS NOTHING
 * ABOUT WHETHER THAT LEDGER IS STILL BEING SERVICED, AND BOTH ENQUEUES ASKED NEITHER QUESTION.
 *
 * Rounds 2-6 built the pin to answer ONE question: which books does this credit belong in? The
 * enqueue then asked a THIRD question — is `<connector>_sync_enabled` on? — and treated a yes as
 * licence to write. Those are not the same fact. The active accounting connector is resolved from
 * the PLUGIN flags (`getActiveAccountingConnectorId`, Xero-first); the per-connector sync toggle is
 * a separate setting that a switch does not touch. So after a switch of the active connector, a reversal pinned to
 * the previous one — because that is where its debit was proved to stand — passed `xero_sync_enabled === 'true'`
 * and a PENDING Xero row was written, while `app/api/cron/accounting-sync` had already moved on to
 * the other connector's branch and returned. Nothing scheduled drains it.
 *
 * WHY THAT COSTS MONEY RATHER THAN JUST BEING UNTIDY. `assertAllocationReversalQueued` asks the
 * database for the row — the right question, because the enqueue's boolean lies — and the stranded
 * row answers yes. The orphan path then adds the amount to `SalesOrder.allocationReversalAmount`,
 * which is exactly what a later refund nets its open Allocated Inventory balance against. Unposted
 * pounds are read as relief, and every later refund under-credits Allocated Inventory by that much.
 *
 * DECIDED: REFUSE THE ENQUEUE, rather than queue it and stop counting it as relief.
 *
 *   Refusing is the only one of the two that is safe in BOTH directions. A queued row on a
 *   non-active connector is NOT undrainable — `triggerXeroSync` (and any future connector's own
 *   manual trigger), the
 *   manual Sync buttons, gate on `<connector>_sync_enabled` AND NOTHING ELSE and never resolve the
 *   active connector at all (this is established, and pinned by a test, in
 *   lib/domain/accounting/sync-row-claimability.ts). So "a row nobody will process" is a claim about
 *   the cron, not about the row: one press posts it. Declining to count such a row as relief would
 *   therefore create the SYMMETRIC error — the credit posts in Xero, IMS never records the relief,
 *   and the later refund credits the same pounds a second time.
 *
 *   Refusing has no such twin. Nothing is written, `assertAllocationReversalQueued` finds no row,
 *   `allocationReversalAmount` is not moved, and the ERROR-level activity record that already exists
 *   for the un-queued case names the amount and both account codes for a human. The debit stays
 *   open, which is true, and the refund's own residue still reverses it.
 *
 * `refused`, NEVER `not-configured`. `not-configured` means "no counterpart will ever exist, so
 * nothing is outstanding" and is the ONE no-op the refund obligation ledger allows to settle an
 * obligation. This posting is still owed — it just may not go here, now — so it must leave the
 * obligation standing and `accountingRetryRequired` set.
 *
 * A NO-OP FOR EVERY UNPINNED CALLER by construction: an unpinned enqueue takes its connector FROM
 * `getActiveAccountingConnectorId`, so the equality it would be asked to satisfy already holds.
 *
 * o3d-i0o6 r8 (Codex round 7, HIGH) — THIS FUNCTION IS AN UNLOCKED SNAPSHOT, AND IS NO LONGER WHAT
 * ENFORCES THE RULE ABOVE.
 *
 * Everything r7 wrote about WHICH outcome is correct stands. What it got wrong is that a pooled read
 * cannot make it hold: both enqueue paths await further work before their INSERT, so a switch
 * committing between this answer and that write put the row on the retired ledger anyway — and the
 * orphan path then read its amount as posted relief, which is the money consequence r7 set out to
 * make impossible.
 *
 * The enforcement is `pinnedLedgerIsServicedUnderLock`, which asks the same question through the
 * transaction that does the insert, holding the plugin-selection lock across both. This one survives
 * on the facade ONLY to fix the precedence of `refused` over `not-configured` (see the call site),
 * and it is the same predicate over the pooled source rather than a second rule: `resolveActive-
 * AccountingConnector` and `getActiveAccountingConnectorId` are one Xero-first rule with two sources,
 * which `tests/accounting/orphan-cancel-fence.test.ts` already pins.
 *
 * NOT used by the in-transaction enqueue at all any more: there is a transaction in hand there, so
 * there is no reason to ask unfenced.
 */
async function pinnedLedgerIsServiced(connector: AccountingConnectorInfo['id']): Promise<boolean> {
  return (await getActiveAccountingConnectorId()) === connector
}

export async function getActiveAccountingConnectorInfo(): Promise<AccountingConnectorInfo | null> {
  const connector = await getActiveAccountingConnectorId()
  if (!connector) return null
  return {
    id: connector,
    // From the registry (o3d-remove-parked-connectors); it was `connector === 'xero' ? 'Xero' : …`,
    // which made every unrecognised connector display as the other one.
    name: getAccountingConnectorDefinition(connector).label,
  }
}

/**
 * Generic selector for whether an accounting connector has stored OAuth
 * credentials (i.e. is connected). Wraps the AccountingToken store so
 * non-connector ingress code (e.g. the sync cron) does not read connector
 * persistence directly — if token storage changes, only this helper changes.
 */
export async function isAccountingConnectorConnected(
  connector: AccountingConnectorInfo['id'],
): Promise<boolean> {
  const { db } = await import('@/lib/db')
  const token = await db.accountingToken.findFirst({ where: { connector }, select: { id: true } })
  return token !== null
}

/**
 * Xero auto-posts realised currency gains/losses (and revalues unrealised FX)
 * itself when a foreign invoice/bill settles, against its own system currency
 * gain/loss accounts. An IMS-generated manual journal for the same movement
 * targets the AR/AP CONTROL account (accountsReceivable 610 / accountsPayable
 * 800), which Xero (a) REJECTS — manual-journal lines cannot post to system
 * accounts, so the sync log stalls FAILED — and (b) would double-count against
 * Xero's own posting. So FX gain/loss journals are suppressed for the Xero
 * connector at the single queue chokepoint every enqueue site routes through
 * (realised: sales.ts / purchase-orders.ts on payment; unrealised:
 * accounting-fx-revaluation.ts at period end, reversals included). Both are
 * RETIRED for Xero: the realised journal because every foreign payment carries
 * IMS's settlement rate and Xero books the gain/loss itself; the unrealised
 * revaluation (owner decision 2026-11-22) because Xero revalues open foreign
 * invoices, bills and bank balances in its own reports. Its cron no longer runs
 * the sweep, and the Xero processor retires any row of either type already
 * queued instead of sending it.
 */
const FX_GAIN_LOSS_JOURNAL_TYPES: ReadonlySet<AccountingSyncType> = new Set([
  'REALISED_FX_JOURNAL',
  'UNREALISED_FX_JOURNAL',
])

export function isFxGainLossJournalSuppressed(
  connector: AccountingConnectorInfo['id'],
  type: AccountingSyncType,
): boolean {
  return connector === 'xero' && FX_GAIN_LOSS_JOURNAL_TYPES.has(type)
}

/**
 * WHAT AN ENQUEUE ACTUALLY DID (o3d-2sm1 r7, Codex HIGH).
 *
 * `queueAccountingSync` returned `void`, and it returns early — writing nothing — on at least five
 * paths: no active connector, the connector's sync switched off, this type switched off, a type the
 * connector posts natively, an order deleted under the enqueue, a payload the enqueue guard found
 * stale. A caller could therefore await it, see it return cleanly, and conclude that a posting was
 * queued when nothing at all had been written. Any caller that DISCHARGES AN OBLIGATION on that
 * conclusion discharges it on a no-op.
 *
 * That is the same defect as a database NULL standing in for an empty list, one layer up: "nothing
 * was written" and "nothing needed writing" were byte-identical, so the absence had nowhere to live.
 * It is given somewhere to live here.
 *
 *   queued: true                    a sync row for this posting is durable — this call wrote it, or
 *                                   it found one already standing (the idempotency-key hit). Either
 *                                   way a GL counterpart exists.
 *   queued: false, not-configured   A DECISION, and the only no-op that may read as settled: there is
 *                                   no connector, or its sync (or this type) is switched off, or the
 *                                   connector posts this type itself. No counterpart will ever exist,
 *                                   so there is nothing outstanding either.
 *   queued: false, refused          NOT a decision. The enqueue declined for a reason about this
 *                                   particular call — the order was deleted under it, its payload was
 *                                   superseded — and the posting is still owed. A caller must not
 *                                   read this as success.
 *
 * `connector` names which connector the answer was given against, so a caller that pinned one for a
 * multi-enqueue hand-off can tell that the setting flipped underneath it.
 */
// o3d-j625 r5: the posting KEY is a pure function and lives in lib/accounting/posting-key.ts, so a test that
// mocks this facade whole does not take it away — and so the writer, the clear and the sites that never
// reach an enqueue all call the same one. Re-exported here for callers of the facade.
export { accountingPostingKey, type AccountingPostingKey } from '@/lib/accounting/posting-key'
import { accountingPostingKey, type AccountingPostingKey } from '@/lib/accounting/posting-key'


export type ConnectorEnqueueOutcome = {
  queued: boolean
  /**
   * `already-queued` (o3d-ekn8 r4, Codex MEDIUM) — `queued: true` WITHOUT A WRITE. The idempotency
   * short-circuit finds a live row carrying the same key and reports success, which is right for the
   * fourteen callers that only ask "is this work on the queue". It is NOT right for a caller that
   * then decides to ROLL THE WRITE BACK: there was no write, the pre-existing row is still live and
   * still going to post, and rolling back an empty transaction while telling the operator "nothing
   * was sent" is the one message that guarantees nobody goes looking for it.
   */
  reason?: 'not-configured' | 'refused' | 'already-queued' | 'handled-by-hand' | 'hand-post-deferred' | 'shadowed'
  /**
   * True when the refusal is because a SHADOW occupies the posting. The enqueue's inbox row (reason `held_shadow_prior_attempt`, its own remedy) is then the
   * authoritative entry: a site's later report must not replace it with the generic "not in the ledger, enter it by hand" text.
   */
  heldShadow?: boolean
  /*
   * `handled-by-hand` (o3d-j625 r7) — `queued: true` WITHOUT A WRITE, like `already-queued`: someone
   * marked this exact posting handled after posting it BY HAND, so IMS did not post it and never will
   * (posting-suppression.ts). A counterpart exists in the ledger; it is not owed; it was not IMS's.
   */
  /*
   * `shadowed` (producer-side hold) — `queued: FALSE`, and `postingIsOwed` is ALSO false. It is its own state, neither
   * queued nor owed: the producer-side hold said SHADOW for this posting (lib/security/producer-disposition.ts), so IMS
   * recorded a shadow and created no outbox job and no accounting event. Nothing is on the queue, so a caller must not
   * write anything that mirrors a queued posting (a transit or COGS subledger row), must not claim the document is posted,
   * and must not log "queued"; and nothing is owed, so it must not roll its own change back or record a refusal debt
   * either. Read it through `isShadowedOutcome`. It is NOT a statement that the document exists in the ledger; the ledger
   * standing of the shadow row is SHADOW_NOT_SENT_BY_IMS: IMS did not send it, and that is not proof of absence.
   * (An earlier shape answered `queued: true`, which every `if (queued)` site read as a posting that would be sent.)
   */
  /*
   * `hand-post-deferred` (o3d-j625 r18, Codex round 17 HIGH 1) — `queued: FALSE`, and the difference from
   * `handled-by-hand` is the whole of round 17's HIGH 1. An operator holds the hand-posting CLAIM on this
   * posting key (`claimPostingForHandPosting`): they are in the ledger making the posting now, so IMS must
   * not queue it — and nothing exists in the ledger yet, so it is STILL OWED. r16 answered
   * `{ queued: true, reason: 'handled-by-hand' }` for this state, and on a posting key successive postings
   * SHARE (SALES_INVOICE_UPDATE, PURCHASE_INVOICE_UPDATE, BILL_PAYMENT) that DISCARDED a later edit: no sync
   * row, and no refusal either, because every consumer reads `queued: true` as "a counterpart exists".
   *
   * `postingIsOwed` therefore answers TRUE for it, which is what makes each reporting site record the debt,
   * and the postponement is ALSO recorded on the refusal row itself (`handPostDeferredCount`) so that
   * releasing or resolving the claim discharges it instead of closing a debt the ledger never received.
   */
}

export type AccountingEnqueueOutcome = ConnectorEnqueueOutcome & {
  connector: AccountingConnectorInfo['id'] | null
  /**
   * o3d-j625 r5 — THE POSTING THIS ANSWER IS ABOUT, derived from the enqueue's own params.
   *
   * Carried so a caller reporting a refusal cannot key its inbox row on anything other than what the
   * clear will match. Optional only for the benefit of doubles that predate it; every real enqueue sets it.
   */
  posting?: AccountingPostingKey
  /** The active connector as the REFUSAL saw it (o3d-j625 r5, review L-7) — not as a later report re-reads it. */
  activeConnector?: AccountingConnectorInfo['id'] | null
  /** True when the enqueue has already written the outstanding row for this refusal (review M-5). */
  refusalRecorded?: boolean
}

// o3d-j625 r3: the PURE provenance helpers live in lib/accounting/connector-provenance.ts, which imports
// nothing, so a test that mocks this module does not have to re-implement them (and cannot drift from
// them by doing so). Re-exported here so callers of the accounting facade keep one import.
export {
  CONNECTOR_NATIVE_PAYLOAD_ID_KEYS,
  asRoutableAccountingConnector,
  connectorNativePayloadIdKeys,
} from '@/lib/accounting/connector-provenance'
/**
 * o3d-j625 r3/r5 — IS THIS PAYMENT-ACCOUNT VALUE ONE THAT THIS CONNECTOR CAN POST TO?
 *
 * The one connector-native identifier with nowhere to record provenance. It is resolved through
 * `lookupPaymentAccount(await getPaymentAccountMap(), method, currency)`, and
 * `accounting_payment_account_map` is a SINGLE settings row shared by both connectors — r2 read the word
 * "connector-agnostic" beside it and concluded it was therefore not a second resolution. Half true: the
 * LOOKUP is agnostic (keys are `method:currency`), the VALUES are not — they are one connector's own
 * account identifiers, and the setting was literally renamed out of `xero_payment_account_map`
 * (migration 20260410180000_generic_payment_account_map) without being re-scoped.
 *
 * r5 (review HIGH 5) — ACCEPTANCE HERE MUST EQUAL ACCEPTANCE AT POST TIME, OR THIS GUARD IS AN OUTAGE.
 *
 * r4 matched `externalAccountId` only, over accounts filtered `active: true, type: 'BANK'`. Both posters
 * are wider than that: the Xero poster accepts the stored account's id OR its CODE and filters on neither
 * flag. And the settings UI PRODUCES both forms — a free-text field
 * placeholdered "Account code" when nothing is synced, an `(unknown)` option that preserves an
 * unrecognised value, `storedKnown` accepting `a.code === row.accountCode`, and every account offered when
 * the chart holds no BANK-type at all. So a map holding a Xero account CODE, or a mapped non-BANK clearing
 * account, posts perfectly well today and would have been refused for ever as `payment_account_unmapped`:
 * a total stop of payment posting, reported as the operator's mistake.
 *
 * So the question asked here is the question the poster asks: does this connector's stored chart contain an
 * account whose external id OR code is this value? Nothing is filtered on `active` or `type`, because the
 * Xero poster does not — an archived account is rejected remotely, visibly, which is a different failure
 * from a payment IMS refuses to send (review L-8 keeps that residual where it is, visible and remote).
 *
 * What a hit proves is exactly the property the payload needs: the value names an account IN THE BOOKS THE
 * ROW IS BEING ROUTED TO. It does not prove the value is unique across connectors, and does not need to.
 */
export async function accountingBankAccountBelongsTo(
  connector: AccountingConnectorInfo['id'],
  mappedAccount: string,
): Promise<boolean> {
  if (!mappedAccount) return false
  const { db } = await import('@/lib/db')
  const hit = await db.accountingAccount.findFirst({
    where: {
      connector,
      OR: [{ externalAccountId: mappedAccount }, { code: mappedAccount }],
    },
    select: { id: true },
  })
  return hit !== null
}

/**
 * o3d-j625 — THE ACCOUNT CODES AND THE ROW MUST COME OUT OF ONE RESOLUTION OF "WHICH CONNECTOR".
 *
 * THE DEFECT, which the o3d-i0o6 r8 fence deliberately does NOT cover. That fence is for PINNED
 * enqueues — a caller that PROVED something about a ledger — and it is a transactional advisory lock
 * plus `FOR UPDATE` on the plugin rows, held to the inserting commit. Taking it for every enqueue
 * would serialise invoicing, shipment confirmation and every journal against each other and against
 * every settings save, so unpinned enqueues take no lock. What was left behind is not a locking gap at
 * all, and no lock is needed to close it:
 *
 *   `getAccountingSettings()` internally resolves the active connector and returns THAT connector's
 *   chart. The caller then builds a payload out of those account codes — through a numbering read, a
 *   tax-rate lookup, an FX computation, a whole line map — and calls `queueAccountingSync` with NO
 *   connector, which resolves the active connector AGAIN. A switch committing in that window writes
 *   connector B's row carrying connector A's `salesAccount`, `shippingAccount`, `discountAccount`.
 *   The document then posts to accounts that do not exist in the books it landed in, or is rejected
 *   there — and the row is durable and claimable either way.
 *
 * THE FIX IS TO DELETE THE SECOND RESOLUTION, NOT TO LOCK THE WINDOW. `chartConnector` is the
 * connector the CODES CAME FROM (`AccountingSettings.connector`, which the chart now carries). Given
 * it, this function does not resolve anything: it routes the row through that connector's own queue.
 * The row's connector and the payload's account codes then come from ONE read, and they cannot
 * disagree however long the window is or however many switches commit inside it. That property is
 * STRUCTURAL — it holds with no lock and no fence.
 *
 * AND IT IS REQUIRED, ON BOTH ENQUEUES (o3d-j625 r2, Codex HIGH 1). r1 made it optional and let a
 * source-text census carry the rule; an optional parameter is not a seam, it is the defect with a
 * default — a caller that omits it silently gets the second resolution back. There is now no caller
 * that can omit it, no resolution left for it to fall back to, and an `undefined` that reaches here by
 * cast is REFUSED rather than accommodated.
 *
 * AND THE CHART BEING RETIRED IS REPORTED, NOT WRITTEN. Having established which books the codes
 * belong to, there is a second question: are those still the books this system is running? Asked
 * here, pooled and unlocked — the same predicate `pinnedLedgerIsServiced` answers for a pin, written
 * out rather than called so the ACTIVE connector's identity survives into the record (r2, Codex
 * MEDIUM 2) — and a `no` REFUSES rather than writing. `refused`, never `not-configured`: the posting is still owed (see
 * ConnectorEnqueueOutcome). This is deliberately WEAKER than the r8 fence and says so: a switch
 * committing after this read and before the connector queue's insert still writes the row, because
 * closing THAT window is what costs the global lock. It is worth having anyway, because the window it
 * does close is the wide one — the whole payload build — and because the row it declines to write is
 * one no scheduled drain reads.
 *
 * `null` MEANS "NO CONNECTOR WAS SWITCHED ON WHEN THE CHART WAS READ", and it is answered
 * `not-configured` — the same answer an unpinned enqueue has always given when nothing is on, and the
 * honest one: the payload's account codes are the empty-string defaults. Resolving the connector here
 * instead would post a document with no account codes into whichever connector came on in between.
 *
 * ONE IMPLEMENTATION, BOTH ENQUEUE PATHS. `queueAccountingSync` and `queueAccountingSyncTx` are two
 * copies of this decision waiting to drift, which is what o3d-d0pd's three copies of the
 * already-present check turned into; the in-transaction path calls this too and maps the answer through
 * its own `answer()` out-channel. It takes no transaction and no lock on purpose: everything it decides
 * is decidable from the caller's own chart plus one pooled read, and a lock here is the cost o3d-i0o6 r8
 * deliberately confined to pinned enqueues.
 *
 * Returns the outcome to answer with, or `null` to carry on with the enqueue.
 */
async function refuseUnattributableChart(params: {
  type: AccountingSyncType
  referenceType: string
  referenceId: string
  connector?: AccountingConnectorInfo['id']
  /**
   * REQUIRED, AND THERE IS NO "ABSENT" ANY MORE (o3d-j625 r2, Codex HIGH 1).
   *
   * r1 accepted `undefined` here and returned `null` for it — "the caller named no chart, so nothing
   * about it can be checked". That is the defect with a default: an optional parameter means every
   * caller that forgets it silently gets the old second-resolution behaviour back, which is precisely
   * how eleven facade sites and fifteen transactional ones came to have it in the first place. Both
   * enqueues now declare it required, so the only way to say "there was no chart" is `null`, which is
   * a STATEMENT (nothing was switched on when the codes were read → write nothing) rather than an
   * omission.
   */
  chartConnector: AccountingConnectorInfo['id'] | null
  /**
   * WHAT THE PAYLOAD ACTUALLY CONTAINS — read, not described (o3d-j625 r3). See
   * {@link CONNECTOR_NATIVE_PAYLOAD_ID_KEYS} for why this is a runtime read of the object rather than
   * a promise the caller makes about it.
   */
  payload: Record<string, unknown>
  /**
   * o3d-j625 r3 (Codex HIGH 2/HIGH 3) — WHICH CONNECTOR'S DOCUMENT IDs THE PAYLOAD CARRIES.
   *
   * Only consulted when the payload actually carries one (the runtime read above), and then it must
   * EQUAL `chartConnector`. All three ways it can fail to are refusals, and they are different
   * problems with different fixes:
   *
   *   undefined   the caller put a connector-native id in the payload and declared nothing about it.
   *               A NEW enqueue site that has not thought about provenance lands here, and it is
   *               refused rather than routed — which is the only reason this can be optional at all:
   *               the default is the SAFE answer, not the old behaviour. (Contrast `chartConnector`,
   *               whose optional form defaulted to the defect.)
   *   null        the id's provenance was never recorded — a row linked before
   *               `accountingInvoiceConnector` existed. FAIL CLOSED: a retained id with no provenance
   *               must not be assumed to belong to the active connector, which is the inference this
   *               whole finding is about.
   *   other id    the payload carries the OTHER connector's document id. The mis-routing itself.
   */
  documentConnector?: StoredAccountingConnector | null
  /**
   * o3d-j625 r4 — WHETHER A REFUSAL HERE SHOULD BE RECORDED AS OUTSTANDING WORK IN THE EXCEPTION INBOX.
   *
   * True on the FACADE path only, and that is a decision rather than an omission. The facade is called
   * outside any caller transaction, so a refusal there means the caller's own work stands and the posting
   * really is owed. The in-transaction enqueue is called INSIDE a caller's transaction, and its refusal
   * is frequently the thing that ROLLS THAT WORK BACK — a bill that is therefore not marked paid, a
   * supplier credit note left DRAFT. Writing "outstanding" over a posting whose local half was undone
   * would put a debt in the inbox that nobody owes. Those sites record their own row where they keep the
   * local change instead — see reportPostingNotQueued.
   */
  recordRefusalAsOutstanding?: boolean
  /** Replaces the site-default remedy on the inbox row this refusal records (a site that must not advise a hand-post). */
  refusalRemedyOverride?: string
  /** Names the real kind of the refusing site where the posting's default kind is not it (see SITE_NAMED_ONLY_KINDS). */
  refusalKindOverride?: PostingRefusalKind
  /**
   * o3d-j625 r5 (review HIGH 1/2/3) — the key this refusal's row is written under, derived by
   * {@link accountingPostingKey} from these same params. Required whenever a row may be written.
   */
  posting?: AccountingPostingKey
  /**
   * o3d-j625 r5 (review HIGH 4) — WHERE TO WRITE IT WHEN THE REFUSAL IS INSIDE A CALLER'S TRANSACTION.
   *
   * r4 recorded facade refusals only, reasoning that an in-transaction refusal "frequently" rolls the
   * caller's work back. Frequently is not always and was never enough: the invoice-payment registration
   * commits the receipt first, so its refusal leaves money recorded in IMS and the invoice unpaid in the
   * ledger — recorded, before this, only on the Activity page. A site whose local state COMMITS passes its
   * transaction client here, and the row is written inside that transaction (under a savepoint, review
   * M-14) so it shares the commit that made the debt real.
   */
  refusalClient?: { client: PostingRefusalClient; withSavepoint: <T>(fn: () => Promise<T>) => Promise<T> }
  /** o3d-j625 r9 — the moment the enqueue that is refusing began; see RecordRefusalOptions.decidedAt. */
  decidedAt?: Date
}): Promise<AccountingEnqueueOutcome | null> {
  // AND IF SOMETHING GETS HERE NAMING NOTHING, IT IS REFUSED — NOT ACCOMMODATED.
  //
  // Unreachable from typed code: the parameter is required on both enqueues and neither accepts
  // `undefined`. It is asserted at RUNTIME anyway, because the one thing that must not happen is the
  // r1 behaviour — `return null`, carry on, and let the enqueue resolve the connector for itself — and
  // "no typed caller can do that" is a statement about today's callers, not about a cast, a JS import
  // or a `as never` in a test. Widened through a local because the declared type has no `undefined` in
  // it, which is the point.
  const chart: AccountingConnectorInfo['id'] | null | undefined = params.chartConnector
  if (chart === undefined) {
    return { queued: false, reason: 'refused', connector: null }
  }
  if (params.chartConnector === null) {
    return { queued: false, reason: 'not-configured', connector: null }
  }
  // A PIN AND A CHART THAT NAME DIFFERENT LEDGERS CANNOT BOTH BE HONOURED. The pin says which books
  // the posting belongs in; the chart says whose account codes the payload is written in. Writing the
  // pin's row with the chart's codes is the very thing this guard exists to prevent, so a disagreement
  // is refused rather than resolved in either direction. No caller passes both today.
  if (params.connector && params.connector !== params.chartConnector) {
    return { queued: false, reason: 'refused', connector: params.connector }
  }
  // o3d-j625 r3 (Codex HIGH 2, HIGH 3) — AND THE DOCUMENT IDs IN THE PAYLOAD MUST BE THAT
  // CONNECTOR'S TOO, ESTABLISHED RATHER THAN INFERRED FROM THE CHART.
  //
  // Checked BEFORE the retired-chart read below, and deliberately: this is decidable from the
  // caller's own two values with no database read at all, and a payload carrying the other ledger's
  // primary key must be refused whether or not the chart is still active.
  const nativeIdKeys = connectorNativePayloadIdKeys(params.payload)
  if (nativeIdKeys.length > 0 && params.documentConnector !== params.chartConnector) {
    const declared = params.documentConnector === undefined
      ? 'nothing at all'
      : params.documentConnector === null
        ? 'no connector (the link predates the column that records it)'
        : params.documentConnector
    const { logActivity } = await import('@/lib/activity-log')
    await logActivity({
      entityType: 'SYSTEM',
      action: 'accounting_enqueue_refused_unattributable_document_id',
      tag: 'accounting',
      level: 'WARNING',
      description:
        `NOTHING WAS QUEUED. The ${params.type} for ${params.referenceType} ${params.referenceId} carries `
        + `${params.chartConnector}'s account codes but its ${nativeIdKeys.join(', ')} `
        + `${nativeIdKeys.length === 1 ? 'is' : 'are'} attributed to ${declared}. A connector-native `
        + 'document or account id is a primary key in the accounting system\'s own database and it '
        + 'SURVIVES a connector switch, so it cannot be assumed to belong to whichever connector is '
        + 'active now: queueing this would send a payment or correction against a document '
        + `${params.chartConnector} does not hold. This posting is still OUTSTANDING. `
        + withHandPostSafety('Once the connector selection has settled, re-raise it from the source document, or record the posting by hand '
        + 'in the books that actually hold the document.'),
      metadata: {
        chartConnector: params.chartConnector,
        documentConnector: params.documentConnector ?? null,
        documentConnectorDeclared: params.documentConnector !== undefined,
        connectorNativePayloadKeys: nativeIdKeys,
        type: params.type,
        referenceType: params.referenceType,
        referenceId: params.referenceId,
      },
    }).catch(() => { /* logging must never turn a refusal into a throw */ })
    const activeNow = await getActiveAccountingConnectorId().catch(() => null)
    const recorded = await recordRefusalIfAsked(params, {
      chartConnector: params.chartConnector,
      activeConnector: activeNow,
      reason: 'unattributable_document_id',
      committed: 'the document it names stands in IMS',
      // review M-6: no hand-posting authorisation here. This refusal is reached by INVOICE_PAYMENT among
      // others, and a receipt entered by hand cannot be deduplicated against a queued row.
      // o3d-j625 r7 (review H-A/LOW 6): r5 said "re-post the source document … raise this posting again", an
      // action IMS does not offer for most documents. What is true: the document's connector is not recorded,
      // and a retry of this posting (where one exists) refuses for the same reason until it is.
      remedy:
        'IMS cannot show which accounting connector holds the document this posting names, so it did not post '
        + `it. In the ledger that holds that document: ${handPostStepFor(params.type)}. Then mark this row handled. `
        + MARK_REMEDY_TAIL,
      detail: {
        documentConnector: params.documentConnector ?? null,
        connectorNativePayloadKeys: nativeIdKeys,
      },
    })
    return { queued: false, reason: 'refused', connector: params.chartConnector, activeConnector: activeNow, refusalRecorded: recorded }
  }
  // o3d-j625 r2 (Codex MEDIUM 2) — THE ACTIVE CONNECTOR IS READ INTO A VARIABLE, BECAUSE THE WARNING
  // HAS TO NAME IT.
  //
  // r1 asked this question through `pinnedLedgerIsServiced`, which answers a BOOLEAN and throws the
  // identity away. The record it then wrote named only the chart — so the "connector-to-connector
  // diagnosis" the whole design leans on ("built from Xero's chart, and Xero is no longer active")
  // never said what IS active, which is the half an operator needs to know whether to switch the
  // selection back or re-raise the posting in the other books. Same single read, identity kept.
  const activeConnector = await getActiveAccountingConnectorId()
  if (activeConnector === params.chartConnector) return null
  const activeLabel = activeConnector ?? 'no accounting connector at all'
  const { logActivity } = await import('@/lib/activity-log')
  await logActivity({
    entityType: 'SYSTEM',
    action: 'accounting_enqueue_refused_retired_chart',
    tag: 'accounting',
    level: 'WARNING',
    description:
      `NOTHING WAS QUEUED. The ${params.type} for ${params.referenceType} ${params.referenceId} was `
      + `built from ${params.chartConnector}'s chart of accounts, and the active accounting connector `
      + `is now ${activeLabel}, so queueing it would write a row no scheduled sync `
      + 'reads. This posting is still OUTSTANDING. '
      + withHandPostSafety(`Switching back to ${params.chartConnector} lets IMS's own retry of it (where it has one) post it; otherwise ${handPostStepFor(params.type)} `
        + 'in the ledger it belongs to, then mark it handled in the exception inbox.'),
    metadata: {
      chartConnector: params.chartConnector,
      // The other end of the switch. Without it this record says a posting was refused and cannot say
      // what it was refused in FAVOUR of, which is the only actionable half.
      activeConnector,
      type: params.type,
      referenceType: params.referenceType,
      referenceId: params.referenceId,
    },
    // A refusal must not become a throw because the audit write failed — the caller's own reporting of
    // `refused` is what the obligation ledgers act on.
  }).catch(() => { /* logging must never turn a refusal into a throw */ })
  const recordedRetired = await recordRefusalIfAsked(params, {
    chartConnector: params.chartConnector,
    activeConnector,
    reason: 'retired_chart',
    committed: 'the document this posting is for stands in IMS',
    // o3d-j625 r7 (review LOW 6): r5 named "re-queue from its source document", which most documents
    // do not offer. What is true, for every posting: switching back lets a retry post it, and a hand
    // posting is closed by marking the row handled (which stops IMS posting it too).
    remedy:
      `Switch the accounting connector back to ${params.chartConnector} so IMS's own retry of this posting (where `
      + `it has one) can post it. Otherwise ${handPostStepFor(params.type)} in the ledger it belongs to, then mark this row handled. `
      + MARK_REMEDY_TAIL,
  })
  return {
    queued: false,
    reason: 'refused',
    connector: params.chartConnector,
    activeConnector,
    refusalRecorded: recordedRetired,
  }
}

/**
 * o3d-j625 r5 — ONE PLACE THAT DECIDES WHERE A REFUSAL'S ROW IS WRITTEN, AND UNDER WHICH KEY.
 *
 * The key is the caller's own `posting` (derived from the enqueue params); the client is the caller's
 * transaction when the local state commits, and the pooled client on the facade path. Returns whether a
 * row was written, which the outcome carries so a caller reporting the same refusal merges into it instead
 * of counting it twice (review M-5).
 */
async function recordRefusalIfAsked(
  params: { recordRefusalAsOutstanding?: boolean; refusalRemedyOverride?: string; refusalKindOverride?: PostingRefusalKind; onRecordOutcome?: (outcome: Awaited<ReturnType<typeof recordAccountingPostingRefusal>>) => void; posting?: AccountingPostingKey; refusalClient?: { client: PostingRefusalClient; withSavepoint: <T>(fn: () => Promise<T>) => Promise<T> }; decidedAt?: Date },
  given: Omit<Parameters<typeof recordAccountingPostingRefusal>[2], 'kind'>,
): Promise<boolean> {
  if (!params.recordRefusalAsOutstanding || !params.posting) return false
  // o3d-j625 r6 (review H4): the enqueue does not know which SITE called it, so it records the posting's
  // default kind; the site's own report (a merge) names the real one where a posting has several.
  const record = { ...given, ...(params.refusalRemedyOverride ? { remedy: params.refusalRemedyOverride } : {}), kind: params.refusalKindOverride ?? defaultPostingRefusalKind(params.posting.type, params.posting.referenceType) }
  if (params.refusalClient) {
    const written = await recordAccountingPostingRefusal(params.refusalClient.client, params.posting, record, {
      withSavepoint: params.refusalClient.withSavepoint,
      decidedAt: params.decidedAt,
    })
    params.onRecordOutcome?.(written)
    return true
  }
  const { db } = await import('@/lib/db')
  const written = await recordAccountingPostingRefusal(db as unknown as PostingRefusalClient, params.posting, record, { decidedAt: params.decidedAt })
  params.onRecordOutcome?.(written)
  return true
}

/**
 * o3d-q0x56.2 / .3 - THE FOREIGN-RATE VERDICT FOR THIS ENQUEUE, or null. Reads the base currency (pooled) only for a type that carries a
 * foreign rate and a payload that names a currency, so every other enqueue pays nothing. See foreign-currency-rate-guard.ts.
 */
async function foreignRateRefusalForEnqueue(params: {
  type: AccountingSyncType
  referenceType: string
  referenceId: string
  payload: Record<string, unknown>
}) {
  const { needsForeignRate, foreignCurrencyRateRefusal } = await import('@/lib/domain/accounting/foreign-currency-rate-guard')
  if (!needsForeignRate(params.type)) return null
  if (typeof params.payload.currency !== 'string' || params.payload.currency.trim() === '') return null
  const { getBaseCurrencyCode } = await import('@/lib/base-currency')
  return foreignCurrencyRateRefusal({
    type: params.type,
    referenceType: params.referenceType,
    referenceId: params.referenceId,
    payload: params.payload,
    baseCurrency: await getBaseCurrencyCode(),
  })
}

export async function queueAccountingSync(params: {
  type: AccountingSyncType
  referenceType: string
  referenceId: string
  payload: Record<string, unknown>
  idempotencyKey?: string
  /**
   * o3d-j625 — THE CONNECTOR WHOSE CHART OF ACCOUNTS THIS PAYLOAD'S ACCOUNT CODES CAME FROM.
   *
   * `AccountingSettings.connector`, handed straight back. Given it, this function resolves nothing:
   * the row is written through that connector's queue, so the codes and the row come from ONE
   * resolution and cannot disagree. Also refuses — pooled, unlocked, `refused` not `not-configured` —
   * when that connector is no longer the active one, and `not-configured` when it is `null`.
   *
   * NOT the pin. `connector` below is a proof about a LEDGER and buys the r8 lock-held fence; this is
   * a statement about a PAYLOAD and buys no lock at all. See {@link refuseUnattributableChart}.
   *
   * REQUIRED (o3d-j625 r2, Codex HIGH 1). r1 left it optional and let a source-text census carry the
   * rule; the reviewer's answer is that an optional parameter is not a seam, it is the defect with a
   * default — a caller that omits it silently gets the second resolution back. `null` is how a caller
   * says "nothing was switched on when I read the chart", and that writes nothing.
   */
  chartConnector: AccountingConnectorInfo['id'] | null
  /**
   * PIN THE LEDGER (o3d-i0o6 r3, Codex HIGH 1) — the same parameter, with the same meaning, as the
   * one {@link queueAccountingSyncTx} takes.
   *
   * r2 added the pin to the TRANSACTIONAL enqueue only and filed the facade as follow-up work. That
   * filing did not hold: the route that actually carries the proved allocation credit — refund
   * staging, whose `UNEARNED_REV_REVERSAL` goes through `queueRefundAccountingActions` — comes
   * through HERE, so the pin round 2 added was bypassed on the one path it was added for. A caller
   * that has established a fact about a connector (that a debit posted there; that these account
   * codes are that connector's) and then lets the enqueue resolve "the active connector" for itself
   * is a caller whose proof and whose write are about two independently-read things, and no
   * re-checking afterwards can pull back a credit already queued to the wrong books.
   *
   * Passed, this does not resolve the active connector at all: the row is queued through the NAMED
   * connector's own queue, which applies that connector's enabled/posting-mode verdict and returns
   * `not-configured` — writing nothing — when it does not post this type. The reported `connector`
   * is then the pinned one, so an obligation ledger that pinned a DIFFERENT connector for the
   * hand-off sees the disagreement and leaves the obligation unmet instead of settling it.
   *
   * Deliberately not defaulted. o3d-j625 r2 CORRECTS WHAT "NOT PASSING IT" NOW MEANS: it used to mean
   * "keep the active-connector resolution", and there is no longer an active-connector resolution on
   * this path to keep. An unpinned enqueue is routed by its `chartConnector`, which is required. Not
   * passing the pin now means only "no proof was established about a LEDGER" — it no longer changes
   * how the row is routed.
   *
   * o3d-i0o6 r7 — AND THE PIN IS HONOURED ONLY WHILE THE NAMED CONNECTOR IS THE ACTIVE ONE. See
   * `pinnedLedgerIsServiced`: naming the ledger a credit belongs to does not establish that the
   * ledger is still being serviced, and a row written into a queue no scheduled drain reads is one
   * `assertAllocationReversalQueued` finds and counts as relief. Otherwise: `refused`, which leaves
   * the posting owed.
   */
  /**
   * o3d-j625 r3 (Codex HIGH 2/HIGH 3) — WHICH CONNECTOR'S DOCUMENT IDs THIS PAYLOAD CARRIES.
   *
   * `chartConnector` proves the provenance of the ACCOUNT CODES. It proves nothing about a
   * connector-native DOCUMENT ID, because those deliberately survive a connector switch and carry no
   * provenance of their own — so after a switch the chart check passes while the payload still names
   * the retired connector's invoice or bank account.
   *
   * Required in effect, not in the type: the enqueue reads the payload at runtime and REFUSES when it
   * carries one of {@link CONNECTOR_NATIVE_PAYLOAD_ID_KEYS} and this does not equal `chartConnector`.
   * Omitting it therefore fails closed instead of falling back to an inference, which is what makes an
   * optional parameter legitimate here and was not true of `chartConnector`'s optional form.
   *
   * `null` is the recorded answer "nobody knows" — a row linked before the provenance column existed.
   * It is a refusal, not a pass: see the column's own contract in prisma/schema.prisma.
   */
  documentConnector?: StoredAccountingConnector | null
  connector?: AccountingConnectorInfo['id']
}): Promise<AccountingEnqueueOutcome> {
  // o3d-j625: FIRST, before any resolution — this is the guard that makes a second resolution
  // unnecessary, so it cannot run after one. See refuseUnattributableChart.
  // o3d-j625 r4: a refusal on THIS path is recorded as outstanding work — the caller is not inside a
  // transaction this refusal rolls back, so what it was for stands and the posting really is owed.
  // o3d-j625 r5: and the row is keyed on THIS enqueue's own params, which is also what the clear matches.
  // o3d-j625 r9 — WHEN THIS REFUSAL WAS DECIDED. Handed to every refusal record so that a posting
  // QUEUED by another transaction after this moment can be recognised as superseding the refusal,
  // rather than reopening a row nobody owes (posting-refusal-inbox.ts).
  const decidedAt = new Date()
  const posting = accountingPostingKey(params)
  // THE TAX-RATE WRITER IS RETIRED (lib/accounting/tax-rate-master.ts): the accounting system is the master of tax rates and no TAX_RATE_SYNC row is queued, whoever asks.
  // Nothing is written and no refusal is recorded: there is no posting owed, because there is no write that could ever be made.
  if (params.type === 'TAX_RATE_SYNC') return { queued: false, reason: 'refused', connector: params.connector ?? params.chartConnector ?? null, posting }
  // o3d-j625 r16 — AND THE SAME IS TRUE WHILE AN OPERATOR IS POSTING IT BY HAND. The claim they took
  // before going to the ledger (claimPostingForHandPosting) is read through this same channel, so this
  // enqueue declines for the duration rather than racing them; the refusal row stays OUTSTANDING and
  // listed, naming who holds it, which is what keeps the debt visible while nothing is queued.
  //
  // o3d-j625 r7 — A POSTING MARKED HANDLED IS NEVER POSTED OR RE-REFUSED. Asked FIRST, before any check
  // that could refuse it and record a refusal over a posting someone has already made by hand. The
  // row-creating primitive asks again under the per-key lock, which is the check that cannot be raced.
  //
  // o3d-j625 r8 (Codex HIGH): if it cannot be read, this THROWS — before any write, and before any
  // refusal is recorded — rather than proceeding as "not suppressed". `handled-by-hand` below is the
  // answer that tells every caller a counterpart exists in the ledger and nothing is owed
  // (`postingIsOwed`, the landed-cost outbox); an unreadable state must never be able to produce it.
  {
    const { db } = await import('@/lib/db')
    const suppression = await readPostingSuppression(db as unknown as PostingSuppressionClient, posting)
    if (suppression.suppressed) {
      /**
       * ── o3d-j625 r18 (Codex round 17, HIGH 1) — TWO STATES, TWO ANSWERS ──
       *
       * r16 returned ONE answer here for both, and `{ queued: true, reason: 'handled-by-hand' }` is the
       * answer that means "a counterpart exists in the ledger, nothing is owed". For a COMPLETED hand posting
       * that is exactly right. For an ACTIVE CLAIM it is the opposite of right: the operator is still in the
       * ledger, nothing exists, and on a posting key successive postings SHARE the thing IMS is declining may
       * be a LATER, DIFFERENT edit. Every consumer read `queued: true` and recorded nothing, so that edit was
       * discarded with no sync row, no refusal and no debt — the ledger quietly behind IMS.
       *
       * The postponement is RECORDED before this returns (`recordHandPostDeferral`), causally, under the
       * claim it matched — that is what lets `releasePostingHandPostClaim` and `markPostingHandled` discharge
       * it rather than close a debt the ledger never received.
       *
       * `'no-claim'` means the claim was given back between the read above and that write. This read is
       * UNLOCKED (see the r8 note: the enforcement is the primitive's, under the key's lock), so that is an
       * ordinary race and the honest response is to FALL THROUGH and enqueue: there is no claim, nothing to
       * postpone, and the primitive re-asks the whole question under the lock anyway.
       */
      if (suppression.basis === 'hand_post_claim') {
        const { recordHandPostDeferral, HandPostDeferralUnrecordableError } = await import('@/lib/domain/accounting/posting-suppression')
        const recorded = await recordHandPostDeferral(db as unknown as PostingSuppressionClient, posting, decidedAt)
        if (recorded === 'unrecordable') throw new HandPostDeferralUnrecordableError(posting)
        if (recorded === 'recorded') {
          await reportSuppressedPosting(posting, suppression)
          return { queued: false, reason: 'hand-post-deferred', connector: params.connector ?? params.chartConnector ?? null, posting }
        }
      } else {
        await reportSuppressedPosting(posting, suppression)
        return { queued: true, reason: 'handled-by-hand', connector: params.connector ?? params.chartConnector ?? null, posting }
      }
    }
  }
  const unattributable = await refuseUnattributableChart({ ...params, recordRefusalAsOutstanding: true, posting, decidedAt })
  if (unattributable) return { ...unattributable, posting }
  // o3d-j625 r2: AND THERE IS NO SECOND RESOLUTION LEFT HERE AT ALL.
  //
  // r1 wrote `params.connector ?? params.chartConnector ?? await getActiveAccountingConnectorId()` —
  // correct in its ordering, and still carrying the resolve as a tail. With the chart required that
  // tail is dead code, and dead code of exactly the kind that comes back to life the moment somebody
  // makes the parameter optional again: the `??` would simply start falling through. The design this
  // issue states is "DELETE the second resolution, do not lock the window", so it is deleted.
  //
  // `params.chartConnector` cannot be `null` here — `refuseUnattributableChart` answered that above —
  // but that is a fact about ITS contract, not one TypeScript can see through a call, so it is restated.
  // The restatement is the same `not-configured` answer, so a change to that contract degrades to
  // writing nothing rather than to resolving something.
  //
  // o3d-i0o6 r9 named this the one pre-fence `not-configured` on this path A PIN CANNOT REACH, and that
  // is still true and still the reason it is a literal rather than going through
  // `notConfiguredUnderPinnedLedgerFence`: a pinned enqueue has `params.connector`, so it never takes
  // this branch. What r1 guarded with `if (!connector)` after the resolve is now guarded here, before
  // it — the same answer for the same state, one statement earlier.
  if (params.chartConnector === null) return { queued: false, reason: 'not-configured', connector: null }
  const connector = params.connector ?? params.chartConnector
  // o3d-i0o6 r7 — AND THE PINNED LEDGER MUST STILL BE THE ONE THIS SYSTEM IS RUNNING. See
  // `pinnedLedgerIsServiced`: the pin establishes WHICH books the posting belongs in, the sync
  // toggle establishes whether that connector posts at all, and neither of them establishes that
  // the scheduled drain is this connector's. Refused, not `not-configured`: the posting is owed.
  //
  // o3d-i0o6 r8 (Codex round 7, HIGH) — THIS READ IS NOT THE ENFORCEMENT, AND IT NO LONGER CLAIMS TO
  // BE. It is unlocked, and the INSERT it guards happens several awaits later inside the connector
  // queue's own transaction, so a switch committing in between wrote the row to the retired ledger
  // regardless. The enforcement moved to where the write is: `pinnedLedger` below hands the pin to
  // the connector queue, which re-asks this question UNDER the plugin-selection lock, inside the
  // transaction that inserts, and refuses there.
  //
  // WHY THIS ONE IS KEPT rather than deleted, given it decides nothing the fenced check does not
  // re-decide: PRECEDENCE. It runs before the connector's own enabled/posting-mode verdict, so a pin
  // to a retired ledger whose sync toggle is ALSO off still answers `refused` — the posting is owed —
  // instead of `not-configured`, which is the one no-op the refund obligation ledger is allowed to
  // settle an obligation with. That ordering is r7's decision and it is preserved. It cannot drift
  // from the fenced check because it is the SAME PREDICATE over a different source: "is the pinned
  // connector the active one", Xero-first, pooled here and locked there. It can only refuse earlier,
  // never permit something the fence would refuse.
  //
  // o3d-j625 r13 — WHY THIS ONE IS STILL GATED ON THE PIN, when the FENCE two paths down no longer is.
  //
  // Codex's r13 HIGH is the general form "a check conditional on a parameter, so the caller who omits it
  // gets less checking", and this line has that shape — so it was re-examined rather than left alone.
  // It is sound, and the reason is that the unpinned case is ALREADY answered, earlier and identically:
  // `refuseUnattributableChart` runs above this and returns `reason: 'refused'` (never
  // `not-configured`) when the chart is not the active connector. So the precedence this line exists to
  // establish — `refused` ahead of the connector's own `not-configured` — is already established for an
  // unpinned call by the chart check, and adding the pin predicate's twin here would be a second copy of
  // that verdict rather than a check the unpinned path lacks. What the unpinned path DID lack was the
  // LOCKED one, because no earlier read can survive to the insert; that is what r13 fixed.
  if (params.connector && !await pinnedLedgerIsServiced(params.connector)) {
    return { queued: false, reason: 'refused', connector }
  }
  // o3d-i0o6 r9 (Codex round 8, HIGH) — AND THIS ONE IS FENCED TOO, for the same reason as the
  // connector queues' sync gate. Xero never posts an FX journal, but "never" is a statement about
  // XERO: if the pin has been retired, the ledger now being serviced is a different connector, which
  // may post them — so this suppression rule may not settle an obligation on the retired ledger's behalf.
  // Unreachable for today's pinned callers (the refund hand-off pins ALLOCATION_REVERSAL and
  // UNEARNED_REV_REVERSAL, neither of which is an FX type), and fenced anyway: "not currently
  // reachable" is what round 7's check was, and it was reached. Unpinned callers are unchanged and
  // pay nothing.
  if (isFxGainLossJournalSuppressed(connector, params.type)) {
    return { ...await notConfiguredUnderPinnedLedgerFence(params.connector), connector }
  }

  // o3d-q0x56.2 / .3 - A FOREIGN POSTING WITH NO USABLE IMS RATE IS NOT QUEUED. After every "is this the right ledger" answer above, and only
  // for a connector that WOULD post this type: a posting nobody will make is not owed, so it must not become a debt in the inbox.
  const rateRefusal = await foreignRateRefusalForEnqueue(params)
  if (rateRefusal && await isAccountingSyncTypeEnabledFor(connector, params.type)) {
    const { logActivity } = await import('@/lib/activity-log')
    await logActivity({
      entityType: 'SYSTEM',
      action: `accounting_enqueue_refused_${rateRefusal.reason}`,
      tag: 'accounting',
      level: 'ERROR',
      description: `NOTHING WAS QUEUED. ${rateRefusal.message} This posting is still OUTSTANDING. ${withHandPostSafety(rateRefusal.remedy)}`,
      metadata: { type: params.type, referenceType: params.referenceType, referenceId: params.referenceId, ...rateRefusal.detail },
    }).catch(() => { /* logging must never turn a refusal into a throw */ })
    const activeNowForRate = await getActiveAccountingConnectorId().catch(() => null)
    const recordedForRate = await recordRefusalIfAsked({ ...params, recordRefusalAsOutstanding: true, posting, decidedAt }, {
      chartConnector: params.chartConnector,
      activeConnector: activeNowForRate,
      reason: rateRefusal.reason,
      committed: 'the document or payment this posting is for stands in IMS',
      remedy: `${rateRefusal.remedy} ${MARK_REMEDY_TAIL}`,
      detail: rateRefusal.detail,
    })
    return { queued: false, reason: 'refused', connector, activeConnector: activeNowForRate, refusalRecorded: recordedForRate, posting }
  }

  // o3d-i0o6 r8: `pinnedLedger` is what makes the check above binding at the moment of the write. It
  // is `params.connector` verbatim — never `connector`, which is the resolved-or-pinned value and
  // would silently turn EVERY unpinned enqueue into a pinned one.
  // ONE CONNECTOR QUEUE TODAY. The switch is kept (rather than collapsed to a bare `queueXeroSync` call) because it is exhaustive
  // over `AccountingConnectorId`, so registering a connector makes this a `tsc` error until its own
  // queue is wired. That error is the point.
  //
  // o3d-j625 r12 (merge): the switch ASSIGNS rather than returns, because the clear below must happen
  // on every path out of here — see the next comment. The `never` default is what keeps the tsc error:
  // widen `AccountingConnectorId` and that assignment stops compiling.
  let routed: AccountingEnqueueOutcome
  switch (connector) {
    case 'xero': {
      const { queueXeroSync } = await import('@/lib/connectors/xero/queue')
      routed = { ...await queueXeroSync({ ...params, pinnedLedger: params.connector }), connector }
      break
    }
    default: {
      const unregisteredConnector: never = connector
      // Only reachable where a test has added a route: see ADDITIONAL_ACCOUNTING_ENQUEUE_ROUTES, which is empty.
      const additional = ADDITIONAL_ACCOUNTING_ENQUEUE_ROUTES[unregisteredConnector as string]
      if (!additional) return unregisteredConnector
      routed = { ...await additional.queue({ ...params, pinnedLedger: params.connector }), connector }
    }
  }
  // o3d-j625 r4 — AND A POSTING THAT IS NOW QUEUED IS NO LONGER OUTSTANDING.
  //
  // The inbox row a refusal left behind is cleared by the posting being MADE, never by a timer or by an
  // operator ticking it off: this is the only event that means the debt is gone. `already-queued` counts —
  // a row for this posting is durable either way, which is what the debt was about. It is AFTER the
  // switch, not inside a case, so a connector wired in later cannot forget it.
  if (routed.queued || routed.reason === 'shadowed') {
    const { db } = await import('@/lib/db')
    // o3d-j625 r28 (Codex round 27, HIGH 1) — A CLEAR THAT DECLINED MEANS THIS ENQUEUE DID NOT STICK.
    //
    // The queue above committed a PENDING sync row and answered `queued: true`. Between that commit and this
    // clear — two separate transactions, which is irreducible — an operator can take the refusal for hand
    // posting, and taking it CANCELS the provably-unsent row this enqueue wrote. r26 made the clear decline
    // in that case and stopped there, so this function went on answering `queued: true` for a posting with no
    // row anywhere: the sales-invoice-update caller logged `sales_invoice_update_queued`, the sales-invoice
    // caller skipped `reportPostingNotQueued`, and every consumer of `postingIsOwed` read the posting as
    // settled. The refusal row stayed visible throughout, which is why nothing looked wrong from the inbox.
    //
    // Both halves of that decision now live in ONE function, so a future author cannot do the clear without
    // the outcome; the exhaustive `never` switch that makes a third decline reason a compile error lives
    // there too. See settleQueuedEnqueueAgainstHandPostClaim.
    routed = await settleQueuedEnqueueAgainstHandPostClaim(
      routed,
      posting,
      db as unknown as PostingRefusalClient,
    )
  }
  return { ...routed, posting }
}

async function getAccountingPostingContext(type: AccountingSyncType): Promise<{
  connector: AccountingConnectorInfo['id']
  postingMode: string
} | null> {
  const connector = await getActiveAccountingConnectorId()
  if (!connector) return null
  return getAccountingPostingContextFor(connector, type)
}

/**
 * A TEST'S SECOND CONNECTOR, AND NOTHING ELSE. EMPTY in the application, which never writes to it (`Readonly`).
 *
 * Xero's queue and posting mode are wired in the two enqueues' own code above and below. This is the one place the test-only
 * connector (tests/helpers/fictitious-accounting-connector.ts) can supply its own, so that routing can be driven with two
 * ledgers. A real connector does NOT register here: it gets its own arm in the facade's queue switch, which stays exhaustive.
 */
export const ADDITIONAL_ACCOUNTING_ENQUEUE_ROUTES: Readonly<Partial<Record<string, {
  queue(params: Parameters<typeof queueAccountingSync>[0] & { pinnedLedger?: AccountingConnectorInfo['id'] }): Promise<ConnectorEnqueueOutcome>
  postingMode(type: AccountingSyncType): Promise<string | null>
}>>> = {}

/**
 * THE SAME VERDICT, FOR A CONNECTOR THE CALLER NAMES (o3d-2sm1 r9, Codex HIGH).
 *
 * Identical to {@link getAccountingPostingContext} except that it does not resolve the active
 * connector: it answers for the one it is given. A caller that has PINNED a connector for a
 * multi-step hand-off cannot use a helper that looks the connector up again — an ABA flip between the
 * pin and the verdict poisons the verdict, and a verdict is what decides whether a later no-op may
 * settle an obligation. This is the same move `queueAccountingSyncTx` made for the enqueue outcome:
 * the answer must name the connector it was given, not the one that happens to be active now.
 *
 * A connector this build does not know is not "enabled by default": it returns null.
 */
async function getAccountingPostingContextFor(connector: string, type: AccountingSyncType): Promise<{
  connector: AccountingConnectorInfo['id']
  postingMode: string
} | null> {
  if (connector === 'xero') {
    const { getXeroSettings } = await import('@/lib/connectors/xero/settings')
    const settings = await getXeroSettings()
    if (settings.xero_sync_enabled !== 'true') return null
    const settingKey = XERO_SYNC_TYPE_SETTING[type]
    const postingMode = settingKey ? String(settings[settingKey as keyof typeof settings] ?? '') : 'submitted'
    if (!postingMode || postingMode === 'off') return null
    return { connector, postingMode }
  }
  // `Object.hasOwn`, because `connector` is an arbitrary stored string and `constructor` is not a connector.
  if (Object.hasOwn(ADDITIONAL_ACCOUNTING_ENQUEUE_ROUTES, connector)) {
    const postingMode = await ADDITIONAL_ACCOUNTING_ENQUEUE_ROUTES[connector]!.postingMode(type)
    return postingMode === null ? null : { connector: connector as AccountingConnectorInfo['id'], postingMode }
  }

  // An id this build does not know is NOT "enabled by default" — it gets no posting context. This is
  // the branch the doc comment above promises, kept explicit rather than letting the Xero `if` fall
  // through to `null` by accident. `connector` is typed `string` on purpose: this is the pinned form, and a pin read back
  // from a stored row can name a connector this build no longer ships.
  //
  // o3d-j625 r5 (review L-12) — AND IT IS RECORDED RATHER THAN SILENT, which matters. `null` is read by every caller as "this type does not post", i.e. nothing
  // is owed: the safe direction for the QUEUE (nothing is written) and the wrong one for a caller
  // settling an obligation. A stored pin naming a connector this build does not register
  // reaches it, which is exactly the state an operator needs named.
  void logUnknownAccountingConnector(connector, type)
  return null
}

/**
 * Whether the daily batch will actually post shipment COGS for the active
 * connector — i.e. the connector is active, its sync is enabled, AND its daily
 * batch is enabled. Used to decide whether an un-journaled shipment's COGS
 * revaluation will reach the ledger via the batch, or whether the landed-cost
 * COGS journal must still carry it (audit-gbzh). Mirrors the gate in
 * app/api/cron/accounting-daily-batch/route.ts.
 */
// o3d-j625 r5 (review L-6): the no-argument form is GONE. r4 replaced its only caller with the
// chart-scoped `isDailyBatchPostingEnabledForChart` and left the old export standing with nothing calling
// it — a resolver that asks the active connector, kept alive as an invitation. `dailyBatchPostingEnabledFor`
// below is the shared body the chart-scoped form uses.

/**
 * o3d-j625 r4 (SWEEP 1) — THE SAME QUESTION, ASKED OF A CHART'S CONNECTOR.
 *
 * `refreshShipmentCogsForCostLayerChange` uses the answer to decide whether an un-journaled shipment's
 * revaluation delta belongs to the daily batch — and if it does, the delta is REMOVED from the caller's
 * COGS journal. Asked of "the active connector" after the chart had been read, a switch in between could
 * answer about a batch other than the one whose books the journal is built for: the delta leaves that
 * journal and the batch that would have carried it is no longer the one that runs.
 *
 * `true` only when the chart's connector is STILL the active one (the daily batch cron runs the active
 * connector's batch and no other) AND its batch posts. Every other answer is `false`, which is the safe
 * direction: the delta stays in the journal, and the journal refuses at its own enqueue if the chart has
 * been retired.
 */
export async function isDailyBatchPostingEnabledForChart(
  chartConnector: AccountingConnectorInfo['id'] | null,
): Promise<boolean> {
  if (chartConnector === null) return false
  if (await getActiveAccountingConnectorId() !== chartConnector) return false
  return dailyBatchPostingEnabledFor(chartConnector)
}

async function dailyBatchPostingEnabledFor(connector: AccountingConnectorInfo['id'] | null): Promise<boolean> {
  if (!connector) return false
  switch (connector) {
    case 'xero': {
      const { getXeroSettings } = await import('@/lib/connectors/xero/settings')
      const settings = await getXeroSettings()
      return settings.xero_sync_enabled === 'true' && settings.xero_daily_batch_enabled === 'true'
    }
  }
}

/** review L-12: reported once per call, never thrown — the caller's own answer is unchanged. */
async function logUnknownAccountingConnector(connector: string, type: AccountingSyncType): Promise<void> {
  try {
    const { logActivity } = await import('@/lib/activity-log')
    await logActivity({
      entityType: 'SYSTEM',
      action: 'accounting_posting_context_unknown_connector',
      tag: 'accounting',
      level: 'WARNING',
      description:
        `A posting verdict was asked for accounting connector '${connector}', which this build does not `
        + `know, for ${type}. It was answered as "this connector does not post this type" — nothing will be `
        + 'queued. If that connector holds documents, its postings are OUTSTANDING and must be raised there.',
      metadata: { connector, type },
    })
  } catch { /* a verdict must not fail because a warning could not be written */ }
}

export async function isAccountingSyncTypeEnabled(type: AccountingSyncType): Promise<boolean> {
  return (await getAccountingPostingContext(type)) !== null
}

/**
 * Whether this type would post FOR THE NAMED CONNECTOR — o3d-2sm1 r9, Codex HIGH.
 *
 * The explicit-connector variant of {@link isAccountingSyncTypeEnabled}, added rather than
 * substituted: every existing caller of the active-connector form is unaffected and keeps reading it.
 * The one caller that needs this is a hand-off that pinned a connector before asking, and for which a
 * verdict resolved against whatever is active NOW is not an answer about the pinned connector at all.
 */
export async function isAccountingSyncTypeEnabledFor(
  connector: string,
  type: AccountingSyncType,
): Promise<boolean> {
  return (await getAccountingPostingContextFor(connector, type)) !== null
}

/**
 * o3d-j625 r4 (Codex HIGH 2, HIGH 3) — "WILL THIS POST?" ASKED OF THE CHART'S CONNECTOR, WITH "THE CHART
 * HAS BEEN RETIRED" KEPT APART FROM "THIS TYPE IS SWITCHED OFF".
 *
 * THE DEFECT, the original o3d-j625 shape through a resolver the r2/r3 sweeps did not recognise. A site
 * read one connector's chart (`getAccountingSettings()`), built its decision from it, and then asked
 * {@link isAccountingSyncTypeEnabled} — which RESOLVES THE ACTIVE CONNECTOR AGAIN. A switch in between
 * made that answer `false`, and `false` was read as "posting is off": the supplier credit note was
 * committed POSTED with no ACCPAYCREDIT, the bill edit returned `skipped-disabled`, and in both cases the
 * enqueue's own chart guard was never reached because the enqueue was never called. A second resolution
 * does not have to ROUTE anything to be the defect; it only has to DECIDE something.
 *
 * WHY A VERDICT AND NOT A BOOLEAN. The two `false`s mean opposite things for what is owed:
 *
 *   post            the chart's connector is the active one and posts this type.
 *   not-configured  the chart's connector is still the active one and does not post this type (sync or
 *                   the type is switched off). INFORMATIONAL: nothing will ever post, nothing is owed.
 *   chart-retired   the chart's connector is no longer the active one. A REFUSAL: the posting is OWED to
 *                   books that are not being serviced, and a caller must surface it, never skip quietly.
 *   no-chart        the chart was read while no connector was on. Nothing to post to.
 *
 * The active connector IS read here — once, and only to COMPARE with the chart, never to route or to
 * choose settings — which is the same predicate `refuseUnattributableChart` answers. `isAccountingSync-
 * TypeEnabledFor` alone would not do: it answers about the named connector's own toggles and says
 * nothing about whether that connector is still the one this system is running.
 */
export type ChartPostingVerdict =
  | { verdict: 'post'; connector: AccountingConnectorInfo['id'] }
  | { verdict: 'not-configured'; connector: AccountingConnectorInfo['id'] }
  | { verdict: 'chart-retired'; chartConnector: StoredAccountingConnector; activeConnector: AccountingConnectorInfo['id'] | null }
  | { verdict: 'no-chart' }

export async function accountingPostingVerdictForChart(
  // STORED, not routable (o3d-j625 r12, merging o3d-remove-parked-connectors). This function's whole job
  // is to judge a chart, and the judgement that matters most is "this build cannot route it" — a chart
  // read back off a sales order or a bill can name an archived connector, and typing the parameter as a
  // registered id would make that state unrepresentable at the one place it has to be detected.
  chartConnector: StoredAccountingConnector | null,
  type: AccountingSyncType,
): Promise<ChartPostingVerdict> {
  if (chartConnector === null) return { verdict: 'no-chart' }
  const activeConnector = await getActiveAccountingConnectorId()
  // A chart this build does not register IS retired, literally: nothing can post it. Asked before the
  // equality below so the narrowing to a routable id is the registry's and not a comparison's.
  if (!isRegisteredAccountingConnector(chartConnector)) return { verdict: 'chart-retired', chartConnector, activeConnector }
  if (activeConnector !== chartConnector) return { verdict: 'chart-retired', chartConnector, activeConnector }
  return (await getAccountingPostingContextFor(chartConnector, type)) === null
    ? { verdict: 'not-configured', connector: chartConnector }
    : { verdict: 'post', connector: chartConnector }
}

export async function queueAccountingSyncTx(
  tx: Prisma.TransactionClient,
  params: {
    type: AccountingSyncType
    referenceType: string
    referenceId: string
    payload: Record<string, unknown>
    idempotencyKey?: string
    /**
     * PIN THE LEDGER (o3d-i0o6). The connector this row MUST be written under — not "which
     * connector is switched on when this line runs".
     *
     * Without it this function USED TO RESOLVE the active connector for itself (o3d-j625 r2 deleted
     * that: it now routes by the required `chartConnector` below). That resolution made every caller
     * that established a fact about a connector BEFORE calling — that a debit posted there, that an
     * obligation was reckoned against it, that an account code came from its settings — a caller
     * whose proof and whose write are about two independently-resolved things. Nothing serialises a
     * connector switch between the two reads, so the proof can pass for one ledger and the row be
     * written for another, and no amount of re-checking AFTERWARDS can undo a credit already
     * queued against the wrong books.
     *
     * Passed, the connector cannot move underneath the caller: the enabled/posting-mode verdict is
     * taken for the PINNED connector ({@link getAccountingPostingContextFor}), the row is written
     * under it, and if that connector is no longer the one posting this type the enqueue refuses
     * `not-configured` and writes NOTHING — which is the outcome a caller that cannot post where it
     * proved wants, and the one it can report.
     *
     * Deliberately not defaulted and deliberately generic: it is about ANY two connectors. o3d-j625 r2:
     * not passing it no longer means "resolve the active connector" — the row is routed by
     * `chartConnector` either way — it means only that no proof was established about a ledger, so the
     * lock-held r8 fence is not taken.
     */
    connector?: AccountingConnectorInfo['id']
    /**
     * o3d-j625 — THE CONNECTOR WHOSE CHART OF ACCOUNTS THIS PAYLOAD'S ACCOUNT CODES CAME FROM.
     *
     * The same parameter, with the same meaning, as the one {@link queueAccountingSync} takes, and for
     * the same reason: without it this function RESOLVED the active connector for itself
     * (`getAccountingPostingContext`) after the caller had already resolved it once to read the chart,
     * so a switch in between wrote one connector's row carrying another's account codes. That branch is
     * gone as of r2 — there is nothing left here that resolves a connector.
     *
     * NOT the pin above. The pin is a proof about a LEDGER and takes the plugin-selection lock through
     * `tx`; this is a statement about a PAYLOAD and takes no lock — it routes by the caller's own
     * resolution and refuses, pooled, when that connector is no longer the active one.
     *
     * REQUIRED, AND r1's DECISION TO LEAVE IT OPTIONAL HERE WAS OVERRULED (o3d-j625 r2, Codex HIGH 1).
     *
     * r1 threaded the eleven FACADE sites, made the parameter required there, and filed the fifteen
     * transactional ones as follow-up (o3d-jndi) on the argument that "each site has its own
     * obligation accounting and needs its own judgement". The reviewer's ruling: that is the SAME
     * DEFECT, not a separate seam — manufacturing, the cost layers, the purchase-order paths and
     * landed-cost processing all read ONE connector's settings and then called this function without
     * naming it, so a connector switch between those two operations still wrote connector B's row with
     * connector A's account codes. Per-site judgement is what decides WHICH chart object a site names;
     * it is not a reason to leave a site unnamed. So this is required, every production caller names
     * it, and the transactional family is swept by the same census as the facade.
     */
    chartConnector: AccountingConnectorInfo['id'] | null
    /**
     * Acknowledge that this call site CANNOT hoist the sales-order row lock, with the reason
     * (o3d-3zgy). Only for paths where hoisting is structurally impossible today — passing it keeps
     * the o3d-hrak delete race open for that path, so it must be justified and tracked.
     *
     * The default is enforcement: any NEW order-scoped caller that forgets to lock fails loudly
     * rather than silently reopening the race. Grep this name to find every acknowledged gap.
     */
    unlockedOrderScopeReason?: string
    /**
     * REPORT WHAT THIS ENQUEUE ACTUALLY DID, AND WHICH CONNECTOR DID IT (o3d-2sm1 r8, Codex HIGH).
     *
     * The return type stays `boolean` — fourteen call sites read it and none of them change. What a
     * caller that has PINNED a connector for a multi-enqueue hand-off cannot get from that boolean is
     * the one fact it needs: `true` says a row was written and says nothing about which connector it
     * was written for, while this function used to resolve the active connector for itself, AFTER the pin
     * was taken. So a flip part-way through a hand-off satisfied the caller with work queued against a
     * connector the obligations were never reckoned against. (o3d-j625 r2 removed that resolution; the
     * out-channel is still what names the connector, because `true` never could.)
     *
     * The answer therefore comes out through here rather than through the return value, and it names
     * `context.connector` — THE CONNECTOR THE ROW IS ACTUALLY WRITTEN UNDER, not a second independent
     * resolution — on every path that has resolved one. Optional, so no existing caller pays for it or
     * has to know about it; {@link queueAccountingSyncTxWithOutcome} is the adapter that uses it.
     */
    /**
     * o3d-j625 r3 (Codex HIGH 2/HIGH 3) — WHICH CONNECTOR'S DOCUMENT IDs THIS PAYLOAD CARRIES.
     *
     * `chartConnector` proves the provenance of the ACCOUNT CODES. It proves nothing about a
     * connector-native DOCUMENT ID, because those deliberately survive a connector switch and carry no
     * provenance of their own — so after a switch the chart check passes while the payload still names
     * the retired connector's invoice or bank account.
     *
     * Required in effect, not in the type: the enqueue reads the payload at runtime and REFUSES when it
     * carries one of {@link CONNECTOR_NATIVE_PAYLOAD_ID_KEYS} and this does not equal `chartConnector`.
     * Omitting it therefore fails closed instead of falling back to an inference, which is what makes an
     * optional parameter legitimate here and was not true of `chartConnector`'s optional form.
     *
     * `null` is the recorded answer "nobody knows" — a row linked before the provenance column existed.
     * It is a refusal, not a pass: see the column's own contract in prisma/schema.prisma.
     */
    documentConnector?: StoredAccountingConnector | null
    reportOutcome?: (outcome: AccountingEnqueueOutcome) => void
    /**
     * o3d-j625 r5 (review HIGH 4) — RECORD A REFUSAL HERE AS OUTSTANDING WORK.
     *
     * Passed by the in-transaction sites whose LOCAL STATE COMMITS whatever this enqueue answers — the
     * invoice-payment registration (the receipt is already committed), the allocation-reversal trim. r4
     * recorded facade refusals only, on the reasoning that an in-transaction refusal "frequently" rolls the
     * caller's work back; at these two sites it does not, and the debt was recorded only on the Activity
     * page. The row is written inside the CALLER's transaction — under a savepoint, so a failure cannot
     * abort it (review M-14) — so it shares the commit that made the debt real.
     */
    recordRefusalAsOutstanding?: boolean
    refusalRemedyOverride?: string
    refusalKindOverride?: PostingRefusalKind
  },
): Promise<boolean> {
  // o3d-j625 r5 (review HIGH 1/2/3): one key, derived from these params, used by the refusal record and by
  // the clear below — they cannot disagree.
  // o3d-j625 r9 — WHEN THIS REFUSAL WAS DECIDED. Handed to every refusal record so that a posting
  // QUEUED by another transaction after this moment can be recognised as superseding the refusal,
  // rather than reopening a row nobody owes (posting-refusal-inbox.ts).
  const decidedAt = new Date()
  const posting = accountingPostingKey(params)
  const refusalClient = params.recordRefusalAsOutstanding
    ? {
        client: tx as unknown as PostingRefusalClient,
        withSavepoint: <T,>(fn: () => Promise<T>) => withSavepoint(tx, fn),
      }
    : undefined
  /**
   * Answer through the out-channel and return the SAME boolean this function has always returned.
   *
   * `connector` is passed explicitly wherever the enqueue has resolved one, so the reported connector
   * is the one the write used. It is resolved here only on the two paths that refuse BEFORE resolving
   * one at all, where nothing was written and so nothing can be misattributed — and only when a
   * reporter is listening, so the unchanged call sites do no extra work.
   */
  const answer = async (
    given: ConnectorEnqueueOutcome & { activeConnector?: AccountingConnectorInfo['id'] | null; refusalRecorded?: boolean; heldShadow?: boolean },
    connector?: AccountingConnectorInfo['id'] | null,
    /**
     * o3d-j625 r6 (review M4) — WHY THIS PATH REFUSED, for the outstanding row. r5 honoured
     * `recordRefusalAsOutstanding` on the unattributable-chart refusal only; the deleted-order, unserviced-pin
     * and unresolved-prior-attempt refusals below leave the same committed local state and recorded nothing.
     * Every refusal through here now writes the row when the caller asked, in the caller's transaction.
     */
    refusal?: { reason: string; remedy: string; detail?: Record<string, unknown> },
  ): Promise<boolean> => {
    let outcome = given
    if (!outcome.queued && outcome.reason === 'refused' && refusal && refusalClient && !outcome.refusalRecorded) {
      const activeNow = await getActiveAccountingConnectorId().catch(() => null)
      const recorded = await recordRefusalIfAsked({ ...params, posting, refusalClient, decidedAt }, {
        chartConnector: params.chartConnector,
        activeConnector: activeNow,
        reason: refusal.reason,
        committed: 'the change that raised this posting is committed in IMS',
        remedy: refusal.remedy,
        detail: refusal.detail,
      })
      outcome = { ...outcome, activeConnector: activeNow, refusalRecorded: recorded }
    }
    if (params.reportOutcome) {
      params.reportOutcome({
        ...outcome,
        // o3d-i0o6: a PINNED caller is answered about its own connector even on the two paths that
        // refuse before resolving one. Falling back to the active connector there would report a
        // ledger this call was never about.
        connector: connector === undefined
          ? (params.connector ?? await getActiveAccountingConnectorId())
          : connector,
        // o3d-j625 r5: the posting key this answer is about, so a caller reporting a refusal keys its row
        // on what the clear matches rather than on anything re-typed at the site.
        posting,
      })
    }
    // o3d-j625 r4 — A POSTING THAT IS NOW QUEUED IS NO LONGER OUTSTANDING, cleared inside the CALLER'S
    // transaction so the clear and the sync row share one fate. A clear that survived a rolled-back
    // enqueue would mark a debt paid over a posting that was never written.
    if (outcome.queued || outcome.reason === 'shadowed') {
      // A SHADOW clears the debt as it always did: IMS owes the ledger nothing for it in this phase.
      // review M-14: under a savepoint. A failed statement aborts a Postgres transaction whatever the
      // client does with the error, so without this an inbox tidy-up could roll back a goods receipt.
      await clearAccountingPostingRefusal(
        tx as unknown as PostingRefusalClient,
        posting,
        { withSavepoint: <T,>(fn: () => Promise<T>) => withSavepoint(tx, fn) },
      )
    }
    return outcome.queued
  }
  // THE TAX-RATE WRITER IS RETIRED (lib/accounting/tax-rate-master.ts): refused here too, before any write; nothing is recorded as owed because no write can ever be made.
  if (params.type === 'TAX_RATE_SYNC') return answer({ queued: false, reason: 'refused' }, params.connector ?? params.chartConnector ?? null)
  // o3d-j625 r7: NO early suppression read here, unlike the facade. Nothing may touch `tx` before the pinned-
  // ledger fence (o3d-i0o6 r8), and a second, pooled connection inside the caller's transaction is not a
  // price worth paying for an answer the row-creating primitive gives anyway, under the lock: a posting
  // marked handled is refused there, and a refusal of it is not recorded (recordAccountingPostingRefusal).
  // o3d-3zgy: this is the enqueue path that writes inside a CALLER's transaction, so — unlike
  // queueXeroSync, which opens its own — it cannot take the sales-order row
  // lock itself. Taking it here would take it LATE, inside a transaction that may already hold
  // stock-level locks (cost-layers runs during shipment confirmation), inverting the
  // lockSalesOrder-then-lockStockLevels ordering allocation-service establishes and risking a
  // deadlock against the allocation path. Trading a rare race for a routine hang is not a fix.
  //
  // So the CALLER must hoist the lock, and this asserts they did. See the ordersLockedByTx caveats:
  // it is an in-process check, not a distributed guarantee, and its purpose is to turn a forgotten
  // hoist into a loud failure instead of a silently reopened delete race.
  const orderScope = await resolveAccountingEnqueueOrderScope(tx, params)
  if (orderScope.scope === 'order') {
    if (!hasLockedSalesOrder(tx, orderScope.orderId) && !params.unlockedOrderScopeReason) {
      throw new Error(
        `queueAccountingSyncTx was called for ${params.referenceType} ${params.referenceId} ` +
        `(sales order ${orderScope.orderId}) without that order's row lock. Call ` +
        `lockSalesOrder(tx, orderId) at the START of the enclosing transaction — before any ` +
        `stock-level lock — so the enqueue serialises against a hard delete (o3d-3zgy). If hoisting ` +
        `is structurally impossible here, pass unlockedOrderScopeReason to acknowledge the gap.`,
      )
    }
  } else if (orderScope.scope === 'deleted') {
    // The order went away before this enqueue: writing the sync row would orphan it against a
    // reference nothing can resolve, which is the o3d-hrak race the lock exists to close.
    // REFUSED, not decided: this posting is still owed, and a caller holding an obligation for it
    // must not read this as settled.
    return answer({ queued: false, reason: 'refused' }, undefined, {
      reason: 'order_deleted',
      remedy:
        'The sales order this posting belongs to was deleted before the posting could be queued, so nothing '
        + 'in IMS will raise it again. Check whether the ledger still needs it.',
    })
  }

  // Returns whether a GL counterpart for this posting exists or will post: false when
  // the type won't post (no active/enabled connector), true when it was queued or is
  // already queued. Callers that must stay consistent with the queue decision (e.g. the
  // COGS subledger ledger writes, bcz9.2/bcz9.4) should record based on THIS result, not
  // a separate settings recheck — avoiding a TOCTOU if the connector/setting flips.
  // o3d-i0o6 r7 (Codex round 6, HIGH 1) — THE PINNED LEDGER MUST STILL BE THE ACTIVE ONE. Checked
  // BEFORE the posting context, because `getAccountingPostingContextFor` answers from the named
  // connector's own sync toggle and would say "yes, it posts" for a connector the cron stopped
  // servicing when the plugin was switched away. See `pinnedLedgerIsServiced` for why this refuses
  // rather than queueing-and-not-counting. `refused`, so the obligation stays owed.
  //
  // o3d-i0o6 r8 (Codex round 7, HIGH) — AND IT IS FENCED, NOT SAMPLED. r7 asked this question through
  // the POOLED client and then awaited five more things before its INSERT (the posting context, the
  // id-provenance read, the base currency, the follow-up scope lock, the prior-attempt query). A
  // switch committing anywhere in that window wrote the row onto the now-inactive connector anyway —
  // the precise outcome r7 set out to make impossible, reached through the gap between its check and
  // its write. `pinnedLedgerIsServicedUnderLock` takes the plugin-selection lock THROUGH `tx`, so the
  // advisory lock and the `FOR UPDATE` row locks are held to the CALLER's COMMIT, which is after the
  // create below. There is no window left: while this transaction lives, the selection cannot move.
  //
  // Taken HERE, before anything else this function locks, so the order is sales-order row lock
  // (hoisted by the caller, asserted above) -> plugin selection -> follow-up scope. The connector
  // queues take the same three in the same order, and no plugin-selection writer holds a sales-order
  // row, so nothing can cycle.
  // o3d-j625: the chart check, BEFORE the pin fence and before any posting context is resolved — it is
  // the thing that removes the second resolution, so nothing may resolve ahead of it. Reported through
  // `answer` so this path's out-channel names the same connector the refusal is about. Shared with the
  // facade rather than restated: see refuseUnattributableChart.
  const unattributable = await refuseUnattributableChart({ ...params, posting, refusalClient, decidedAt })
  if (unattributable) {
    // review L1: the WHOLE answer, so the caller sees the active connector and that the row was recorded.
    return answer(unattributable, unattributable.connector)
  }
  //
  // o3d-j625 r13 (Codex on the merged head, HIGH) — AND THE FENCE IS NO LONGER CONDITIONAL ON A PIN.
  //
  // It was `if (params.connector && !await …)`, so an UNPINNED call skipped it: the caller with the
  // LEAST evidence got the LEAST checking. `refuseUnattributableChart` above compares the chart against
  // the active connector, but that read is unlocked and several awaits from the insert — deactivate the
  // connector in between and an unpinned call wrote its row anyway and answered `queued: true`. That
  // answer clears the outstanding refusal (r4), and the r12 identity rule reads the row as proof a
  // posting was queued, while `/api/cron/accounting-sync` skips the connector before looking at any
  // row. The debt is discharged and the posting never happens.
  //
  // WHAT AN UNPINNED CALL MEANS HERE, since the answer decides the shape of the fix. It is NOT "no
  // connector to check": `chartConnector` is REQUIRED (r2) and a `null` one has already been refused, so
  // there is always exactly one connector this row will be written under — `routedConnector`, the pin
  // where there is one and the chart otherwise. So the fence RESOLVES-AND-LOCKS over that rather than
  // refusing for want of a pin: refusing would break every legitimate unpinned enqueue, and there is no
  // third case left to refuse. The pin still decides what the refusal is CALLED, because "proved
  // against" and "built from the chart of" are different facts an operator acts on differently.
  //
  // HOISTED ABOVE THE POSTING CONTEXT, which is why the chart-null return and `routedConnector` moved up
  // with it: `getAccountingPostingContextFor` answers from the named connector's own sync toggle and
  // would say "yes, it posts" for a connector the cron has stopped servicing. The fence has to be first.
  if (params.chartConnector === null) return answer({ queued: false, reason: 'not-configured' }, null)
  const routedConnector = params.connector ?? params.chartConnector
  if (!await pinnedLedgerIsServicedUnderLock(tx, routedConnector)) {
    return answer({ queued: false, reason: 'refused' }, routedConnector, params.connector
      ? {
          reason: 'pinned_ledger_not_serviced',
          remedy:
            `This posting was proved against ${params.connector}, which is no longer the active accounting `
            + 'connector. Settle the accounting connector selection, then raise the posting again from its '
            + 'source document.',
          detail: { pinnedConnector: params.connector },
        }
      : {
          reason: 'chart_ledger_not_serviced',
          remedy:
            `This posting's account codes came from ${routedConnector}'s chart, and ${routedConnector} is no `
            + 'longer the active accounting connector, so a row queued to it would never be posted. Settle '
            + 'the accounting connector selection, then raise the posting again from its source document.',
          detail: { chartConnector: routedConnector },
        })
  }
  // o3d-i0o6: the PIN wins where one was given. `getAccountingPostingContextFor` asks the same
  // question of the named connector that `getAccountingPostingContext` asks of whichever is active,
  // so a pinned caller gets the same verdict about the ledger it proved against — and a `null` here
  // means THAT connector does not post this type, never "some other connector does".
  // o3d-j625: `params.chartConnector` joins the pin here for the same reason it does on the facade — a
  // caller that named the chart its codes came from must get the verdict, and the row, for THAT
  // connector rather than a fresh answer to the same question. A `null` chart has already returned above.
  //
  // o3d-j625 r2: AND THE ACTIVE-CONNECTOR FALLBACK IS GONE, for the reason the facade's is. With the
  // chart required, `routedConnector` is always present and `getAccountingPostingContext(params.type)`
  // — which resolves the active connector for itself — was an unreachable branch waiting for the
  // parameter to be made optional again. The `null` chart is answered as `not-configured` here, which is
  // exactly what that branch produced for "nothing is switched on", so the behaviour for that state is
  // unchanged; what is removed is the path that would have resolved a DIFFERENT connector.
  // o3d-j625 r13: the chart-null return and `routedConnector` are now ABOVE, with the fence that needs
  // them. This line is where they were used first.
  let context = await getAccountingPostingContextFor(routedConnector, params.type)
  // A DECISION: there is no connector, or its sync (or this type) is switched off. No counterpart
  // will ever exist for this posting, so nothing is left outstanding.
  if (!context) return answer({ queued: false, reason: 'not-configured' })
  // PARALLEL PHASE: while Xeroom owns the sales invoice, IMS may queue it, but only as a DRAFT under an IMS-prefixed number (admin switch, default OFF).
  // Asked AFTER the not-configured verdict, so a switched-off type or sync still queues nothing, and only when the hold would otherwise shadow it.
  let parallelDraft = false
  // What the REAL invoice would have carried (the draft's shadow evidence is written from it, see createAccountingSyncLogRow).
  let realInvoiceInputs: { payload: Record<string, unknown>; idempotencyKey: string | undefined; postingMode: typeof context.postingMode } | null = null
  if (params.type === 'SALES_INVOICE' && context.connector === 'xero' && params.referenceType === 'SalesOrder') {
    const draft = await (await import('@/lib/domain/accounting/parallel-draft-enqueue')).buildParallelDraftEnqueue(params)
    if (draft) {
      realInvoiceInputs = { payload: params.payload, idempotencyKey: params.idempotencyKey, postingMode: context.postingMode }
      params = { ...params, payload: draft.payload, ...(draft.idempotencyKey !== undefined ? { idempotencyKey: draft.idempotencyKey } : {}) }
      context = { ...context, postingMode: 'draft' }
      parallelDraft = true
    }
  }
  // Xero posts FX gain/loss natively; an IMS journal to the AR/AP control
  // account is rejected + double-counts (see isFxGainLossJournalSuppressed).
  // Return false: no IMS GL counterpart posts, so callers stay consistent.
  if (isFxGainLossJournalSuppressed(context.connector, params.type)) {
    return answer({ queued: false, reason: 'not-configured' }, context.connector)
  }

  // o3d-hqvrp.59: a journal whose lines, rounded to the penny as the connector sends them, do not net to zero is
  // refused HERE, after the not-configured verdicts (a disabled sync or type owes nothing) and before a row exists, instead of failing at the wire after a retry loop. `refused`: still owed.
  const sentImbalance = journalSentPennyImbalance(params.payload)
  if (sentImbalance !== null && sentImbalance !== 0) {
    return answer({ queued: false, reason: 'refused' }, context.connector, {
      reason: 'journal_unbalanced',
      remedy:
        `The journal for this posting does not balance after each line is rounded to the penny (the lines differ by ${(sentImbalance / 100).toFixed(2)}), `
        + 'so it was not queued. Post the entry by hand with the rounding corrected.',
    })
  }

  // o3d-q0x56.2 / .3 - A FOREIGN POSTING WITH NO USABLE IMS RATE IS NOT QUEUED (after the verdict: a type nobody posts is not owed). `refused`
  // keeps the posting owed; the caller reports it (reportPostingNotQueued), or rolls its own change back, exactly as for any other refusal.
  {
    const rateRefusalTx = await foreignRateRefusalForEnqueue(params)
    if (rateRefusalTx) {
      const { logActivity } = await import('@/lib/activity-log')
      await logActivity({
        entityType: 'SYSTEM',
        action: `accounting_enqueue_refused_${rateRefusalTx.reason}`,
        tag: 'accounting',
        level: 'ERROR',
        description: `NOTHING WAS QUEUED. ${rateRefusalTx.message} This posting is still OUTSTANDING. ${withHandPostSafety(rateRefusalTx.remedy)}`,
        metadata: { type: params.type, referenceType: params.referenceType, referenceId: params.referenceId, ...rateRefusalTx.detail },
      }).catch(() => { /* logging must never turn a refusal into a throw */ })
      return answer({ queued: false, reason: 'refused' }, context.connector, {
        reason: rateRefusalTx.reason,
        remedy: `${rateRefusalTx.remedy} ${MARK_REMEDY_TAIL}`,
        detail: rateRefusalTx.detail,
      })
    }
  }

  // o3d-19gy: the CONNECTION this payload was composed for. Stamped for whichever connector is active,
  // because the defect is not Xero's — every connector resolves ids at enqueue and again at post — but
  // only the Xero processor ENFORCES it today (a second connector's half is o3d-8prh). A stamp nothing reads
  // yet still costs nothing and means the evidence exists on the rows written from now on, rather than
  // starting from zero on the day the other half lands.
  const { activeAccountingIdProvenance } = await import('@/lib/connectors/accounting-id-provenance')
  const { stampAccountingPayloadConnection, mintAccountingConnectionProvenanceColumn } = await import('@/lib/connectors/accounting-connection-provenance')
  const idProvenance = await activeAccountingIdProvenance(context.connector)
  const payload = stampAccountingPayloadConnection({
    ...params.payload,
    _postingMode: context.postingMode,
    ...(params.idempotencyKey ? { _idempotencyKey: params.idempotencyKey } : {}),
  }, idProvenance)
  const draftShadowPayload = realInvoiceInputs
    ? stampAccountingPayloadConnection({
        ...realInvoiceInputs.payload,
        _postingMode: realInvoiceInputs.postingMode,
        ...(realInvoiceInputs.idempotencyKey ? { _idempotencyKey: realInvoiceInputs.idempotencyKey } : {}),
      }, idProvenance)
    : null

  // o3d-0m56: serialize this enqueue against the manual retry's read-then-reset for the same
  // document. Without it, a receipt registered here can appear (and fail) between the retry's
  // sibling snapshot and its reset, so the retry revives a row beside a SECOND token it never saw.
  // Money-moving types only — ordinary queue traffic takes no lock.
  await lockFollowUpScope(tx, {
    connector: context.connector,
    type: params.type,
    referenceType: params.referenceType,
    referenceId: params.referenceId,
  })

  let priorShadowSyncLogId: string | undefined
  if (params.idempotencyKey) {
    // o3d-d0pd: EVERY prior attempt for this key, in ANY status. Read through `tx`, so this runs
    // behind the follow-up scope lock taken immediately above and a concurrent enqueue for the same
    // key cannot slip its row in between this read and the create below. The three-status predicate
    // this replaced was blind to a FAILED attempt, and so is the partial unique index that would
    // otherwise have been the backstop. See prior-posting-evidence.ts.
    const priorAttempts = await tx.accountingSyncLog.findMany({
      where: priorAttemptsWhere({
        ...params,
        connector: context.connector,
        idempotencyKey: params.idempotencyKey,
      }),
      select: PRIOR_ATTEMPT_SELECT,
    })
    const verdict = classifyPriorAttempts(priorAttempts)
    // NOTHING IS WRITTEN HERE. `queued: true` means "the work is on the queue", not "this call put
    // it there" — see ConnectorEnqueueOutcome.reason (o3d-ekn8 r4).
    if (verdict.kind === 'live' || verdict.kind === 'posted') {
      // o3d-f709 / M11 (D2) - SUPPRESSED ON AN OPERATOR'S WORD IS STILL SUPPRESSED, AND NEVER SILENT.
      // The occupant (or the only document-bearing row) is a SYNCED row an operator typed a document
      // id into: the document is claimed to exist, so no second one is raised, but IMS never saw it.
      // The report goes through `tx`, exactly like the refusal below and for the same reason - a
      // report recorded against a transaction that then rolls back would describe something that did
      // not happen. THE LOCK / TRANSACTION EFFECT, stated: this is one extra INSERT on the caller's
      // transaction, taken while the follow-up scope lock above is already held, and it is NOT
      // swallowed - a failed write has aborted the CALLER's transaction, so a formerly silent
      // success can now fail the caller's commit. That is the price of "always reported" (D2), and it
      // is paid only on the asserted path.
      if (verdict.asserted) {
        await tx.activityLog.create({
          data: withScannerActivity({
            entityType: 'SYSTEM',
            action: 'accounting_enqueue_suppressed_by_operator_assertion',
            tag: 'accounting',
            level: 'WARNING',
            description: describeAssertedPriorAttempt({
              ...params,
              syncLogId: verdict.syncLogId,
              ...(verdict.externalTransactionId ? { externalTransactionId: verdict.externalTransactionId } : {}),
            }),
          }),
        })
      }
      return answer({ queued: true, reason: 'already-queued' }, context.connector)
    }
    if (verdict.kind === 'blocked') {
      // C1 / D1 - an operator settled a prior attempt NOT_POSTED. REFUSED, not decided: the posting
      // stays owed, nothing is raised, and the operator hand-posts and marks it handled. Written
      // through `tx` and NOT swallowed, for the same reason as the unresolved refusal below.
      await tx.activityLog.create({
        data: withScannerActivity({
          entityType: 'SYSTEM',
          action: 'accounting_enqueue_refused_asserted_not_posted',
          tag: 'accounting',
          level: 'WARNING',
          description: describeBlockedPriorAttempt({ ...params, syncLogId: verdict.syncLogId }),
        }),
      })
      return answer({ queued: false, reason: 'refused' }, context.connector, {
        reason: 'asserted_not_posted_prior_attempt',
        remedy:
          `An earlier attempt at this posting (accounting sync row ${verdict.syncLogId}) was settled by an operator as `
          + '"not posted", which is not proof. Check the accounting system; if the document is missing, post it there by '
          + 'hand and mark the posting handled.',
        detail: { syncLogId: verdict.syncLogId },
      })
    }
    // A SHADOW OCCUPIES THE SLOT: remember it. While the hold still says shadow the repeat is recorded as a shadow again (below); if the seam
    // would now send, the primitive throws HeldShadowOccupiedError before writing and the catch refuses.
    if (verdict.kind === 'held_shadow') priorShadowSyncLogId = verdict.syncLogId
    if (verdict.kind === 'unresolved') {
      // REFUSED, not decided — the posting is still owed. Written through `tx` so it shares the
      // caller's fate: a refusal recorded against a transaction that then rolls back would be a
      // warning about something that did not happen.
      //
      // NOT swallowed, unlike the two connector queues' own logs. Those open their own transaction
      // and a failed log there costs nothing; here a failed statement has already aborted the
      // CALLER's transaction, and continuing on an aborted transaction turns a refusal the caller
      // could act on into a commit failure it cannot explain. Let it throw.
      await tx.activityLog.create({
        data: withScannerActivity({
          entityType: 'SYSTEM',
          action: 'accounting_enqueue_refused_unresolved_attempt',
          tag: 'accounting',
          level: 'WARNING',
          description: describeUnresolvedPriorAttempt({ ...params, syncLogId: verdict.syncLogId }),
        }),
      })
      return answer({ queued: false, reason: 'refused' }, context.connector, {
        reason: 'unresolved_prior_attempt',
        remedy:
          `An earlier attempt at this posting (accounting sync row ${verdict.syncLogId}) has an unresolved `
          + 'outcome, so a second one could post it twice. Resolve that row in the accounting sync log first.',
        detail: { syncLogId: verdict.syncLogId },
      })
    }
  }

  try {
    const [{ getBaseCurrencyCode }, { mirrorAccountingSyncLogToEvent }] = await Promise.all([
      import('@/lib/base-currency'),
      import('@/lib/domain/accounting/accounting-event-mirror'),
    ])
    const baseCurrency = await getBaseCurrencyCode()
    // o3d-d0pd r2 (Codex MEDIUM) — THE ONLY STATEMENT HERE THAT MAY RAISE A HANDLED ERROR, AND SO
    // THE ONLY ONE THAT NEEDS ISOLATING.
    //
    // The catch below detects `accounting_sync_logs_idempotency_key_uq` and answers `queued: true`.
    // That detection was dead code until this round fixed it (o3d-5od: `String(error)` never
    // contains the index name under `@prisma/adapter-pg`), which means the path it guards is NEWLY
    // REACHABLE — and reaching it was worse than throwing. `tx` is the CALLER's interactive
    // transaction; PostgreSQL aborts the whole transaction on the 23505, Prisma wraps no savepoint
    // around individual statements, and so every statement the caller issues after this function
    // returns — and the COMMIT itself — fails with 25P02. Callers that immediately write COGS or
    // transit subledger rows are exactly the ones that would have hit it. "Detected, reported, and
    // then the caller's transaction cannot commit" is not a handled collision.
    //
    // The savepoint is what makes the catch genuinely recoverable: rolling back to it clears the
    // aborted state and leaves the rest of the transaction intact and committable.
    //
    // WRAPPED AROUND THE CREATE ALONE, not the whole block. The outbox schedule and the event mirror
    // that follow are ordinary work whose failure is NOT handled here — isolating them would only
    // hide it. The collision can come from nothing but this INSERT.
    const created = await createAccountingSyncLogRow(tx, {
        connector: context.connector,
        type: params.type,
        status: 'PENDING',
        referenceType: params.referenceType,
        referenceId: params.referenceId,
        payload: payload as never,
        // o3d-dzip: the DURABLE half of the same origin record, minted from the stamp in the
        // payload this statement is writing. Retention compacts the payload to `{}` and keeps the
        // external id, so a stamp that lives only in the payload is missing from exactly the rows
        // whose connection is least knowable. Minted here and nowhere else — see
        // mintAccountingConnectionProvenanceColumn for why this is not a back-fill.
        connectionProvenance: mintAccountingConnectionProvenanceColumn(payload),
        // o3d-0m56 r10: created INSIDE attempt-stamping custody. That is what later lets a revival
        // read this row's unset `remoteAttemptedAt` as proof no remote call ever left it — see
        // money-attempt-provenance.ts. A row created without it is never recycled again.
        ...stampingCustodyOnCreate(),
      }, { createInSavepoint: true, ...(priorShadowSyncLogId ? { priorShadowSyncLogId } : {}), ...(parallelDraft ? { parallelDraftSwitchOn: true, ...(draftShadowPayload ? { draftShadowPayload } : {}) } : {}) })
    // o3d-j625 r7: marked handled — posted by hand. Nothing written; not owed.
    //
    // o3d-j625 r18 (Codex round 17, HIGH 1): and a LIVE CLAIM is the other answer, which is NOT that. The
    // operator is in the ledger now, nothing exists there yet, and on a reused posting key what IMS has just
    // declined may be a later edit than the one they are posting. `queued: false` is what makes every
    // consumer of this outcome record the debt instead of treating it as settled; the primitive has already
    // recorded the postponement on the refusal row so the claim's end can discharge it.
    if (created.suppressed !== null) {
      if (created.suppressed === 'handled_by_hand') return answer({ queued: true, reason: 'handled-by-hand' }, context.connector)
      return answer({ queued: false, reason: 'hand-post-deferred' }, context.connector)
    }
    // THE PRODUCER-SIDE HOLD SAID SHADOW: the posting is recorded as a shadow and nothing is queued - no outbox job and no
    // accounting event (a shadow must not count as an IMS ledger fact). `queued: false` with its own reason: nothing is
    // on the queue, so the boolean every caller gates a ledger-mirroring write on (a transit or COGS subledger row, a
    // "posted" claim) is false, while `postingIsOwed` is also false because IMS owes the ledger nothing in this phase;
    // see 'shadowed' on ConnectorEnqueueOutcome.
    if (created.shadowed) return answer({ queued: false, reason: 'shadowed' }, context.connector)
    const log = created.row
    if (context.connector === 'xero') {
      const { scheduleXeroAccountingOutbox } = await import('@/lib/connectors/xero/outbox')
      await scheduleXeroAccountingOutbox(tx, {
        accountingSyncLogId: log.id,
      })
    }
    // A parallel-phase DRAFT is not a ledger fact of IMS's: it is never copied into the accounting event log (readers of POSTED sales-invoice events would take it for the order's invoice).
    if (!parallelDraft) await mirrorAccountingSyncLogToEvent(tx, {
      syncLogId: log.id,
      connector: context.connector,
      type: params.type,
      referenceType: params.referenceType,
      referenceId: params.referenceId,
      payload,
      currency: baseCurrency,
      status: 'PENDING',
    }).catch((mirrorError: unknown) => tx.activityLog.create({
      data: withScannerActivity({
        entityType: 'SYSTEM',
        action: 'accounting_event_mirror_error',
        tag: 'sync',
        level: 'WARNING',
        description: `Accounting sync entry ${log.id} was queued but accounting event mirroring failed: ${String(mirrorError)}`,
      }),
    }).then(() => undefined))
    return answer({ queued: true }, context.connector)
  } catch (error) {
    if (error instanceof HeldShadowOccupiedError) {
      // REFUSED, not decided: the posting is still owed to nobody in IMS (the incumbent owns it) and NOTHING was written or sent.
      await tx.activityLog.create({
        data: withScannerActivity({
          entityType: 'SYSTEM',
          action: 'accounting_enqueue_refused_held_shadow',
          tag: 'accounting',
          level: 'WARNING',
          description: describeHeldShadowOccupied({ ...params, syncLogId: error.priorShadowSyncLogId }),
        }),
      })
      // The operator is told to hand-post and mark the posting handled, so there must be an inbox row to mark: recorded whether or not the caller asked
      // for outstanding refusals (one row per posting key).
      const heldClient = refusalClient ?? { client: tx as unknown as PostingRefusalClient, withSavepoint: <T,>(fn: () => Promise<T>) => withSavepoint(tx, fn) }
      const activeNow = await getActiveAccountingConnectorId().catch(() => null)
      let heldRowWritten = false
      const recorded = await recordRefusalIfAsked({ ...params, recordRefusalAsOutstanding: true, refusalKindOverride: heldShadowRefusalKind(posting.type, posting.referenceType), onRecordOutcome: (outcome) => { heldRowWritten = outcome?.recorded === true }, posting, refusalClient: heldClient, decidedAt }, {
        chartConnector: params.chartConnector,
        activeConnector: activeNow,
        reason: 'held_shadow_prior_attempt',
        committed: 'the change that raised this posting is committed in IMS',
        remedy: heldShadowRemedy(error.priorShadowSyncLogId),
        detail: { syncLogId: error.priorShadowSyncLogId },
      })
      return answer({ queued: false, reason: 'refused', activeConnector: activeNow, refusalRecorded: recorded, ...(heldRowWritten ? { heldShadow: true } : {}) }, context.connector, {
        reason: 'held_shadow_prior_attempt',
        remedy: heldShadowRemedy(error.priorShadowSyncLogId),
        detail: { syncLogId: error.priorShadowSyncLogId },
      })
    }
    // A unique-key collision means a concurrent insert already queued this posting,
    // so the GL counterpart exists — treat as queued.
    //
    // o3d-d0pd: detected through the shared reader rather than a substring of the error text, which
    // the driver adapter never contains (o3d-5od).
    //
    // o3d-d0pd r2: AND THE TRANSACTION IS USABLE WHEN THIS RETURNS. The create above runs inside a
    // savepoint, so the 23505 that brought us here has already been rolled back to it and the
    // caller's interactive transaction is committable — which is the whole difference between
    // reporting a handled collision and reporting one the caller then cannot act on. See the note on
    // the create.
    if (params.idempotencyKey && isIdempotencyKeyIndexCollision(error)) {
      return answer({ queued: true, reason: 'already-queued' }, context.connector)
    }
    throw error
  }
}

/**
 * THE TRANSACTIONAL ENQUEUE, ANSWERING IN FULL (o3d-2sm1 r8, Codex HIGH).
 *
 * WHAT ROUND 7 GOT RIGHT AND WHERE IT STOPPED. r7 pinned the connector and each type's verdict for
 * the whole refund hand-off and checked every FACADE answer against them — the right idea, and it is
 * kept whole. But the in-transaction arm took a bare `true`, which cannot say which connector
 * produced it, while `queueAccountingSyncTx` then resolved the active connector for itself AFTER the
 * pin was taken (o3d-j625 r2 deleted that resolution; the boolean is still mute). A flip mid-hand-off therefore satisfied the ledger with work queued against a DIFFERENT
 * connector than the obligations were reckoned against — the same defect the facade arm was hardened
 * against, still open through the one arm that could not see it.
 *
 * AN ADAPTER, NOT A NEW CONTRACT. `queueAccountingSyncTx` returns `boolean` to fourteen call sites,
 * and none of them is asking this question; changing that signature would edit thirteen files to no
 * purpose and give every one of them a shape it does not use. So the boolean stays exactly as it was
 * and this wraps it, taking the full answer through the enqueue's own optional out-channel.
 *
 * THE CONNECTOR IT REPORTS IS THE ONE THE ROW WAS WRITTEN UNDER, taken from inside the enqueue rather
 * than resolved again out here — resolving it a second time is the very race being closed, and a
 * second read could agree with the pin while the write did not.
 *
 * AND THE TWO ANSWERS MUST AGREE. If the structured outcome and the boolean the other call sites see
 * ever disagree — or if no outcome was reported at all — this refuses rather than guessing: an
 * obligation whose enqueue will not say what it did is exactly the silence this branch exists to end.
 */
export async function queueAccountingSyncTxWithOutcome(
  tx: Prisma.TransactionClient,
  params: Omit<Parameters<typeof queueAccountingSyncTx>[1], 'reportOutcome'>,
): Promise<AccountingEnqueueOutcome> {
  // A holder rather than a bare `let`: the assignment happens in a callback, and this keeps what was
  // reported readable as what it is rather than as the initialiser.
  const answered: { outcome?: AccountingEnqueueOutcome } = {}
  const queued = await queueAccountingSyncTx(tx, {
    ...params,
    // o3d-j625 r2: RESTATED, not merely spread. The spread already carries it — the parameter is
    // required on both this adapter and the function it wraps — but the o3d-j625 census reads OWN
    // properties of the argument object, so a site whose only attribution arrives inside a `...spread`
    // is a site the census cannot see, and a census that cannot see a site is one that excuses it. Same
    // move `queueRefundAccountingActions` makes with `{ ...sync, chartConnector: sync.chartConnector }`.
    chartConnector: params.chartConnector,
    reportOutcome: (outcome) => { answered.outcome = outcome },
  })
  const outcome = answered.outcome
  if (!outcome || outcome.queued !== queued) {
    return { queued: false, reason: 'refused', connector: null }
  }
  return outcome
}

export async function getAccountingSettings(): Promise<AccountingSettings> {
  return getAccountingSettingsFor(await getActiveAccountingConnectorId())
}

/** The two account codes a stock receipt posts between. */
export type StockReceiptAccounts = {
  inventoryAccount: string
  transitAccount: string
}

/**
 * The settings keys holding those two codes live in ONE place —
 * `ACCOUNTING_MAPPING_SETTING_KEYS` in lib/integration-plugin-selection-lock.ts — because the lock
 * that protects them has to name the same rows this reader reads. Two spellings of one fact is how a
 * lock ends up guarding a key the reader does not use.
 */

/**
 * READ THE RECEIPT'S TWO ACCOUNT CODES THROUGH A TRANSACTION (o3d-8f0p6 r2).
 *
 * WHY THIS EXISTS. `getAccountingSettings()` reads over the POOL. A caller that reads the codes
 * before opening its transaction, and then posts a journal inside it, has bound nothing: an operator
 * who remaps the inventory or transit account in that window gets a committed journal on the OLD
 * codes while every later reconciliation uses the NEW ones, and nothing anywhere notices. The
 * enqueue's own fence does not help — `pinnedLedgerIsServicedUnderLock` locks the `plugin_*` rows
 * only (lib/integration-plugin-selection-lock.ts:66-78), which is a different question from "are
 * these still the right account codes".
 *
 * So a caller that must not be overtaken reads them HERE, through its own `tx`, as part of the same
 * unit of work as the journal, and — because READ COMMITTED lets each statement take a fresh
 * snapshot — can re-read and REFUSE if they moved. That is the same assertion shape
 * `readLockedPluginSelection` documents for the plugin rows.
 *
 * It deliberately does NOT take a lock. Locking arbitrary settings rows from here would invent a
 * second lock order over the `settings` table, and that table is already locked `plugin_*`-first by
 * the enqueue; refuse-and-retry costs a redelivery and introduces no cycle.
 *
 * `connector` is REQUIRED and is the same value the caller pins the enqueue to, so the codes and the
 * row cannot come from two independent resolutions of "which connector is active".
 */
export async function readStockReceiptAccountsTx(
  tx: SettingValueReadClient,
  connector: AccountingConnectorInfo['id'],
): Promise<StockReceiptAccounts> {
  const keys = ACCOUNTING_MAPPING_SETTING_KEYS[connector]
  const values = await getSettingValues([keys.inventory, keys.transit], tx)
  return {
    inventoryAccount: values.get(keys.inventory)?.trim() ?? '',
    transitAccount: values.get(keys.transit)?.trim() ?? '',
  }
}

/** The Cost of goods sold account code of the named connector, read through the caller's transaction (empty when unmapped). Read it after `lockAccountingMappingSelection` (that lock covers the inventory and transit rows, not this one). */
export async function readCogsAccountTx(
  tx: SettingValueReadClient,
  connector: AccountingConnectorInfo['id'],
): Promise<string> {
  const key = ACCOUNTING_MAPPING_SETTING_KEYS[connector].cogs
  const values = await getSettingValues([key], tx)
  return values.get(key)?.trim() ?? ''
}

/**
 * THE SAME SETTINGS, FOR A CONNECTOR THE CALLER NAMES (o3d-i0o6).
 *
 * Every account code in here is a CONNECTOR'S account code — `allocatedInventoryAccount` belongs to
 * one connector (Xero's, say), never "the business's". So a caller that has pinned a connector and then reads
 * {@link getAccountingSettings} is reading one connector's chart of accounts through a second,
 * independent resolution of "which connector is active", and a switch in between hands it an account
 * code from books it is not posting to. That is the same defect as resolving the connector twice
 * around an enqueue, one layer down, and it is closed the same way: the connector is resolved ONCE
 * and everything downstream is derived from that one value.
 *
 * `null` is the same answer the active-connector form gives when nothing is switched on: the
 * defaults, whose account codes are empty strings, so a caller that demands a configured account
 * refuses on its own terms.
 */
export async function getAccountingSettingsFor(
  connector: AccountingConnectorInfo['id'] | null,
): Promise<AccountingSettings> {
  // Read the settings that live in the core settings table rather than a connector's own.
  //
  // o3d-j625 r3 (Codex HIGH 3) — NOT ALL OF THEM ARE CONNECTOR-AGNOSTIC, and this comment used to say they
  // were. `accounting_payment_account_map` is ONE row shared by every connector, but its VALUES are one
  // connector's own bank-account ids (it was renamed out of `xero_payment_account_map` without being
  // re-scoped). Its keys are agnostic; its contents are not. A payment built from it must CONFIRM the
  // account against the target connector — see accountingBankAccountBelongsTo.
  const { db } = await import('@/lib/db')
  const [invoiceUrlSetting, billUrlSetting, paymentMapSetting, reverseChargeSalesSetting, reverseChargePurchaseSetting] = await Promise.all([
    db.setting.findUnique({ where: { key: 'accounting_invoice_url_template' } }),
    db.setting.findUnique({ where: { key: 'accounting_bill_url_template' } }),
    db.setting.findUnique({ where: { key: 'accounting_payment_account_map' } }),
    db.setting.findUnique({ where: { key: 'accounting_reverse_charge_sales_tax_type' } }),
    db.setting.findUnique({ where: { key: 'accounting_reverse_charge_purchase_tax_type' } }),
  ])
  const reverseChargeSalesTaxType = reverseChargeSalesSetting?.value?.trim() ?? ''
  const reverseChargePurchaseTaxType = reverseChargePurchaseSetting?.value?.trim() ?? ''

  if (!connector) {
    return {
      ...DEFAULT_ACCOUNTING_SETTINGS,
      paymentAccountMap: paymentMapSetting?.value ?? '{}',
      invoiceUrlTemplate: invoiceUrlSetting?.value ?? '',
      billUrlTemplate: billUrlSetting?.value ?? '',
      reverseChargeSalesTaxType,
      reverseChargePurchaseTaxType,
      // o3d-j625: the chart names its own connector on every path, including this one. `null` here is
      // not "unknown" — it is "no connector is switched on", which is exactly what the empty-string
      // account codes above already mean.
      connector: null,
    }
  }

  switch (connector) {
    case 'xero': {
      const { getXeroSettings } = await import('@/lib/connectors/xero/settings')
      const xs = await getXeroSettings()
      return {
        syncEnabled: xs.xero_sync_enabled === 'true',
        salesAccount: xs.xero_sales_account,
        shippingAccount: xs.xero_shipping_account,
        discountAccount: xs.xero_discount_account,
        cogsAccount: xs.xero_cogs_account,
        warrantyCostAccount: xs.xero_warranty_cost_account,
        inventoryRevaluationAccount: xs.xero_inventory_revaluation_account,
        inventoryAccount: xs.xero_inventory_account,
        allocatedInventoryAccount: xs.xero_allocated_inventory_account,
        unearnedRevenueAccount: xs.xero_unearned_revenue_account,
        transitAccount: xs.xero_transit_account,
        accountsReceivableAccount: xs.xero_accounts_receivable_account,
        accountsPayableAccount: xs.xero_accounts_payable_account,
        realisedFxGainLossAccount: xs.xero_realised_fx_gain_loss_account,
        unrealisedFxGainLossAccount: xs.xero_unrealised_fx_gain_loss_account,
        manufacturingOverheadAccount: xs.xero_manufacturing_overhead_account,
        euVatIossAccount: xs.xero_eu_vat_ioss_account,
        euVatDdpAccount: xs.xero_eu_vat_ddp_account,
        euFeeAccount: xs.xero_eu_fee_account,
        storeCreditIssuedAccount: xs.xero_store_credit_issued_account,
        storeCreditSoldAccount: xs.xero_store_credit_sold_account,
        roundingDifferenceAccount: xs.xero_rounding_difference_account,
        paymentAccountMap: paymentMapSetting?.value ?? '{}',
        invoiceUrlTemplate: invoiceUrlSetting?.value ?? '',
        billUrlTemplate: billUrlSetting?.value ?? '',
        reverseChargeSalesTaxType,
        reverseChargePurchaseTaxType,
        // o3d-j625: every code above is XERO's. Said out loud, and carried, so no downstream enqueue
        // has to resolve "which connector" a second time to find out.
        connector,
      }
    }
  }
}

/**
 * Fetch just the payment account map JSON. Used by connector sync processors
 * so they don't have to re-fetch all accounting settings.
 *
 * o3d-j625 r3 (Codex HIGH 3): the LOOKUP is connector-agnostic (keys are `method:currency`); the VALUES
 * are NOT — each is one connector's own bank-account id, from a single global row shared by every
 * connector. A value read from here has no provenance: confirm it with accountingBankAccountBelongsTo
 * before it goes into a payload routed to a particular connector.
 */
export async function getPaymentAccountMap(): Promise<string> {
  const { db } = await import('@/lib/db')
  const row = await db.setting.findUnique({ where: { key: 'accounting_payment_account_map' } })
  return row?.value ?? '{}'
}

// o3d-j625 r5: the map PARSER is pure and lives in lib/accounting/payment-account-map.ts, so a test that
// mocks this facade whole still has it — the two connector processors call it on their post path.
export { parsePaymentAccountMap } from '@/lib/accounting/payment-account-map'
import { parsePaymentAccountMap } from '@/lib/accounting/payment-account-map'

export function lookupPaymentAccount(
  mapJson: string,
  method: string,
  currency: string,
): string | null {
  try {
    const map = JSON.parse(mapJson) as Record<string, string>
    const exact = map[`${method}:${currency}`]
    if (exact) return exact
    const wildcard = map[`${method}:*`]
    if (wildcard) return wildcard
    return null
  } catch {
    return null
  }
}

export type AccountCode = {
  code: string
  name: string
  type: string
}

/**
 * List all account codes from the active accounting integration.
 * Returns EXPENSE accounts (suitable for stock adjustments, COGS overrides, etc.)
 * plus any other account types that have a code.
 */
export async function listAccountCodes(): Promise<AccountCode[]> {
  const connector = await getActiveAccountingConnectorId()
  if (!connector) return []

  switch (connector) {
    case 'xero': {
      const { listStoredAccounts } = await import('@/lib/connectors/xero/accounts')
      return listStoredAccounts()
    }
  }
}

export type AccountingBankAccount = {
  id: string       // connector-native account id (e.g. Xero AccountID)
  code: string | null
  name: string
}

/**
 * List bank accounts from the active accounting connector. Used by the
 * Pay Bill dialog and any other "select a bank account" UI.
 */
/**
 * THE BANK ACCOUNTS, AND WHOSE THEY ARE (o3d-j625 r2, Codex HIGH 1).
 *
 * `listAccountingBankAccounts` resolved the active connector, returned that connector's account ids,
 * and threw the identity away. A caller that then put one of those ids into a BILL_PAYMENT or
 * INVOICE_PAYMENT payload and let the enqueue resolve the connector again had the o3d-j625 defect in
 * its purest form: the id in the payload is meaningless in the other connector's books — it is not an
 * account code that happens to differ, it is a foreign primary key — so a switch between the two reads
 * queues a payment naming an account the receiving ledger has never heard of.
 *
 * This is therefore the form a payment path must use: the accounts and the connector they belong to,
 * from ONE read. `null` means nothing is switched on, in which case there are no accounts either.
 */
export async function listAccountingBankAccountsWithChart(): Promise<{
  connector: AccountingConnectorInfo['id'] | null
  accounts: AccountingBankAccount[]
}> {
  const connector = await getActiveAccountingConnectorId()
  if (!connector) return { connector: null, accounts: [] }

  switch (connector) {
    case 'xero': {
      const { listStoredBankAccounts } = await import('@/lib/connectors/xero/accounts')
      return { connector, accounts: await listStoredBankAccounts() }
    }
  }
}

export async function listAccountingBankAccounts(): Promise<AccountingBankAccount[]> {
  return (await listAccountingBankAccountsWithChart()).accounts
}

export type AccountBalanceSnapshotSyncResult = { fetched: number; persisted: number; skipped: number; errors: string[] }

/**
 * Sync GL account-balance snapshots from the active accounting connector (used by the
 * account-balance-snapshot cron and the on-demand GL reconciliation refresh). Connector
 * -agnostic: dispatches to the active connector's implementation. A connector with no
 * trial-balance/account-balance ingestion has no arm in the switch, which is a `tsc` error the day
 * it is registered — deliberately, because the alternative (a silent default) is what lets a
 * connector report snapshot success it never achieved.
 */
export async function syncAccountingAccountBalanceSnapshots(options?: {
  balanceDate?: Date | string
  accountCodes?: string[]
  syncRunId?: string
  /** Set only by the scheduled pull: record the read-sync last-success stamp with the snapshots. */
  recordScheduledPullSuccess?: boolean
}): Promise<AccountBalanceSnapshotSyncResult> {
  const connector = await getActiveAccountingConnectorId()
  if (!connector) return { fetched: 0, persisted: 0, skipped: 0, errors: ['No active accounting connector'] }

  switch (connector) {
    case 'xero': {
      const { syncXeroAccountBalanceSnapshots } = await import('@/lib/connectors/xero/account-balances')
      return syncXeroAccountBalanceSnapshots(options)
    }
  }
}
