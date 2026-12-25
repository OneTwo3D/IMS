import { requirePermission } from '@/lib/auth/server'
import { mobileRoute } from '@/lib/mobile/route'
import { loadExpectedPos } from '@/lib/mobile/dto'

export const dynamic = 'force-dynamic'

export const GET = mobileRoute({}, async () => {
  await requirePermission('purchasing')
  return { items: await loadExpectedPos() }
})
