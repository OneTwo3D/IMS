/** The warning for an IOSS order with no usable shop IOSS number, written once per order by whatever made it: the shop import or a webshop checkout. */
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'

export const SHOP_IOSS_NUMBER_MISSING_ACTION = 'shop_ioss_number_missing'

export async function warnShopIossNumberMissing(orderId: string): Promise<void> {
  const already = await db.activityLog.findFirst({ where: { entityType: 'SALES_ORDER', entityId: orderId, action: SHOP_IOSS_NUMBER_MISSING_ACTION }, select: { id: true } })
  if (already) return
  await logActivity({
    entityType: 'SALES_ORDER',
    entityId: orderId,
    action: SHOP_IOSS_NUMBER_MISSING_ACTION,
    tag: 'sync',
    level: 'WARNING',
    description: 'This order is under the IOSS scheme but the shop IOSS number is not set (or is not in the form IM plus ten digits), so no IOSS number is stored and none will be sent to the warehouse. Set the shop IOSS number in the integration settings.',
    resolveUser: false,
  })
}
