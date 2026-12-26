import packageJson from '@/package.json'
import { getGoodsInTargets } from '@/app/actions/goods-in'
import { db } from '@/lib/db'
import { SCRAP_REASON_WHERE } from '@/lib/domain/inventory/adjustment-reason-direction'
import { hasPermission } from '@/lib/permissions'
import { getGoodsInWarehouse } from '@/lib/domain/inventory/goods-in-warehouse'
import { getScannedReturnSetup } from '@/lib/domain/inventory/scanned-return-setup'
import { findLatestScannerApp } from '@/lib/mobile/app-download'
import { mobileRoute } from '@/lib/mobile/route'
import { countWarehouses } from '@/lib/mobile/stock-counts'
import { findQuarantineWarehouse } from '@/lib/mobile/quarantine'
import { findParcelRoute } from '@/lib/mobile/parcel'
import { loadActiveSupplierReturnReasons } from '@/lib/mobile/supplier-returns'
import { shortResolutionsFor } from '@/lib/mobile/short-lines'
import type { Meta } from '@/lib/mobile/dto'
import { isPushAvailable } from '@/lib/mobile/push/settings'

export const dynamic = 'force-dynamic'

export const GET = mobileRoute({}, async (_req, ctx): Promise<Meta> => {
  const mayAdjust = hasPermission(ctx.session.user.role, 'stock_control.adjust')
  const mayTransfer = hasPermission(ctx.session.user.role, 'stock_control.transfer')
  const [goodsIn, moveTargets, scrapReasons, stockWarehouses, adjustReasons, push, quarantine, returnSetup, returnReasons, parcel, app, supplierReturnReasons, shortResolutions] = await Promise.all([
    getGoodsInWarehouse(),
    hasPermission(ctx.session.user.role, 'stock_control') ? getGoodsInTargets() : Promise.resolve([]),
    db.adjustmentReason.findMany({ where: SCRAP_REASON_WHERE, select: { id: true, name: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] }),
    mayAdjust ? countWarehouses() : Promise.resolve([]),
    mayAdjust
      ? db.adjustmentReason.findMany({ where: { active: true }, select: { id: true, name: true, direction: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] })
      : Promise.resolve([]),
    isPushAvailable(),
    findQuarantineWarehouse(),
    getScannedReturnSetup(),
    db.returnReason.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] }),
    mayTransfer ? findParcelRoute() : Promise.resolve(null),
    findLatestScannerApp(),
    hasPermission(ctx.session.user.role, 'purchasing.receive') ? loadActiveSupplierReturnReasons() : Promise.resolve([]),
    shortResolutionsFor(ctx.session.user.role),
  ])
  return {
    apiVersion: 1,
    serverVersion: packageJson.version,
    app: app ? { version: app.version, size: app.size } : null,
    device: { id: ctx.deviceId, name: ctx.deviceName },
    operator: ctx.operator,
    pinRequired: ctx.requirePin,
    goodsInWarehouseId: goodsIn?.id ?? null,
    moveTargets,
    scrapReasons,
    stockCounts: true,
    transfers: mayTransfer,
    shortResolutions,
    shortClosing: ctx.requirePin,
    supplierReturnOutcomes: supplierReturnReasons.length > 0 ? ['CREDIT', 'REPLACEMENT'] : [],
    supplierReturnReasons,
    parcel: parcel ? { from: parcel.from, to: parcel.to } : null,
    push,
    quarantine,
    returns: returnSetup.ok,
    returnReasons,
    stockWarehouses,
    adjustReasons: adjustReasons.map((r) => ({ id: r.id, name: r.name, effect: r.direction })),
  }
})
