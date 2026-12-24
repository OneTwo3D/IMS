import { requirePermission } from '@/lib/auth/server'
import { MobileApiError, mobileRoute } from '@/lib/mobile/route'
import { loadSupplierReturnSources } from '@/lib/mobile/supplier-returns'

export const dynamic = 'force-dynamic'

/** GET /supplier-returns/sources?productId=&warehouseId=: the order lines this product can be returned from, out of this warehouse. */
export const GET = mobileRoute({}, async (req) => {
  await requirePermission('purchasing.receive')
  const query = new URL(req.url).searchParams
  const [productId, warehouseId] = [query.get('productId'), query.get('warehouseId')]
  if (!productId || !warehouseId || productId.length > 64 || warehouseId.length > 64) {
    throw new MobileApiError(400, 'invalid', 'productId and warehouseId are required.')
  }
  return { items: await loadSupplierReturnSources(productId, warehouseId) }
})
