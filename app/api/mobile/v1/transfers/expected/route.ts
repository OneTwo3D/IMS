import { requirePermission } from '@/lib/auth/server'
import { mobileRoute } from '@/lib/mobile/route'
import { loadExpectedTransfers } from '@/lib/mobile/transfers'

export const dynamic = 'force-dynamic'

/** GET /transfers/expected: transfers on their way into a warehouse the IMS runs itself. */
export const GET = mobileRoute({}, async () => {
  await requirePermission('stock_control.transfer')
  return { items: await loadExpectedTransfers() }
})
