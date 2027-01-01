import { reportLoadingLayout } from '@/components/loading/report-loading-layout'
import { requireInventoryLedgerReportAccess } from '@/lib/security/inventory-ledger-access'

export default reportLoadingLayout(requireInventoryLedgerReportAccess)
