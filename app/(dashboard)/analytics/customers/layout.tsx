import { reportLoadingLayout } from '@/components/loading/report-loading-layout'
import { requireRole } from '@/lib/auth/server'

export default reportLoadingLayout(() => requireRole('ADMIN', 'MANAGER', 'FINANCE'))
