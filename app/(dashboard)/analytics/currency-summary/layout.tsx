import { reportLoadingLayout } from '@/components/loading/report-loading-layout'
import { requireFinanceAnalyticsAccess } from '@/lib/security/finance-analytics-page-access'

export default reportLoadingLayout(requireFinanceAnalyticsAccess)
