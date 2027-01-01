import { reportLoadingLayout } from '@/components/loading/report-loading-layout'
import { requireManufacturingAnalyticsAccess } from '@/lib/security/manufacturing-analytics-page-access'

export default reportLoadingLayout(requireManufacturingAnalyticsAccess)
