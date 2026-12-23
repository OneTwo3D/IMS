import { requirePermission } from '@/lib/auth/server'
import { loadParcel } from '@/lib/mobile/parcel'
import { mobileRoute } from '@/lib/mobile/route'

export const dynamic = 'force-dynamic'

/** GET /parcel: what is packed for the 3PL, what is left in Restock, and the parcels sent. */
export const GET = mobileRoute({}, async () => {
  await requirePermission('stock_control.transfer')
  return loadParcel()
})
