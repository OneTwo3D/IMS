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
import { GiftCardLinesSection } from './gift-card-lines-section'
import { WmsOperatorTasksSection } from './wms-operator-tasks-section'
import { ShopRefundTasksSection } from './shop-refund-tasks-section'
import { RefundDeleteTasksSection } from './refund-delete-tasks-section'
import { ScannedReturnTasksSection } from './scanned-return-tasks-section'
import { listRefusedActions } from '@/app/actions/refused-actions'
import { RefusedActionsSection } from './refused-actions-section'
import { WcOrderDivergencesSection } from './wc-order-divergences-section'
import { listCartCheckoutsNeedingAttention } from '@/app/actions/cart-checkouts'
import { CartCheckoutsSection } from './cart-checkouts-section'
import { getNightlyCheckView } from '@/app/actions/nightly-check'
import { NightlyCheckSection } from './nightly-check-section'

export const metadata: Metadata = {
  title: 'Sync Exceptions',
}

export const dynamic = 'force-dynamic'

export default async function SyncExceptionsPage({ searchParams }: { searchParams: Promise<{ gcPage?: string; wqPage?: string; srPage?: string; rdPage?: string; srtPage?: string; ccPage?: string }> }) {
  const { gcPage, wqPage, srPage, rdPage, srtPage, ccPage } = await searchParams
  const [data, giftCardPage, operatorTaskPage, shopRefundPage, refusedActionPage, divergencePage, refundDeletePage, deletedHoldPage, session, scannedReturnPage, cartCheckoutPage, nightlyCheck] = await Promise.all([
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
    listCartCheckoutsNeedingAttention(Number.parseInt(ccPage ?? '0', 10) || 0),
    getNightlyCheckView(),
  ])
  return (
    <div className="space-y-4">
      <NightlyCheckSection view={nightlyCheck} />
      <CartCheckoutsSection data={cartCheckoutPage} />
      <RefundDeleteTasksSection data={refundDeletePage} />
      <ShopRefundTasksSection data={shopRefundPage} />
      <WmsOperatorTasksSection data={operatorTaskPage} />
      <ScannedReturnTasksSection data={scannedReturnPage} />
      <RefusedActionsSection data={refusedActionPage} />
      <WcDeletedOrderHoldsSection data={deletedHoldPage} isAdmin={session?.user?.role === 'ADMIN'} />
      <WcOrderDivergencesSection data={divergencePage} />
      <GiftCardLinesSection data={giftCardPage} />
      <ExceptionsClient data={data} />
    </div>
  )
}
