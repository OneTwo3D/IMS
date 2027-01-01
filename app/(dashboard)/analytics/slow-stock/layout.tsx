import { reportLoadingLayout } from '@/components/loading/report-loading-layout'
import { requireStockPositionReportAccess } from '@/lib/security/stock-position-access'

export default reportLoadingLayout(requireStockPositionReportAccess)
