/** Applies the inbox filters to everything the page loaded, and builds the contents list from the same loads. Display only. */
import type { ExceptionInboxData } from '@/app/actions/sync-exceptions'
import type { GiftCardLinePage } from '@/app/actions/gift-card-line-resolution'
import type { NightlyCheckView } from '@/app/actions/nightly-check'
import type { RefusedActionPage } from '@/app/actions/refused-actions'
import type { ShopRefundTaskPage } from '@/app/actions/shop-refund-tasks'
import type { WcOrderDivergencePage } from '@/app/actions/wc-order-divergences'
import type { WcDeletedOrderHoldPage } from '@/app/actions/wc-dirty-order-deleted'
import type { RefundDeleteTaskPage, WmsOperatorTaskPage } from '@/app/actions/wms-operator-tasks'
import { exceptionSection, EXCEPTION_SECTIONS, type ExceptionSectionId } from '@/lib/domain/sync/exception-sections'
import { filterSectionRows, inboxFiltersActive, rowConnectors, sectionTypeShown, type InboxFilters } from '@/lib/domain/sync/exception-filter'
import { recordKey } from '@/lib/domain/sync/record-links'
import type { InboxIndexEntry } from './inbox-index'

/** The inbox's row lists and the section each one is shown in. */
const INBOX_LISTS = [
  ['wms-push-blocked', 'wmsPushDeadLetters'],
  ['outbox-failures', 'outboxFailures'],
  ['held-unknown-asn', 'heldUnknownAsnEvents'],
  ['inbound-events', 'deadReceiptEvents'],
  ['refund-parks', 'refundSyncParks'],
  ['open-fee-repayments', 'openFeeRepayments'],
  ['credit-note-duplicate-holds', 'creditNoteDuplicateHolds'],
  ['dispatch-dead-letters', 'stuckDispatches'],
  ['connector-failures', 'systemicFailures'],
  ['unreadable-records', 'unresolvedDrift'],
  ['reconcile-drift', 'orderReconcileDrift'],
  ['total-mismatches', 'pennyMismatches'],
  ['follow-ups', 'accountingFollowUpObligations'],
  ['posting-refusals', 'accountingPostingRefusals'],
  ['resolved-refusals', 'accountingPostingRefusalsResolved'],
  ['product-conflicts', 'productStructureConflicts'],
  ['wc-order-edits', 'wcOrderEdits'],
  ['hand-linked', 'wcHandLinkedStatusChanges'],
  ['completion-refusals', 'wcCompletionRefusals'],
  ['double-postage', 'doublePostageFlags'],
  ['blocked-imports', 'blockedWcOrders'],
] as const satisfies ReadonlyArray<readonly [ExceptionSectionId, keyof ExceptionInboxData]>

type Loaded = {
  inbox: ExceptionInboxData
  giftCards: GiftCardLinePage
  operatorTasks: WmsOperatorTaskPage
  shopRefunds: ShopRefundTaskPage
  refusedActions: RefusedActionPage
  divergences: WcOrderDivergencePage
  refundDeletes: RefundDeleteTaskPage
  deletedHolds: WcDeletedOrderHoldPage
  scannedReturns: RefundDeleteTaskPage
  nightlyCheck: NightlyCheckView | null
}

export function narrowExceptionPage(filters: InboxFilters, loaded: Loaded) {
  const { inbox } = loaded
  const filtered = inboxFiltersActive(filters)
  const connectors = new Set<string>()
  const visible = new Map<ExceptionSectionId, number>()
  let matches = 0

  function narrow<T extends object>(id: ExceptionSectionId, rows: T[]): T[] {
    for (const row of rows) for (const connector of rowConnectors(id, row)) connectors.add(connector)
    const kept = filterSectionRows(id, rows, filters, (row) => {
      const { referenceType, referenceId, reference } = row as { referenceType?: string; referenceId?: string; reference?: { type: string; id: string } | string | null }
      const ref = referenceType && referenceId ? { type: referenceType, id: referenceId } : typeof reference === 'object' ? reference : null
      return ref ? inbox.recordLinks?.[recordKey(ref.type, ref.id)]?.label : null
    })
    visible.set(id, kept.length)
    if (filtered) matches += kept.length
    return kept
  }
  function page<P extends { rows: object[] }>(id: ExceptionSectionId, value: P): P {
    return { ...value, rows: narrow(id, value.rows as object[]) } as P
  }

  const data: ExceptionInboxData = { ...inbox }
  for (const [id, key] of INBOX_LISTS) (data as Record<string, unknown>)[key] = narrow(id, inbox[key] as object[])

  const giftCardPage = page('gift-card-lines', loaded.giftCards)
  const operatorTaskPage = page('wms-operator-tasks', loaded.operatorTasks)
  const shopRefundPage = page('shop-refund-tasks', loaded.shopRefunds)
  const refusedActionPage = page('refused-actions', loaded.refusedActions)
  const divergencePage = page('wc-order-divergences', loaded.divergences)
  const refundDeletePage = page('refund-delete-tasks', loaded.refundDeletes)
  const deletedHoldPage = page('wc-deleted-order-holds', loaded.deletedHolds)
  const scannedReturnPage = page('scanned-return-tasks', loaded.scannedReturns)

  // Sections that are not a list of rows: only the type filter hides them, so that a search cannot put a held maintenance window out of sight.
  const rowless: ExceptionSectionId[] = ['nightly-check', 'maintenance', 'hand-post-claims']
  // A search or connector filter looks only at the loaded page, so a section with more pages stays, with its page links.
  const morePages = new Set<ExceptionSectionId>(
    ([
      ['gift-card-lines', loaded.giftCards],
      ['wms-operator-tasks', loaded.operatorTasks],
      ['shop-refund-tasks', loaded.shopRefunds],
      ['refund-delete-tasks', loaded.refundDeletes],
      ['scanned-return-tasks', loaded.scannedReturns],
    ] as const).filter(([, p]) => p.total > p.pageSize).map(([id]) => id),
  )
  const shown = (id: ExceptionSectionId): boolean =>
    rowless.includes(id) ? sectionTypeShown(filters, id) : !filtered || (visible.get(id) ?? 0) > 0 || (morePages.has(id) && sectionTypeShown(filters, id))

  // The contents list: what each section holds in full, whatever the filters.
  const pageTotals: Partial<Record<ExceptionSectionId, number>> = {
    'refund-delete-tasks': loaded.refundDeletes.total,
    'shop-refund-tasks': loaded.shopRefunds.total,
    'wms-operator-tasks': loaded.operatorTasks.total,
    'scanned-return-tasks': loaded.scannedReturns.total,
  }
  const entries: InboxIndexEntry[] = []
  for (const { id } of EXCEPTION_SECTIONS) {
    const { countKey } = exceptionSection(id)
    const entry = (count: number | null, note?: string) => entries.push({ id, count, note, shown: shown(id) })
    if (id === 'refused-actions') {
      const counted = inbox.summary.refusedActionsOpen
      const low = loaded.refusedActions.total - counted
      if (loaded.refusedActions.total > 0) entry(counted, low > 0 ? `(and ${low} low impact, not counted)` : undefined)
    } else if (id === 'nightly-check') {
      const result = loaded.nightlyCheck?.result
      if (result && result.comparisons.length + result.problemCount + result.warnings.length + result.notChecked.length + result.failed.length > 0) entry(null)
    } else if (id === 'hand-post-claims') {
      if (inbox.summary.accountingHandPostClaims > 0) entry(inbox.summary.accountingHandPostClaims, '(not counted again)')
    } else if (id === 'resolved-refusals') {
      if (inbox.accountingPostingRefusalsResolved.length > 0) entry(null)
    } else {
      const count = pageTotals[id] ?? (countKey ? inbox.summary[countKey] : 0)
      if (count > 0) entry(count)
    }
  }

  return {
    filters,
    filtered,
    shown,
    hiddenSections: rowless.filter((id) => !sectionTypeShown(filters, id)),
    entries,
    matches,
    connectors: [...connectors],
    data,
    giftCardPage,
    operatorTaskPage,
    shopRefundPage,
    refusedActionPage,
    divergencePage,
    refundDeletePage,
    deletedHoldPage,
    scannedReturnPage,
  }
}
