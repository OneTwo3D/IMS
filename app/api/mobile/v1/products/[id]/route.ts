import { requirePermission } from '@/lib/auth/server'
import { MobileApiError, mobileRoute } from '@/lib/mobile/route'
import { loadProductCards } from '@/lib/mobile/dto'

export const dynamic = 'force-dynamic'

export const GET = mobileRoute<{ id: string }>({}, async (_req, _ctx, { id }) => {
  await requirePermission('inventory')
  const [card] = await loadProductCards([id])
  if (!card) throw new MobileApiError(404, 'not_found', 'Product not found.')
  return card
})
