import { requirePermission } from '@/lib/auth/server'
import { findProductsByScan } from '@/lib/products/scan-code'
import { MobileApiError, mobileRoute } from '@/lib/mobile/route'
import { loadProductCards } from '@/lib/mobile/dto'

export const dynamic = 'force-dynamic'

export const GET = mobileRoute({}, async (req) => {
  await requirePermission('inventory')
  const code = new URL(req.url).searchParams.get('code')
  if (!code || code.length > 200) throw new MobileApiError(400, 'invalid', 'Give the scanned code as ?code=.')
  const { matchedBy, productIds } = await findProductsByScan(code)
  return { matchedBy, matches: await loadProductCards(productIds) }
})
