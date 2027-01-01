import { reportLoadingLayout } from '@/components/loading/report-loading-layout'
import { requireOverviewAnalyticsAccess } from '@/lib/security/overview-analytics-page-access'

export default reportLoadingLayout(requireOverviewAnalyticsAccess)
