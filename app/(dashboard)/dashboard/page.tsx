import type { Metadata } from 'next'
import { getDashboardData } from '@/app/actions/dashboard'
import { redirect } from 'next/navigation'
import { auth } from '@/lib/auth'
import { SUPPLIER_HOME_PATH } from '@/lib/auth/role-home'
import { shouldShowOnboardingBanner } from '@/app/actions/onboarding'
import { getDashboardWorkRows, getNeedsAttentionView } from '@/app/actions/needs-attention'
import { dashboardSelectionQuery, parseDashboardSelection } from '@/lib/domain/dashboard/selection-url'
import { OPEN_SALES_STATUSES, salesListHref } from '@/lib/domain/needs-attention/work-items'
import { INCOMING_PO_STATUSES } from '@/lib/domain/inventory/po-status-sets'
import { EMPTY_ORDER_LIST_URL_STATE, orderListHref } from '@/lib/domain/lists/order-list-url'
import { hasPermission } from '@/lib/permissions'
import { getReturnCaseSummary } from '@/app/actions/return-cases'
import { getStartHereChecklist } from '@/lib/domain/dashboard/start-here-facts'
import { DashboardClient } from './dashboard-client'

export const metadata: Metadata = { title: 'Dashboard' }

type SearchParams = { period?: string; compare?: string; from?: string; to?: string }

export default async function Page({ searchParams }: { searchParams: Promise<SearchParams> }) {
  // A supplier has no dashboard permission; getDashboardData would throw and the
  // error boundary would show "Something went wrong". Send it to its own portal.
  const session = await auth()
  if (session?.user?.role === 'SUPPLIER') redirect(SUPPLIER_HOME_PATH)

  const selection = parseDashboardSelection(await searchParams)
  const dashboardData = await getDashboardData(selection.period, selection.compare, selection.from, selection.to)
  const role = session?.user?.role ?? ''
  const tileLinks = {
    openOrders: hasPermission(role, 'sales') ? salesListHref(OPEN_SALES_STATUSES) : undefined,
    openPurchaseOrders: hasPermission(role, 'purchasing')
      ? orderListHref('/purchase-orders', { ...EMPTY_ORDER_LIST_URL_STATE, statuses: [...INCOMING_PO_STATUSES] })
      : undefined,
  }

  const { kpi, chartData, topProducts, topProductsUnattributed, recentOrders, incomingPOs, periodLabel, compLabel, costFiguresVisible } = dashboardData

  // Show onboarding banner only for admins who haven't completed or dismissed it
  let showOnboardingBanner = false
  if (session?.user?.role === 'ADMIN') {
    showOnboardingBanner = await shouldShowOnboardingBanner()
  }

  // A failed count read must not take the dashboard down: the card is an aid, the KPIs are the page.
  const needsAttention = await getNeedsAttentionView().catch((error) => {
    console.error('[dashboard] needs-attention counts unavailable:', error)
    return null
  })

  const workRows = await getDashboardWorkRows().catch((error) => {
    console.error('[dashboard] work queue counts unavailable:', error)
    return null
  })

  const returnCases = await getReturnCaseSummary().catch((error) => {
    console.error('[dashboard] return case counts unavailable:', error)
    return null
  })

  // If it cannot be read, the ordinary dashboard is shown.
  const startHere = await getStartHereChecklist(role).catch((error) => {
    console.error('[dashboard] start-here checklist unavailable:', error)
    return null
  })

  return (
    <DashboardClient
      kpi={kpi}
      chartData={chartData}
      topProducts={topProducts}
      topProductsUnattributed={topProductsUnattributed}
      recentOrders={recentOrders}
      incomingPOs={incomingPOs}
      periodLabel={periodLabel}
      compLabel={compLabel}
      costFiguresVisible={costFiguresVisible}
      initialPeriod={selection.period}
      initialCompare={selection.compare}
      initialFrom={selection.from}
      initialTo={selection.to}
      key={dashboardSelectionQuery(selection)}
      tileLinks={tileLinks}
      workRows={workRows}
      showOnboardingBanner={showOnboardingBanner}
      needsAttention={needsAttention}
      returnCases={returnCases}
      startHere={startHere}
    />
  )
}
