import { reportLoadingLayout } from '@/components/loading/report-loading-layout'
import { requirePurchasingAnalyticsAccess } from '@/lib/security/purchasing-analytics-page-access'

export default reportLoadingLayout(requirePurchasingAnalyticsAccess)
