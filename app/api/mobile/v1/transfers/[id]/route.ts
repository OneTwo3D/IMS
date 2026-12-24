import { requirePermission } from '@/lib/auth/server'
import { mobileRoute } from '@/lib/mobile/route'
import { loadTransferForReceipt } from '@/lib/mobile/transfers'

export const dynamic = 'force-dynamic'

export const GET = mobileRoute<{ id: string }>({}, async (_req, _ctx, { id }) => {
  await requirePermission('stock_control.transfer')
  return loadTransferForReceipt(id)
})
