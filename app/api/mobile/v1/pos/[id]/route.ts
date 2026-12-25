import { requirePermission } from '@/lib/auth/server'
import { MobileApiError, mobileRoute } from '@/lib/mobile/route'
import { EXTERNAL_WMS_PO_REFUSAL, externalWmsWarehouseIds, loadPoForReceipt } from '@/lib/mobile/dto'

export const dynamic = 'force-dynamic'

export const GET = mobileRoute<{ id: string }>({}, async (_req, _ctx, { id }) => {
  await requirePermission('purchasing')
  const found = await loadPoForReceipt(id)
  if (!found) throw new MobileApiError(404, 'not_found', 'Purchase order not found.')
  if (!found.po) throw new MobileApiError(422, 'refused', 'This purchase order has no destination warehouse. Set one in the IMS first.')
  if ((await externalWmsWarehouseIds()).includes(found.po.destinationWarehouseId)) throw new MobileApiError(422, 'refused', EXTERNAL_WMS_PO_REFUSAL)
  return found.po
})
