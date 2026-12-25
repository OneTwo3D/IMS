import { requirePermission } from '@/lib/auth/server'
import { loadQuarantine } from '@/lib/mobile/quarantine'
import { mobileRoute } from '@/lib/mobile/route'

export const dynamic = 'force-dynamic'

/** GET /quarantine: what is in the quarantine warehouse, oldest first, with the open holds. */
export const GET = mobileRoute({}, async () => {
  await requirePermission('stock_control')
  return loadQuarantine()
})
