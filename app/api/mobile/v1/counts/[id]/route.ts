import { requirePermission } from '@/lib/auth/server'
import { mobileRoute } from '@/lib/mobile/route'
import { loadCountDetail } from '@/lib/mobile/stock-counts'

export const dynamic = 'force-dynamic'

/** GET /counts/:id: one count's lines, without what the IMS expects. */
export const GET = mobileRoute<{ id: string }>({}, async (_req, _ctx, { id }) => {
  await requirePermission('stock_control.adjust')
  return loadCountDetail(id)
})
