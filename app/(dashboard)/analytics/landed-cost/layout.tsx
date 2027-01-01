import { reportLoadingLayout } from '@/components/loading/report-loading-layout'
import { requireInventoryCostingReportAccess } from '@/lib/security/inventory-costing-access'

export default reportLoadingLayout(requireInventoryCostingReportAccess)
