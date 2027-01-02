/**
 * The sections of the sync exception inbox: one list of names, plain-words help, anchors and the summary count behind each. The page headings, the
 * index on /sync/exceptions and the banner on /sync all read it, so they cannot name or count something differently.
 *
 * Browser-safe on purpose (type-only imports): the client page and the banner import it.
 */
import type { ExceptionInboxSummary } from '@/app/actions/sync-exceptions'

/** Summary fields that are not a category of their own: the total, a subset of the refusals, and claims (someone already working on a refusal). */
type NotACategory = 'total' | 'accountingPostingRefusalsUnconfirmed' | 'accountingHandPostClaims'
export type ExceptionCountKey = Exclude<keyof ExceptionInboxSummary, NotACategory>

type SectionDef = {
  /** Anchor on /sync/exceptions, and the value of the `type` filter. */
  id: string
  title: string
  /** One line: what this means and what to do. */
  help: string
  /** The summary count behind the section, or null when the section is not counted in the total. */
  countKey: ExceptionCountKey | null
  /** Set when several sections share one count: the name of the combined category on the banner. */
  groupTitle?: string
  /** The connector every row of the section belongs to, when the rows carry none of their own. */
  connector?: string
}

const TASKS = 'Tasks for a person to do'

export const EXCEPTION_SECTIONS = [
  { id: 'nightly-check', title: 'Nightly check results', help: 'What last night\u2019s check of stock and accounts found.', countKey: null },
  { id: 'refund-delete-tasks', title: 'Refund deletes that need you', help: 'A refund deletion IMS could not finish.', countKey: 'wmsOperatorTasksOpen', groupTitle: TASKS },
  { id: 'shop-refund-tasks', title: 'Refund in WooCommerce', help: 'Refund the customer in WooCommerce.', countKey: 'wmsOperatorTasksOpen', groupTitle: TASKS, connector: 'woocommerce' },
  { id: 'wms-operator-tasks', title: 'Raise a warehouse query', help: 'Raise each query in the warehouse system, then press Done.', countKey: 'wmsOperatorTasksOpen', groupTitle: TASKS },
  { id: 'scanned-return-tasks', title: 'Returns to check', help: 'A booked return did not match its order.', countKey: 'wmsOperatorTasksOpen', groupTitle: TASKS },
  { id: 'refused-actions', title: 'Refused or stalled actions', help: 'A change IMS tried to make was refused, so nothing changed.', countKey: 'refusedActionsOpen' },
  { id: 'wc-deleted-order-holds', title: 'WooCommerce orders that no longer exist', help: 'Confirm each deletion so full stock levels can be sent again.', countKey: 'wcDeletedOrderHoldsOpen', connector: 'woocommerce' },
  { id: 'wc-order-divergences', title: 'WooCommerce orders that no longer match IMS', help: 'Decide which side is right; IMS changed nothing.', countKey: 'wcOrderDivergencesOpen', connector: 'woocommerce' },
  { id: 'gift-card-lines', title: 'Gift card or not?', help: 'Answer for each line, then re-import the order.', countKey: 'giftCardLinesToResolve', connector: 'woocommerce' },
  { id: 'maintenance', title: 'Maintenance window', help: 'Warehouse messages were refused during maintenance. Run the re-check so nothing is missed.', countKey: 'maintenanceRecovery' },
  { id: 'wms-push-blocked', title: 'Orders the warehouse has not received', help: 'They will not ship until you press Replay or fix what the row says.', countKey: 'wmsPushDeadLetters' },
  { id: 'outbox-failures', title: 'Messages to other systems that failed', help: 'IMS gave up sending these. Replay sends them again; for accounting entries, check the ledger first.', countKey: 'outboxFailures' },
  { id: 'held-unknown-asn', title: 'Deliveries booked in for an unknown stock notice', help: 'No stock has been added in IMS. Discard only once you have dealt with the goods by hand.', countKey: 'heldUnknownAsnEvents' },
  { id: 'inbound-events', title: 'Incoming updates that were not applied', help: 'IMS gave up on updates from the warehouse or the store. Replay processes them again.', countKey: 'deadReceiptEvents' },
  { id: 'refund-parks', title: 'Parked refunds not yet recorded in IMS', help: 'The money has left WooCommerce but IMS has no credit note yet. Each row says why.', countKey: 'refundSyncParks', connector: 'woocommerce' },
  { id: 'open-fee-repayments', title: 'Fee repayments still open', help: 'Apply the repayment as the row says, then acknowledge it.', countKey: 'openFeeRepayments' },
  { id: 'credit-note-duplicate-holds', title: 'Possible duplicate credit notes', help: 'Say whose credit note it is before IMS creates another.', countKey: 'creditNoteDuplicateHolds' },
  { id: 'dispatch-dead-letters', title: 'Despatched orders IMS could not record', help: 'The warehouse shipped them. Each row says why it was refused and what to do.', countKey: 'stuckDispatches' },
  { id: 'connector-failures', title: 'Warehouse connection failures', help: 'Fix the connection; the orders then recover by themselves.', countKey: 'systemicFailures' },
  { id: 'unreadable-records', title: 'Warehouse records IMS cannot read', help: 'Updates from the warehouse are held back until you Retry or Isolate these orders.', countKey: 'unresolvedDrift' },
  { id: 'reconcile-drift', title: 'Orders that differ between IMS and the warehouse', help: 'Each row says what differs and what to do.', countKey: 'orderReconcileDrift' },
  { id: 'total-mismatches', title: 'Order totals that differ in the warehouse', help: 'Check the order, then clear the flag.', countKey: 'pennyMismatches' },
  { id: 'follow-ups', title: 'Accounting follow-ups owed, with nothing to re-drive them', help: 'A document posted but a later step did not, and nothing will retry it.', countKey: 'accountingFollowUpObligations' },
  { id: 'hand-post-claims', title: 'Postings being settled by hand', help: 'IMS will not queue these while someone holds them.', countKey: null },
  { id: 'posting-refusals', title: 'Accounting postings IMS refused to queue', help: 'These are still owed to the accounts. Each row says what to do.', countKey: 'accountingPostingRefusals' },
  { id: 'resolved-refusals', title: 'Refused postings resolved in the last 30 days', help: 'For reference; nothing to do.', countKey: null },
  { id: 'product-conflicts', title: 'Products that differ between IMS and WooCommerce', help: 'Fix one side; the row clears at the next sync.', countKey: 'productStructureConflicts', connector: 'woocommerce' },
  { id: 'wc-order-edits', title: 'Orders changed in WooCommerce after import', help: 'Amend the IMS order by hand, or undo the change in WooCommerce.', countKey: 'wcOrderEdits', connector: 'woocommerce' },
  { id: 'hand-linked', title: 'Hand-linked orders cancelled in WooCommerce', help: 'Check with the customer and cancel the IMS order if it must not ship. Mark handled releases it to the warehouse.', countKey: 'wcHandLinkedStatusChanges', connector: 'woocommerce' },
  { id: 'completion-refusals', title: 'Completed orders IMS would not accept', help: 'Each row says why, and what to do.', countKey: 'wcCompletionRefusals', connector: 'woocommerce' },
  { id: 'double-postage', title: 'Possible double postage', help: 'Check the orders, then clear the flag.', countKey: 'doublePostageFlags' },
  { id: 'blocked-imports', title: 'WooCommerce orders IMS would not import', help: 'Fix the cause and the order imports by itself, unless the row says it needs a manual import.', countKey: 'blockedWcOrders', connector: 'woocommerce' },
] as const satisfies readonly SectionDef[]

export type ExceptionSectionId = (typeof EXCEPTION_SECTIONS)[number]['id']

/** Compile-time: every count in the inbox total has a section. A new summary field fails the type check until it is listed above. */
type UnlistedCount = Exclude<ExceptionCountKey, (typeof EXCEPTION_SECTIONS)[number]['countKey']>
export const EVERY_COUNT_HAS_A_SECTION: [UnlistedCount] extends [never] ? true : UnlistedCount = true

export function exceptionSection(id: ExceptionSectionId): SectionDef {
  return EXCEPTION_SECTIONS.find((section) => section.id === id)!
}

export type ExceptionCategory = { id: string; title: string; count: number }

/** The categories behind the inbox total, non-empty ones only, in page order. Their counts add up to `summary.total`. */
export function exceptionCategories(summary: ExceptionInboxSummary): ExceptionCategory[] {
  const seen = new Set<ExceptionCountKey>()
  const categories: ExceptionCategory[] = []
  for (const section of EXCEPTION_SECTIONS as readonly SectionDef[]) {
    if (!section.countKey || seen.has(section.countKey)) continue
    seen.add(section.countKey)
    const count = summary[section.countKey]
    if (count > 0) categories.push({ id: section.id, title: section.groupTitle ?? section.title, count })
  }
  return categories
}
