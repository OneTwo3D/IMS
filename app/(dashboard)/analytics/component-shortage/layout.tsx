import { reportLoadingLayout } from '@/components/loading/report-loading-layout'
import { requireReplenishmentReportAccess } from '@/lib/security/replenishment-report-page-access'

export default reportLoadingLayout(requireReplenishmentReportAccess)
