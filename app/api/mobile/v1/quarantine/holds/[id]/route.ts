import { requirePermission } from '@/lib/auth/server'
import { endHold } from '@/lib/mobile/quarantine'
import { mobileRoute } from '@/lib/mobile/route'

export const dynamic = 'force-dynamic'

/** DELETE /quarantine/holds/:id: end a hold. 204 also when it is already ended or unknown. */
export const DELETE = mobileRoute<{ id: string }>({}, async (_req, _ctx, { id }) => {
  const session = await requirePermission('stock_control.adjust')
  await endHold(id, session.user.id)
})
