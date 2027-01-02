import { NextRequest, NextResponse } from 'next/server'
import { requireApiAuth } from '@/lib/auth/server'
import { csvBufferedStreamResponseFor } from '@/lib/csv'
import { db } from '@/lib/db'
import {
  getInventoryLedgerExportRowCount,
  getStockAdjustmentReport,
  getStockCountReport,
  getStockMovementLedgerReport,
  getStockTransferReport,
  type InventoryLedgerExportReportType,
  type InventoryLedgerFilters,
  STOCK_ADJUSTMENT_VALUE_LABELS,
} from '@/lib/domain/inventory/inventory-ledger-reports'
import { inventoryLedgerApiAccessDenied } from '@/lib/security/inventory-ledger-access'
import { canViewStockValue } from '@/lib/security/stock-position-policy'

const INVENTORY_LEDGER_CSV_ROW_LIMIT = 100000
export const STOCK_MOVEMENT_LEDGER_CSV_HEADERS = ['createdAt', 'type', 'sku', 'mpn', 'productName', 'stockUnit', 'warehouseCode', 'warehouseName', 'qty', 'signedQty', 'unitCostBase', 'totalValueBase', 'signedValueBase', 'referenceType', 'referenceId', 'note']

type InventoryLedgerExportDeps = {
  requireApiAuth: typeof requireApiAuth
  accessDenied: typeof inventoryLedgerApiAccessDenied
  getInventoryLedgerExportRowCount: typeof getInventoryLedgerExportRowCount
  getStockMovementLedgerReport: typeof getStockMovementLedgerReport
  getStockAdjustmentReport: typeof getStockAdjustmentReport
  getStockTransferReport: typeof getStockTransferReport
  getStockCountReport: typeof getStockCountReport
  loadMpnByProductId: typeof loadMpnByProductId
}

async function loadMpnByProductId(productIds: Array<string | null | undefined>): Promise<Map<string, string>> {
  const ids = Array.from(new Set(productIds.filter((id): id is string => Boolean(id))))
  if (ids.length === 0) return new Map()
  const products = await db.product.findMany({
    where: { id: { in: ids } },
    select: { id: true, mpn: true },
  })
  return new Map(products.map((product) => [product.id, product.mpn ?? '']))
}

function one(req: NextRequest, key: string): string | undefined {
  return req.nextUrl.searchParams.get(key) ?? undefined
}

// Value, unit cost and write-off value columns are cost figures: dropped (and minValue ignored) for roles without inventory.prices.
const LEDGER_COST_COLUMNS = new Set(['unitCostBase', 'totalValueBase', 'signedValueBase', 'movementValueBase', 'linkedAdjustmentValueBase', STOCK_ADJUSTMENT_VALUE_LABELS.writeOff, STOCK_ADJUSTMENT_VALUE_LABELS.increase])
function columnsFor(columns: string[], includeCost: boolean): string[] {
  return includeCost ? columns : columns.filter((column) => !LEDGER_COST_COLUMNS.has(column))
}

function filtersFromRequest(req: NextRequest, includeCost: boolean): InventoryLedgerFilters {
  return {
    includeCost,
    dateFrom: one(req, 'dateFrom') ?? one(req, 'from'),
    dateTo: one(req, 'dateTo') ?? one(req, 'to'),
    warehouseId: one(req, 'warehouseId'),
    product: one(req, 'product'),
    type: one(req, 'type') as InventoryLedgerFilters['type'],
    status: one(req, 'status'),
    reference: one(req, 'reference'),
    minValue: one(req, 'minValue'),
  }
}

const defaultInventoryLedgerExportDeps: InventoryLedgerExportDeps = {
  requireApiAuth,
  accessDenied: inventoryLedgerApiAccessDenied,
  getInventoryLedgerExportRowCount,
  getStockMovementLedgerReport,
  getStockAdjustmentReport,
  getStockTransferReport,
  getStockCountReport,
  loadMpnByProductId,
}

export async function getInventoryLedgerExportResponse(
  req: NextRequest,
  deps: Partial<InventoryLedgerExportDeps> = {},
) {
  const resolvedDeps = { ...defaultInventoryLedgerExportDeps, ...deps }
  const session = await resolvedDeps.requireApiAuth()
  if (session instanceof NextResponse) return session
  const denied = resolvedDeps.accessDenied(session)
  if (denied) return denied

  const type = req.nextUrl.searchParams.get('report') ?? 'stock-movements'
  const date = new Date().toISOString().slice(0, 10)
  const includeCost = canViewStockValue(session.user.role)
  const filters = filtersFromRequest(req, includeCost)

  if (!isInventoryLedgerExportReportType(type)) {
    return NextResponse.json({ error: 'Unknown inventory-ledger export type' }, { status: 400 })
  }
  const rowCount = await resolvedDeps.getInventoryLedgerExportRowCount(type, filters)
  if (rowCount > INVENTORY_LEDGER_CSV_ROW_LIMIT) {
    return NextResponse.json(
      { error: `Inventory ledger CSV exports are capped at ${INVENTORY_LEDGER_CSV_ROW_LIMIT.toLocaleString()} rows. Narrow the filters and retry.` },
      { status: 413 },
    )
  }

  switch (type) {
    case 'stock-movements': {
      const report = await resolvedDeps.getStockMovementLedgerReport(filters, { paginate: false })
      const mpnByProductId = await resolvedDeps.loadMpnByProductId(report.rows.map((row) => row.productId))
      const rows = report.rows.map((row) => ({
        createdAt: row.createdAt,
        type: row.type,
        sku: row.sku,
        mpn: mpnByProductId.get(row.productId) ?? '',
        productName: row.productName,
        stockUnit: row.stockUnit,
        warehouseCode: row.warehouseCode,
        warehouseName: row.warehouseName,
        qty: row.qty,
        signedQty: row.signedQty,
        ...(includeCost ? { unitCostBase: row.unitCostBase ?? '', totalValueBase: row.totalValueBase ?? '', signedValueBase: row.signedValueBase ?? '' } : {}),
        referenceType: row.referenceType ?? '',
        referenceId: row.referenceId ?? '',
        note: row.note ?? '',
      }))
      return csvBufferedStreamResponseFor(req, 
        rows,
        columnsFor(STOCK_MOVEMENT_LEDGER_CSV_HEADERS, includeCost),
        `stock-movements-${date}.csv`,
        { generatedAt: report.generatedAt, ...report.totals },
      )
    }

    case 'stock-adjustments': {
      const report = await resolvedDeps.getStockAdjustmentReport(filters, { paginate: false })
      const mpnByProductId = await resolvedDeps.loadMpnByProductId(report.rows.map((row) => row.productId))
      const rows = report.rows.map((row) => ({
        createdAt: row.createdAt,
        sku: row.sku,
        mpn: mpnByProductId.get(row.productId) ?? '',
        productName: row.productName,
        stockUnit: row.stockUnit,
        warehouseCode: row.warehouseCode,
        warehouseName: row.warehouseName,
        reasonName: row.reasonName,
        reasonMatched: row.reasonMatched,
        signedQty: row.signedQty,
        ...(includeCost ? {
          [STOCK_ADJUSTMENT_VALUE_LABELS.writeOff]: row.writeOffValueBase ?? '',
          [STOCK_ADJUSTMENT_VALUE_LABELS.increase]: row.increaseValueBase ?? '',
        } : {}),
        referenceType: row.referenceType ?? '',
        referenceId: row.referenceId ?? '',
        note: row.note ?? '',
      }))
      return csvBufferedStreamResponseFor(req, 
        rows,
        columnsFor(['createdAt', 'sku', 'mpn', 'productName', 'stockUnit', 'warehouseCode', 'warehouseName', 'reasonName', 'reasonMatched', 'signedQty', STOCK_ADJUSTMENT_VALUE_LABELS.writeOff, STOCK_ADJUSTMENT_VALUE_LABELS.increase, 'referenceType', 'referenceId', 'note'], includeCost),
        `stock-adjustments-${date}.csv`,
        { generatedAt: report.generatedAt },
      )
    }

    case 'transfers': {
      const report = await resolvedDeps.getStockTransferReport(filters, { paginate: false })
      const rows = report.rows.map((row) => ({
        reference: row.reference,
        status: row.status,
        fromWarehouseCode: row.fromWarehouseCode,
        fromWarehouseName: row.fromWarehouseName,
        toWarehouseCode: row.toWarehouseCode,
        toWarehouseName: row.toWarehouseName,
        dispatchedAt: row.dispatchedAt ?? '',
        completedAt: row.completedAt ?? '',
        daysInTransit: row.daysInTransit,
        overdue: row.overdue,
        requestedQty: row.requestedQty,
        receivedQty: row.receivedQty,
        driftQty: row.driftQty,
        movementOutQty: row.movementOutQty,
        movementInQty: row.movementInQty,
        ...(includeCost ? { movementValueBase: row.movementValueBase ?? '' } : {}),
      }))
      return csvBufferedStreamResponseFor(req, 
        rows,
        columnsFor(['reference', 'status', 'fromWarehouseCode', 'fromWarehouseName', 'toWarehouseCode', 'toWarehouseName', 'dispatchedAt', 'completedAt', 'daysInTransit', 'overdue', 'requestedQty', 'receivedQty', 'driftQty', 'movementOutQty', 'movementInQty', 'movementValueBase'], includeCost),
        `transfers-${date}.csv`,
        { generatedAt: report.generatedAt },
      )
    }

    case 'stock-counts': {
      const report = await resolvedDeps.getStockCountReport(filters, { paginate: false })
      const mpnByProductId = await resolvedDeps.loadMpnByProductId(report.rows.map((row) => row.productId))
      const rows = report.rows.map((row) => ({
        reference: row.reference,
        status: row.status,
        warehouseCode: row.warehouseCode,
        warehouseName: row.warehouseName,
        sku: row.sku,
        mpn: mpnByProductId.get(row.productId) ?? '',
        productId: row.productId,
        expectedQty: row.expectedQty,
        countedQty: row.countedQty ?? '',
        varianceQty: row.varianceQty,
        ...(includeCost ? { linkedAdjustmentValueBase: row.linkedAdjustmentValueBase ?? '' } : {}),
        adjustmentEvidence: row.adjustmentEvidence,
        completedAt: row.completedAt ?? '',
      }))
      return csvBufferedStreamResponseFor(req, 
        rows,
        columnsFor(['reference', 'status', 'warehouseCode', 'warehouseName', 'sku', 'mpn', 'productId', 'expectedQty', 'countedQty', 'varianceQty', 'linkedAdjustmentValueBase', 'adjustmentEvidence', 'completedAt'], includeCost),
        `stock-counts-${date}.csv`,
        { generatedAt: report.generatedAt },
      )
    }

    default:
      return NextResponse.json({ error: 'Unknown inventory-ledger export type' }, { status: 400 })
  }
}

export async function GET(req: NextRequest) {
  return getInventoryLedgerExportResponse(req)
}

function isInventoryLedgerExportReportType(value: string): value is InventoryLedgerExportReportType {
  return value === 'stock-movements' || value === 'stock-adjustments' || value === 'transfers' || value === 'stock-counts'
}
