import type { Metadata } from 'next'
import { getExceptionInboxData } from '@/app/actions/sync-exceptions'
import { listGiftCardLinesToResolve } from '@/app/actions/gift-card-line-resolution'
import { listRefundDeleteTasks, listScannedReturnTasks, listWmsOperatorTasks } from '@/app/actions/wms-operator-tasks'
import { listShopRefundTasks } from '@/app/actions/shop-refund-tasks'
import { listWcOrderDivergences } from '@/app/actions/wc-order-divergences'
import { getSession } from '@/lib/auth/server'
import { listWcDeletedOrderHolds } from '@/app/actions/wc-dirty-order-deleted'
import { WcDeletedOrderHoldsSection } from './wc-deleted-order-holds-section'
import { ExceptionsClient } from './exceptions-client'
import { InboxIndex } from './inbox-index'
import { narrowExceptionPage } from './narrow-page'
import { parseInboxFilters } from '@/lib/domain/sync/exception-filter'
import { GiftCardLinesSection } from './gift-card-lines-section'
import { WmsOperatorTasksSection } from './wms-operator-tasks-section'
import { ShopRefundTasksSection } from './shop-refund-tasks-section'
import { RefundDeleteTasksSection } from './refund-delete-tasks-section'
import { ScannedReturnTasksSection } from './scanned-return-tasks-section'
import { listRefusedActions } from '@/app/actions/refused-actions'
import { RefusedActionsSection } from './refused-actions-section'
import { WcOrderDivergencesSection } from './wc-order-divergences-section'
import { getNightlyCheckView } from '@/app/actions/nightly-check'
import { NightlyCheckSection } from './nightly-check-section'

export const metadata: Metadata = {
  title: 'Sync Exceptions',
}

export const dynamic = 'force-dynamic'

export default async function SyncExceptionsPage({ searchParams }: { searchParams: Promise<{ gcPage?: string; wqPage?: string; srPage?: string; rdPage?: string; srtPage?: string; type?: string; connector?: string; q?: string }> }) {
  const params = await searchParams
  const { gcPage, wqPage, srPage, rdPage, srtPage } = params
  const [inbox, giftCards, operatorTasks, shopRefunds, refusedActions, divergences, refundDeletes, deletedHolds, session, scannedReturns, nightlyCheck] = await Promise.all([
    getExceptionInboxData(),
    listGiftCardLinesToResolve(Number.parseInt(gcPage ?? '0', 10) || 0),
    listWmsOperatorTasks(Number.parseInt(wqPage ?? '0', 10) || 0),
    listShopRefundTasks(Number.parseInt(srPage ?? '0', 10) || 0),
    listRefusedActions(),
    listWcOrderDivergences(),
    listRefundDeleteTasks(Number.parseInt(rdPage ?? '0', 10) || 0),
    listWcDeletedOrderHolds(),
    getSession(),
    listScannedReturnTasks(Number.parseInt(srtPage ?? '0', 10) || 0),
    getNightlyCheckView(),
  ])
  const view = narrowExceptionPage(parseInboxFilters(params), {
    inbox, giftCards, operatorTasks, shopRefunds, refusedActions, divergences, refundDeletes, deletedHolds, scannedReturns, nightlyCheck,
  })
  const { filters, shown } = view
  const { data, giftCardPage, operatorTaskPage, shopRefundPage, refusedActionPage, divergencePage, refundDeletePage, deletedHoldPage, scannedReturnPage } = view
  return (
    <div className="space-y-4">
      <InboxIndex total={inbox.summary.total} entries={view.entries} connectors={view.connectors} filters={filters} matches={view.matches} />
      {shown('nightly-check') && <NightlyCheckSection view={nightlyCheck} />}
      {shown('refund-delete-tasks') && <RefundDeleteTasksSection data={refundDeletePage} />}
      {shown('shop-refund-tasks') && <ShopRefundTasksSection data={shopRefundPage} />}
      {shown('wms-operator-tasks') && <WmsOperatorTasksSection data={operatorTaskPage} />}
      {shown('scanned-return-tasks') && <ScannedReturnTasksSection data={scannedReturnPage} />}
      {shown('refused-actions') && <RefusedActionsSection data={refusedActionPage} />}
      {shown('wc-deleted-order-holds') && <WcDeletedOrderHoldsSection data={deletedHoldPage} isAdmin={session?.user?.role === 'ADMIN'} />}
      {shown('wc-order-divergences') && <WcOrderDivergencesSection data={divergencePage} />}
      {shown('gift-card-lines') && <GiftCardLinesSection data={giftCardPage} />}
      <ExceptionsClient data={data} filtered={view.filtered} hiddenSections={view.hiddenSections} />
    </div>
  )
}
