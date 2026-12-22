import packageJson from '@/package.json'
import { getGoodsInTargets } from '@/app/actions/goods-in'
import { db } from '@/lib/db'
import { hasPermission } from '@/lib/permissions'
import { getGoodsInWarehouse } from '@/lib/domain/inventory/goods-in-warehouse'
import { mobileRoute } from '@/lib/mobile/route'
import type { Meta } from '@/lib/mobile/dto'

export const dynamic = 'force-dynamic'

export const GET = mobileRoute({}, async (_req, ctx): Promise<Meta> => {
  const [goodsIn, moveTargets, scrapReasons] = await Promise.all([
    getGoodsInWarehouse(),
    hasPermission(ctx.session.user.role, 'stock_control') ? getGoodsInTargets() : Promise.resolve([]),
    db.adjustmentReason.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] }),
  ])
  return {
    apiVersion: 1,
    serverVersion: packageJson.version,
    device: { id: ctx.deviceId, name: ctx.deviceName },
    operator: ctx.operator,
    pinRequired: ctx.requirePin,
    goodsInWarehouseId: goodsIn?.id ?? null,
    moveTargets,
    scrapReasons,
  }
})
