import { requirePermission } from '@/lib/auth/server'
import { mobileRoute } from '@/lib/mobile/route'
import { loadIncompleteLines } from '@/lib/mobile/short-lines'

export const dynamic = 'force-dynamic'

/** GET /pos/incomplete: what is still outstanding on partly received orders into a warehouse the IMS runs itself. */
export const GET = mobileRoute({}, async () => {
  await requirePermission('purchasing')
  return { items: await loadIncompleteLines() }
})
