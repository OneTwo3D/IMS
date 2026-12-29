import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Prisma, ProductType } from '@/app/generated/prisma/client'
import {
  getBackorderDemandReport,
  getComponentShortageReport,
  earliestInboundDateByProduct,
  inboundArrivalsByProduct,
  undatedInboundProductIds,
  getReorderReport,
  type ReplenishmentReportClient,
} from '@/lib/domain/inventory/replenishment-reports'
import { selectReorderPoCandidates } from '@/lib/domain/purchasing/reorder-po-planning'
import { SourceScanTooLargeError } from '@/lib/security/source-scan-error'

function decimal(value: string | number): Prisma.Decimal {
  return new Prisma.Decimal(value)
}

function unusedClient(): ReplenishmentReportClient {
  const unused = { findMany: async () => [] }
  return {
    product: unused,
    stockLevel: unused,
    stockMovement: unused,
    purchaseOrderLine: unused,
    wmsAsnLineMap: unused,
    purchaseReceipt: unused,
    salesOrderLine: unused,
    orderAllocation: unused,
    shipmentLine: unused,
    salesOrderRefundLine: unused,
    productionOrder: unused,
    bomItem: unused,
  }
}

const category = { id: 'category-1', name: 'Finished goods' }
const supplier = { name: 'Supplier A' }

test('reorder report throws a typed source-scan error at the source row cap', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => Array.from({ length: 50001 }, (_, index) => ({ id: `product-${index}` })),
    },
  }

  await assert.rejects(
    getReorderReport({}, { deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z') } }),
    (error: unknown) => error instanceof SourceScanTooLargeError && /Replenishment product source rows exceed 50,000/.test(error.message),
  )
})

test('reorder report nets available and inbound open PO against lead-time demand', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [{
        id: 'product-1',
        sku: 'SKU-1',
        name: 'Widget',
        type: ProductType.SIMPLE,
        stockUnit: 'pcs',
        reorderPoint: null,
        reorderQty: decimal('12'),
        safetyStockQty: decimal('5'),
        leadTimeDays: 10,
        category,
        preferredSupplier: null,
        supplierProducts: [{
          supplierId: 'supplier-1',
          supplierSku: 'SUP-SKU-1',
          lastUnitCost: decimal('2'),
          leadTimeDays: 10,
          supplier,
        }],
      }],
    },
    stockLevel: {
      findMany: async () => [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: decimal('4'), reservedQty: decimal('1'), warehouse: { code: 'WH1', name: 'Main Warehouse' } }],
    },
    stockMovement: {
      findMany: async () => [{
        productId: 'product-1',
        qty: decimal('90'),
        totalValueBase: decimal('180'),
        createdAt: new Date('2026-06-01T12:00:00.000Z'),
        product: { sku: 'SKU-1', name: 'Widget', category, supplierProducts: [{ supplier }] },
      }],
    },
    purchaseOrderLine: {
      findMany: async () => [{
        id: 'pol-4',
        productId: 'product-1',
        qty: decimal('10'),
        qtyReceived: decimal('4'),
        qtyReturned: decimal('0'),
        po: { supplierId: 'supplier-1', expectedDelivery: new Date('2026-06-10T00:00:00.000Z'), destinationWarehouseId: 'warehouse-1', supplier },
      }],
    },
  }

  const report = await getReorderReport(
    { thresholdDays: 90 },
    { deps: { client, now: () => new Date('2026-06-01T18:00:00.000Z') } },
  )

  assert.equal(report.rows.length, 1)
  assert.equal(report.rows[0]?.averageDailyDemand, '1')
  assert.equal(report.rows[0]?.availableQty, '3')
  assert.equal(report.rows[0]?.warehouseAvailabilityBreakdown, 'Main Warehouse: 3') // warehouse name, not the id
  assert.equal(report.rows[0]?.inboundOpenPoQty, '6')
  assert.equal(report.rows[0]?.reorderPoint, '15')
  // Order-up-to: reorderPoint 15 + 8 weeks cover (1/day × 56) = 71 order-up-to level;
  // minus projected available 9 = 62 (above the configured 12 reorder qty min).
  assert.equal(report.rows[0]?.suggestedReorderQty, '62')
  assert.equal(report.rows[0]?.leadTimeDays, 10)
  assert.equal(report.rows[0]?.urgency, 'reorder')
  // Opening 3 is at or below safety stock 5, so receipt was already required today and the PO is overdue.
  assert.equal(report.rows[0]?.timingBasis, 'already_below')
  assert.equal(report.rows[0]?.requiredReceiptDate, '2026-06-01')
  assert.equal(report.rows[0]?.latestPoDate, '2026-05-22')
  assert.equal(report.rows[0]?.latestPoOverdue, true)
})

test('reorder timing steps dated open POs in, excludes undated ones and says so (o3d-s8n.2)', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [{
        id: 'product-1', sku: 'SKU-1', name: 'Widget', type: ProductType.SIMPLE, stockUnit: 'pcs',
        reorderPoint: null, reorderQty: decimal('12'), safetyStockQty: decimal('10'), leadTimeDays: 10,
        category, preferredSupplier: null,
        supplierProducts: [{ supplierId: 'supplier-1', supplierSku: 'S1', lastUnitCost: decimal('2'), leadTimeDays: 10, supplier }],
      }, {
        id: 'product-2', sku: 'SKU-2', name: 'Idle', type: ProductType.SIMPLE, stockUnit: 'pcs',
        reorderPoint: null, reorderQty: decimal('12'), safetyStockQty: decimal('0'), leadTimeDays: 10,
        category, preferredSupplier: null, supplierProducts: [],
      }],
    },
    stockLevel: {
      findMany: async () => [
        { productId: 'product-1', warehouseId: 'warehouse-1', quantity: decimal('100'), reservedQty: decimal('0'), warehouse: { code: 'WH1', name: 'Main' } },
        { productId: 'product-2', warehouseId: 'warehouse-1', quantity: decimal('5'), reservedQty: decimal('0'), warehouse: { code: 'WH1', name: 'Main' } },
      ],
    },
    stockMovement: {
      findMany: async () => [{
        productId: 'product-1', qty: decimal('90'), totalValueBase: decimal('180'), createdAt: new Date('2026-05-20T12:00:00.000Z'),
        product: { sku: 'SKU-1', name: 'Widget', category, supplierProducts: [{ supplier }] },
      }],
    },
    purchaseOrderLine: {
      findMany: async () => [
        { id: 'pol-1', productId: 'product-1', qty: decimal('50'), qtyReceived: decimal('0'), qtyReturned: decimal('0'), po: { supplierId: 'supplier-1', expectedDelivery: new Date('2026-06-21T00:00:00.000Z'), destinationWarehouseId: 'warehouse-1', supplier } },
        { id: 'pol-2', productId: 'product-1', qty: decimal('30'), qtyReceived: decimal('0'), qtyReturned: decimal('0'), po: { supplierId: 'supplier-1', expectedDelivery: null, destinationWarehouseId: 'warehouse-1', supplier } },
      ],
    },
  }

  const report = await getReorderReport(
    { thresholdDays: 90, includeZero: true },
    { deps: { client, now: () => new Date('2026-06-01T18:00:00.000Z') } },
  )
  const widget = report.rows.find((row) => row.sku === 'SKU-1')
  // Demand 1/day, opening 100, +50 on day 20 (dated), +30 undated is NOT counted: 150 - k <= 10 at k = 140.
  assert.equal(widget?.inboundOpenPoQty, '80')
  assert.equal(widget?.timingBasis, 'projected')
  assert.equal(widget?.requiredReceiptDate, '2026-10-19')
  assert.equal(widget?.latestPoDate, '2026-10-09')
  assert.equal(widget?.latestPoOverdue, false)
  assert.equal(widget?.firstShortageDate, '2026-10-29')
  // No demand keeps the row visible with null dates.
  const idle = report.rows.find((row) => row.sku === 'SKU-2')
  assert.equal(idle?.timingBasis, 'no_demand')
  assert.equal(idle?.latestPoDate, null)
  assert.equal(idle?.requiredReceiptDate, null)
  assert.ok(report.notices.some((notice) => /1 row\(s\) have open PO quantity with no expected delivery date/.test(notice)))
})

test('reorder timing: a late PO is not assured stock, a PO due today is (o3d-s8n.2 review)', async () => {
  const mk = (id: string, sku: string) => ({
    id, sku, name: sku, type: ProductType.SIMPLE, stockUnit: 'pcs',
    reorderPoint: null, reorderQty: decimal('12'), safetyStockQty: decimal('20'), leadTimeDays: 5,
    category, preferredSupplier: null,
    supplierProducts: [{ supplierId: 'supplier-1', supplierSku: sku, lastUnitCost: decimal('2'), leadTimeDays: 5, supplier }],
  })
  const level = (productId: string) => ({ productId, warehouseId: 'warehouse-1', quantity: decimal('15'), reservedQty: decimal('0'), warehouse: { code: 'WH1', name: 'Main' } })
  const sale = (productId: string, sku: string) => ({
    productId, qty: decimal('900'), totalValueBase: decimal('1800'), createdAt: new Date('2026-05-20T12:00:00.000Z'),
    product: { sku, name: sku, category, supplierProducts: [{ supplier }] },
  })
  const poLine = (productId: string, expected: string) => ({
    id: `pol-${productId}`,
    productId, qty: decimal('500'), qtyReceived: decimal('0'), qtyReturned: decimal('0'),
    po: { supplierId: 'supplier-1', expectedDelivery: new Date(expected), destinationWarehouseId: 'warehouse-1', supplier },
  })
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: { findMany: async () => [mk('late', 'LATE'), mk('today', 'TODAY')] },
    stockLevel: { findMany: async () => [level('late'), level('today')] },
    stockMovement: { findMany: async () => [sale('late', 'LATE'), sale('today', 'TODAY')] },
    purchaseOrderLine: { findMany: async () => [poLine('late', '2026-05-25T00:00:00.000Z'), poLine('today', '2026-06-01T00:00:00.000Z')] },
  }
  const report = await getReorderReport(
    { thresholdDays: 90, includeZero: true },
    { deps: { client, now: () => new Date('2026-06-01T18:00:00.000Z') } },
  )
  const late = report.rows.find((row) => row.sku === 'LATE')
  // Opening 15 <= safety 20; the 500 PO is a week overdue and not assured: stays overdue.
  assert.equal(late?.timingBasis, 'already_below')
  assert.equal(late?.latestPoOverdue, true)
  assert.equal(late?.lateInboundQty, '500')
  assert.equal(late?.lateInboundDueDate, '2026-05-25')
  const today = report.rows.find((row) => row.sku === 'TODAY')
  // 515 on day 0 clears safety stock: projected, not overdue, nothing late.
  assert.equal(today?.timingBasis, 'projected')
  assert.equal(today?.latestPoOverdue, false)
  assert.equal(today?.lateInboundQty, '0')
  assert.ok(report.notices.some((notice) => /1 row\(s\) have open PO quantity past its expected delivery date/.test(notice)))
})

test('default report keeps an overdue row covered only by a late PO: quantity 0, flagged, urgent, never drafted', async () => {
  const product = (id: string, sku: string) => ({
    id, sku, name: sku, type: ProductType.SIMPLE, stockUnit: 'pcs',
    reorderPoint: null, reorderQty: decimal('12'), safetyStockQty: decimal('20'), leadTimeDays: 5,
    category, preferredSupplier: null,
    supplierProducts: [{ supplierId: 'supplier-1', supplierSku: sku, lastUnitCost: decimal('2'), leadTimeDays: 5, supplier }],
  })
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: { findMany: async () => [product('late', 'LATE'), product('fine', 'FINE')] },
    stockLevel: {
      findMany: async () => [
        { productId: 'late', warehouseId: 'warehouse-1', quantity: decimal('15'), reservedQty: decimal('0'), warehouse: { code: 'WH1', name: 'Main' } },
        { productId: 'fine', warehouseId: 'warehouse-1', quantity: decimal('5000'), reservedQty: decimal('0'), warehouse: { code: 'WH1', name: 'Main' } },
      ],
    },
    stockMovement: {
      findMany: async () => ['late', 'fine'].map((productId) => ({
        productId, qty: decimal('900'), totalValueBase: decimal('1800'), createdAt: new Date('2026-05-20T12:00:00.000Z'),
        product: { sku: productId, name: productId, category, supplierProducts: [{ supplier }] },
      })),
    },
    purchaseOrderLine: {
      findMany: async () => [{
        id: 'pol-5',
        productId: 'late', qty: decimal('500'), qtyReceived: decimal('0'), qtyReturned: decimal('0'),
        po: { supplierId: 'supplier-1', expectedDelivery: new Date('2026-05-25T00:00:00.000Z'), destinationWarehouseId: 'warehouse-1', supplier },
      }],
    },
  }
  // No includeZero: the default view.
  const report = await getReorderReport({ thresholdDays: 90 }, { deps: { client, now: () => new Date('2026-06-01T18:00:00.000Z') } })
  assert.deepEqual(report.rows.map((row) => row.sku), ['LATE']) // FINE (healthy, nothing late) stays hidden
  const row = report.rows[0]
  assert.equal(row.suggestedReorderQty, '0') // on order, only late: not re-ordered
  assert.equal(row.latestPoOverdue, true)
  assert.equal(row.lateInboundQty, '500')
  assert.equal(row.urgency, 'reorder') // overdue is urgent even at quantity 0
  assert.match(row.reorderNote ?? '', /late PO/i)
  const { bySupplier, skipped } = selectReorderPoCandidates(report.rows, ['late'])
  assert.equal(bySupplier.size, 0)
  assert.deepEqual(skipped.map((entry) => entry.reason), ['no_positive_qty'])
})

test('reorder demand is scoped to the filtered warehouse, like the stock it is compared against (o3d-s8n.1)', async () => {
  // Demand must come from the SAME warehouse as availableQty. Its siblings already scope — stock levels
  // by warehouseId, open POs by destinationWarehouseId — so a company-wide demand figure divided into
  // warehouse-scoped stock inflates reorderPoint, and would make every row in a multi-warehouse tenant
  // look overdue once run-out dates use the same ratio.
  const capturedWhere: Array<Record<string, unknown>> = []
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [{
        id: 'product-1',
        sku: 'SKU-1',
        name: 'Widget',
        type: 'SIMPLE',
        reorderPoint: null,
        reorderQty: null,
        safetyStockQty: null,
        category,
        supplierProducts: [{ supplierId: 'supplier-1', leadTimeDays: 10, supplier }],
      }],
    },
    stockLevel: {
      findMany: async () => [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: decimal('4'), reservedQty: decimal('1'), warehouse: { code: 'WH1', name: 'Main Warehouse' } }],
    },
    stockMovement: {
      findMany: async (args: { where: Record<string, unknown> }) => {
        capturedWhere.push(args.where)
        return [{
          productId: 'product-1',
          qty: decimal('90'),
          totalValueBase: decimal('180'),
          createdAt: new Date('2026-06-01T12:00:00.000Z'),
          product: { sku: 'SKU-1', name: 'Widget', category, supplierProducts: [{ supplier }] },
        }]
      },
    },
    purchaseOrderLine: { findMany: async () => [] },
  }

  await getReorderReport(
    { thresholdDays: 90, warehouseId: 'warehouse-1' },
    { deps: { client, now: () => new Date('2026-06-01T18:00:00.000Z') } },
  )

  // fromWarehouseId is the decrement side of a dispatch, verified against live data (every real
  // SALE_DISPATCH row carries it and none carry toWarehouseId). Warehouse-LESS rows are kept: see the
  // historical-import test below.
  assert.deepEqual(capturedWhere[0]?.OR, [
    { fromWarehouseId: 'warehouse-1' },
    { fromWarehouseId: null },
  ])
})

test('warehouse-scoped demand still counts warehouse-less historical imports (o3d-s8n.1)', async () => {
  // The historical/initial sales import records past sales as zero-cost, WAREHOUSE-LESS SALE_DISPATCH
  // rows whose whole purpose is to seed velocity (migration
  // 20260616120000_exempt_historical_imports_from_cogs_guard). Filtering them out on warehouse would
  // understate demand and risk stockouts — the opposite and worse failure than the over-ordering this
  // change fixes. The predicate must therefore admit NULL alongside the selected warehouse.
  const capturedWhere: Array<Record<string, unknown>> = []
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [{
        id: 'product-1',
        sku: 'SKU-1',
        name: 'Widget',
        type: 'SIMPLE',
        reorderPoint: null,
        reorderQty: null,
        safetyStockQty: null,
        category,
        supplierProducts: [{ supplierId: 'supplier-1', leadTimeDays: 10, supplier }],
      }],
    },
    stockLevel: {
      findMany: async () => [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0'), warehouse: { code: 'WH1', name: 'Main Warehouse' } }],
    },
    stockMovement: {
      findMany: async (args: { where: Record<string, unknown> }) => {
        capturedWhere.push(args.where)
        // A warehouse-less historical row: 90 units over the 90-day window = 1/day.
        return [{
          productId: 'product-1',
          qty: decimal('90'),
          totalValueBase: decimal('0'),
          createdAt: new Date('2026-06-01T12:00:00.000Z'),
          product: { sku: 'SKU-1', name: 'Widget', category, supplierProducts: [{ supplier }] },
        }]
      },
    },
    purchaseOrderLine: { findMany: async () => [] },
  }

  const report = await getReorderReport(
    { thresholdDays: 90, warehouseId: 'warehouse-1' },
    { deps: { client, now: () => new Date('2026-06-01T18:00:00.000Z') } },
  )

  // The predicate admits unassigned demand...
  const or = capturedWhere[0]?.OR as Array<Record<string, unknown>> | undefined
  assert.ok(or?.some((clause) => clause.fromWarehouseId === null), 'warehouse-less demand must not be filtered out')
  // ...and it still reaches the computed demand, so planning does not silently collapse to zero.
  assert.equal(report.rows[0]?.averageDailyDemand, '1')
})

test('reorder demand is NOT warehouse-filtered when no warehouse is selected', async () => {
  const capturedWhere: Array<Record<string, unknown>> = []
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [{
        id: 'product-1',
        sku: 'SKU-1',
        name: 'Widget',
        type: 'SIMPLE',
        reorderPoint: null,
        reorderQty: null,
        safetyStockQty: null,
        category,
        supplierProducts: [{ supplierId: 'supplier-1', leadTimeDays: 10, supplier }],
      }],
    },
    stockLevel: { findMany: async () => [] },
    stockMovement: {
      findMany: async (args: { where: Record<string, unknown> }) => {
        capturedWhere.push(args.where)
        return []
      },
    },
    purchaseOrderLine: { findMany: async () => [] },
  }

  await getReorderReport(
    { thresholdDays: 90 },
    { deps: { client, now: () => new Date('2026-06-01T18:00:00.000Z') } },
  )

  assert.equal('fromWarehouseId' in (capturedWhere[0] ?? {}), false, 'company-wide demand must stay unfiltered')
})

test('reorder report orders up to N weeks of supply, not just to the reorder point', async () => {
  // SIMPLE product, no configured reorderQty/safety, lead time 10, available 0.
  // 90 units over a 90-day window → 1 unit/day. reorderPoint = 1×10 = 10.
  const makeClient = (): ReplenishmentReportClient => ({
    ...unusedClient(),
    product: {
      findMany: async () => [{
        id: 'product-1', sku: 'SKU-1', name: 'Widget', type: ProductType.SIMPLE, stockUnit: 'pcs',
        reorderPoint: null, reorderQty: null, safetyStockQty: decimal('0'), leadTimeDays: 10, category,
        preferredSupplier: null,
        supplierProducts: [{ supplierId: 'supplier-1', supplierSku: 'S', lastUnitCost: decimal('2'), leadTimeDays: 10, supplier }],
      }],
    },
    stockLevel: { findMany: async () => [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0') }] },
    stockMovement: {
      findMany: async () => [{
        productId: 'product-1', qty: decimal('90'), totalValueBase: decimal('0'),
        createdAt: new Date('2026-05-15T00:00:00.000Z'),
        product: { sku: 'SKU-1', name: 'Widget', category, supplierProducts: [{ supplier }] },
      }],
    },
  })

  // Default 8 weeks: order-up-to = 10 + (1/day × 8 × 7 = 56) = 66; minus 0 available = 66.
  const def = await getReorderReport({ thresholdDays: 90 }, { deps: { client: makeClient(), now: () => new Date('2026-06-01T18:00:00.000Z') } })
  assert.equal(def.rows[0]?.reorderPoint, '10')
  assert.equal(def.rows[0]?.suggestedReorderQty, '66')

  // Configurable: 4 weeks → order-up-to = 10 + (1 × 28) = 38.
  const four = await getReorderReport({ thresholdDays: 90, targetCoverWeeks: 4 }, { deps: { client: makeClient(), now: () => new Date('2026-06-01T18:00:00.000Z') } })
  assert.equal(four.rows[0]?.suggestedReorderQty, '38')

  // Upper bound: an absurd weeks value is clamped to 52, not honoured literally.
  const huge = await getReorderReport({ thresholdDays: 90, targetCoverWeeks: 99999 }, { deps: { client: makeClient(), now: () => new Date('2026-06-01T18:00:00.000Z') } })
  assert.equal(huge.rows[0]?.suggestedReorderQty, String(10 + 52 * 7)) // 10 + 364 = 374
})

test('order-up-to edge cases: zero-demand degrades to top-up, backorder widens, at-point holds', async () => {
  const productRow = (over: Record<string, unknown>) => ({
    id: 'product-1', sku: 'SKU-1', name: 'Widget', type: ProductType.SIMPLE, stockUnit: 'pcs',
    reorderPoint: decimal('10'), reorderQty: null, safetyStockQty: decimal('0'), category,
    preferredSupplier: null,
    supplierProducts: [{ supplierId: 'supplier-1', supplierSku: 'S', lastUnitCost: decimal('2'), leadTimeDays: 7, supplier }],
    ...over,
  })
  const clientWith = (qtyOnHand: string): ReplenishmentReportClient => ({
    ...unusedClient(),
    product: { findMany: async () => [productRow({})] },
    stockLevel: { findMany: async () => [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: decimal(qtyOnHand), reservedQty: decimal('0') }] },
    // No stockMovement mock → zero velocity → targetCoverQty 0 → degrades to top-up.
  })
  const at = () => new Date('2026-06-01T18:00:00.000Z')

  // Zero demand, available 3, reorderPoint 10 → plain top-up gap 7 (no weeks cover added).
  const degrade = await getReorderReport({}, { deps: { client: clientWith('3'), now: at } })
  assert.equal(degrade.rows[0]?.suggestedReorderQty, '7')

  // Backorder: available -5 → order-up-to gap = 10 − (−5) = 15 (negative handled).
  const backorder = await getReorderReport({}, { deps: { client: clientWith('-5'), now: at } })
  assert.equal(backorder.rows[0]?.suggestedReorderQty, '15')
  assert.equal(backorder.rows[0]?.urgency, 'critical')

  // Exactly at the reorder point → no order (0 suggested). Excluded from the default
  // view (only products needing ≥1), but shown with the show-all toggle (includeZero).
  const atPointDefault = await getReorderReport({}, { deps: { client: clientWith('10'), now: at } })
  assert.equal(atPointDefault.rows.length, 0)
  const atPointAll = await getReorderReport({ includeZero: true }, { deps: { client: clientWith('10'), now: at } })
  assert.equal(atPointAll.rows[0]?.suggestedReorderQty, '0')
  assert.equal(atPointAll.rows[0]?.urgency, 'reorder')
})

test('reorder report: default view excludes zero-reorder; show-all + sort by qty desc', async () => {
  // Three products with no velocity (targetCoverQty 0): top-up = reorderPoint − available.
  // A needs 9, B needs 1, C is fully stocked (0). Default view shows A,B (sorted desc);
  // includeZero shows all three.
  const products = [
    { id: 'a', sku: 'SKU-A', reorderPoint: '10', qty: '1' }, // needs 9
    { id: 'b', sku: 'SKU-B', reorderPoint: '10', qty: '9' }, // needs 1
    { id: 'c', sku: 'SKU-C', reorderPoint: '10', qty: '50' }, // needs 0
  ]
  const makeClient = (): ReplenishmentReportClient => ({
    ...unusedClient(),
    product: {
      findMany: async () => products.map((p) => ({
        id: p.id, sku: p.sku, name: p.sku, type: ProductType.SIMPLE, stockUnit: 'pcs',
        reorderPoint: decimal(p.reorderPoint), reorderQty: null, safetyStockQty: decimal('0'), category,
        preferredSupplier: null,
        supplierProducts: [{ supplierId: 'supplier-1', supplierSku: 'S', lastUnitCost: decimal('1'), leadTimeDays: 7, supplier }],
      })),
    },
    stockLevel: { findMany: async () => products.map((p) => ({ productId: p.id, warehouseId: 'warehouse-1', quantity: decimal(p.qty), reservedQty: decimal('0') })) },
  })
  const at = () => new Date('2026-06-01T18:00:00.000Z')

  const def = await getReorderReport({}, { deps: { client: makeClient(), now: at } })
  assert.deepEqual(def.rows.map((r) => r.sku), ['SKU-A', 'SKU-B']) // zero-reorder C excluded, sorted qty desc
  assert.deepEqual(def.rows.map((r) => r.suggestedReorderQty), ['9', '1'])

  const all = await getReorderReport({ includeZero: true }, { deps: { client: makeClient(), now: at } })
  assert.deepEqual(all.rows.map((r) => r.sku), ['SKU-A', 'SKU-B', 'SKU-C']) // C included with 0
  assert.equal(all.rows[2]?.suggestedReorderQty, '0')
})

test('reorder report renders quantities as integers (suggested rounds up)', async () => {
  // 21 units / 90 days = 0.2333/day; lead time 14. reorderPoint 3.2667 → 3 (nearest),
  // order-up-to 3.2667 + 0.2333×56 = 16.333 → suggested 17 (rounded UP).
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [{
        id: 'product-1', sku: 'SKU-1', name: 'Widget', type: ProductType.SIMPLE, stockUnit: 'pcs',
        reorderPoint: null, reorderQty: null, safetyStockQty: decimal('0'), category,
        preferredSupplier: null,
        supplierProducts: [{ supplierId: 'supplier-1', supplierSku: 'S', lastUnitCost: decimal('2'), leadTimeDays: 14, supplier }],
      }],
    },
    stockLevel: { findMany: async () => [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0') }] },
    stockMovement: {
      findMany: async () => [{
        productId: 'product-1', qty: decimal('21'), totalValueBase: decimal('0'),
        createdAt: new Date('2026-05-15T00:00:00.000Z'),
        product: { sku: 'SKU-1', name: 'Widget', category, supplierProducts: [{ supplier }] },
      }],
    },
  }
  const report = await getReorderReport({ thresholdDays: 90 }, { deps: { client, now: () => new Date('2026-06-01T18:00:00.000Z') } })
  assert.equal(report.rows[0]?.reorderPoint, '3')        // 3.2667 → nearest integer
  assert.equal(report.rows[0]?.suggestedReorderQty, '17') // 16.333 → rounded up
  assert.ok(!report.rows[0]?.suggestedReorderQty.includes('.'), 'suggested is an integer string')
})

test('reorder sort ties break by urgency then SKU at equal suggested quantity', async () => {
  // All three need exactly 10 (no velocity → suggested = reorderPoint − available):
  // X critical (avail 0), Y/Z reorder (avail 5). Order: X, then Y, Z by SKU.
  const products = [
    { id: 'z', sku: 'SKU-Z', reorderPoint: '15', qty: '5' },
    { id: 'x', sku: 'SKU-X', reorderPoint: '10', qty: '0' },
    { id: 'y', sku: 'SKU-Y', reorderPoint: '15', qty: '5' },
  ]
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => products.map((p) => ({
        id: p.id, sku: p.sku, name: p.sku, type: ProductType.SIMPLE, stockUnit: 'pcs',
        reorderPoint: decimal(p.reorderPoint), reorderQty: null, safetyStockQty: decimal('0'), category,
        preferredSupplier: null,
        supplierProducts: [{ supplierId: 'supplier-1', supplierSku: 'S', lastUnitCost: decimal('1'), leadTimeDays: 7, supplier }],
      })),
    },
    stockLevel: { findMany: async () => products.map((p) => ({ productId: p.id, warehouseId: 'warehouse-1', quantity: decimal(p.qty), reservedQty: decimal('0') })) },
  }
  const report = await getReorderReport({}, { deps: { client, now: () => new Date('2026-06-01T18:00:00.000Z') } })
  assert.deepEqual(report.rows.map((r) => r.suggestedReorderQty), ['10', '10', '10'])
  assert.deepEqual(report.rows.map((r) => r.sku), ['SKU-X', 'SKU-Y', 'SKU-Z'])
})

test('reorder totals are the sum of the displayed rounded rows', async () => {
  // Two rows with available 2.5 each: each rounds to 3 (half-up), so the footer is
  // 6, NOT round(5.0)=5 — proving totals sum the displayed integers.
  const products = [{ id: 'a', sku: 'SKU-A' }, { id: 'b', sku: 'SKU-B' }]
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => products.map((p) => ({
        id: p.id, sku: p.sku, name: p.sku, type: ProductType.SIMPLE, stockUnit: 'pcs',
        reorderPoint: decimal('10'), reorderQty: null, safetyStockQty: decimal('0'), category,
        preferredSupplier: null,
        supplierProducts: [{ supplierId: 'supplier-1', supplierSku: 'S', lastUnitCost: decimal('1'), leadTimeDays: 7, supplier }],
      })),
    },
    stockLevel: { findMany: async () => products.map((p) => ({ productId: p.id, warehouseId: 'warehouse-1', quantity: decimal('2.5'), reservedQty: decimal('0') })) },
  }
  const report = await getReorderReport({}, { deps: { client, now: () => new Date('2026-06-01T18:00:00.000Z') } })
  assert.deepEqual(report.rows.map((r) => r.availableQty), ['3', '3']) // 2.5 → 3 each
  assert.equal(report.totals.availableQty, '6')                        // sum of rounded, not round(5.0)=5
  assert.equal(report.totals.suggestedReorderQty, '16')               // (10−2.5)=7.5 → ceil 8, ×2
})

test('reorder report propagates the BOM parent order-up-to quantity into component demand', async () => {
  // Oak table (BOM) has sales velocity; oak board (component, 2 per table) does not.
  // Parent: reorderPoint 5 (configured), 8wk cover at 1/day = 56 → order-up-to 61.
  // Component demand = 61 × 2 = 122; the component (no velocity) adds no cover of its own.
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [
        {
          id: 'raw-oak', sku: 'RAW-OAK', name: 'Oak board', type: ProductType.SIMPLE, stockUnit: 'each',
          reorderPoint: decimal(0), reorderQty: decimal(0), safetyStockQty: decimal(0), category,
          preferredSupplierId: null, preferredSupplier: null,
          supplierProducts: [{ supplierId: 'sup-timber', supplierSku: 'OAK-1', lastUnitCost: decimal(5), leadTimeDays: 7, supplier: { name: 'Timber Co' } }],
        },
        {
          id: 'bom-table', sku: 'BOM-TABLE', name: 'Oak table', type: ProductType.BOM, stockUnit: 'each',
          reorderPoint: decimal(5), reorderQty: null, safetyStockQty: decimal(0), category,
          preferredSupplierId: null, preferredSupplier: null, supplierProducts: [],
        },
      ],
    },
    stockLevel: { findMany: async () => [
      { productId: 'raw-oak', warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0') },
      { productId: 'bom-table', warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0') },
    ] },
    stockMovement: { findMany: async () => [{
      productId: 'bom-table', qty: decimal('90'), totalValueBase: decimal('0'),
      createdAt: new Date('2026-05-15T00:00:00.000Z'),
      product: { sku: 'BOM-TABLE', name: 'Oak table', category, supplierProducts: [] },
    }] },
    bomItem: { findMany: async () => [{ parentProductId: 'bom-table', componentProductId: 'raw-oak', qty: decimal(2), bom: { productId: 'bom-table' } }] },
  }
  const report = await getReorderReport({ thresholdDays: 90 }, { deps: { client, now: () => new Date('2026-06-01T18:00:00.000Z') } })
  assert.equal(report.rows.find((r) => r.sku === 'BOM-TABLE')?.suggestedReorderQty, '61')
  assert.equal(report.rows.find((r) => r.sku === 'RAW-OAK')?.suggestedReorderQty, '122')
})

test('reorder report cascades demand through NESTED (multi-level) BOMs', async () => {
  // 3-level BOM: Oak table (BOM, has velocity) → 4× Table leg (also a BOM, no
  // velocity) → 2× Oak board (raw, no velocity).
  // Parent order-up-to = 61 (reorderPoint 5 + 8wk cover at 1/day = 56).
  // Leg demand = 61 × 4 = 244; board demand = 244 × 2 = 488.
  // The leg is itself a BOM, so its demand MUST be folded into its reorder point
  // BEFORE it explodes to the board — the bug was a single pass that computed the
  // leg's build qty from its own (zero) availability, leaving the board at 0.
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [
        {
          id: 'raw-oak', sku: 'RAW-OAK', name: 'Oak board', type: ProductType.SIMPLE, stockUnit: 'each',
          reorderPoint: decimal(0), reorderQty: decimal(0), safetyStockQty: decimal(0), category,
          preferredSupplierId: null, preferredSupplier: null,
          supplierProducts: [{ supplierId: 'sup-timber', supplierSku: 'OAK-1', lastUnitCost: decimal(5), leadTimeDays: 7, supplier: { name: 'Timber Co' } }],
        },
        {
          id: 'bom-leg', sku: 'BOM-LEG', name: 'Table leg', type: ProductType.BOM, stockUnit: 'each',
          reorderPoint: decimal(0), reorderQty: null, safetyStockQty: decimal(0), category,
          preferredSupplierId: null, preferredSupplier: null, supplierProducts: [],
        },
        {
          id: 'bom-table', sku: 'BOM-TABLE', name: 'Oak table', type: ProductType.BOM, stockUnit: 'each',
          reorderPoint: decimal(5), reorderQty: null, safetyStockQty: decimal(0), category,
          preferredSupplierId: null, preferredSupplier: null, supplierProducts: [],
        },
      ],
    },
    stockLevel: { findMany: async () => [
      { productId: 'raw-oak', warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0') },
      { productId: 'bom-leg', warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0') },
      { productId: 'bom-table', warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0') },
    ] },
    stockMovement: { findMany: async () => [{
      productId: 'bom-table', qty: decimal('90'), totalValueBase: decimal('0'),
      createdAt: new Date('2026-05-15T00:00:00.000Z'),
      product: { sku: 'BOM-TABLE', name: 'Oak table', category, supplierProducts: [] },
    }] },
    bomItem: { findMany: async () => [
      { parentProductId: 'bom-table', componentProductId: 'bom-leg', qty: decimal(4), bom: { productId: 'bom-table' } },
      { parentProductId: 'bom-leg', componentProductId: 'raw-oak', qty: decimal(2), bom: { productId: 'bom-leg' } },
    ] },
  }
  const report = await getReorderReport({ thresholdDays: 90 }, { deps: { client, now: () => new Date('2026-06-01T18:00:00.000Z') } })
  assert.equal(report.rows.find((r) => r.sku === 'BOM-TABLE')?.suggestedReorderQty, '61')
  assert.equal(report.rows.find((r) => r.sku === 'BOM-LEG')?.suggestedReorderQty, '244')
  assert.equal(report.rows.find((r) => r.sku === 'RAW-OAK')?.suggestedReorderQty, '488')
})

test('reorder report derives a smarter lead-time default from supplier/category peers (audit-ojp5)', async () => {
  // A peer part from supplier-1 has an observed P95 of 30 days. A brand-new SKU
  // from the same supplier with no manual override and no observed lead time of
  // its own should inherit the peer median (30), not the flat 14-day default —
  // so it surfaces with a realistic reorder point.
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [
        {
          id: 'peer', sku: 'SKU-PEER', name: 'Established part', type: ProductType.SIMPLE, stockUnit: 'each',
          reorderPoint: decimal(0), reorderQty: decimal(0), safetyStockQty: decimal(0),
          leadTimeDays: null, observedLeadTimeDays: 30, category,
          preferredSupplierId: 'supplier-1', preferredSupplier: { id: 'supplier-1', name: 'Supplier 1' },
          supplierProducts: [{ supplierId: 'supplier-1', supplierSku: 'P', lastUnitCost: decimal(5), leadTimeDays: null, supplier: { name: 'Supplier 1' } }],
        },
        {
          id: 'newp', sku: 'SKU-NEW', name: 'Brand new part', type: ProductType.SIMPLE, stockUnit: 'each',
          reorderPoint: null, reorderQty: null, safetyStockQty: decimal(0),
          leadTimeDays: null, observedLeadTimeDays: null, category,
          preferredSupplierId: 'supplier-1', preferredSupplier: { id: 'supplier-1', name: 'Supplier 1' },
          supplierProducts: [{ supplierId: 'supplier-1', supplierSku: 'N', lastUnitCost: decimal(5), leadTimeDays: null, supplier: { name: 'Supplier 1' } }],
        },
      ],
    },
    stockLevel: { findMany: async () => [
      { productId: 'newp', warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0') },
    ] },
    stockMovement: { findMany: async () => [{
      productId: 'newp', qty: decimal('90'), totalValueBase: decimal('0'),
      createdAt: new Date('2026-05-15T00:00:00.000Z'),
      product: { sku: 'SKU-NEW', name: 'Brand new part', category, supplierProducts: [] },
    }] },
  }
  const report = await getReorderReport({ thresholdDays: 90 }, { deps: { client, now: () => new Date('2026-06-01T18:00:00.000Z') } })
  assert.equal(report.rows.find((r) => r.sku === 'SKU-NEW')?.leadTimeDays, 30)
})

test('reorder report prefers the preferred supplier catalog row before stale supplier catalog rows', async () => {
  const supplierA = { name: 'Supplier A' }
  const supplierB = { name: 'Supplier B' }
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [
        {
          id: 'product-1',
          sku: 'SKU-1',
          name: 'Preferred catalog',
          type: ProductType.SIMPLE,
          stockUnit: 'pcs',
          reorderPoint: decimal('10'),
          reorderQty: decimal('2'),
          safetyStockQty: decimal('0'),
          category,
          preferredSupplierId: 'supplier-b',
          preferredSupplier: { id: 'supplier-b', name: 'Supplier B' },
          supplierProducts: [
            { supplierId: 'supplier-a', supplierSku: 'A-SKU', lastUnitCost: decimal('1'), leadTimeDays: 30, supplier: supplierA },
            { supplierId: 'supplier-b', supplierSku: 'B-SKU', lastUnitCost: decimal('2'), leadTimeDays: 5, supplier: supplierB },
          ],
        },
        {
          id: 'product-2',
          sku: 'SKU-2',
          name: 'Catalog fallback',
          type: ProductType.SIMPLE,
          stockUnit: 'pcs',
          reorderPoint: decimal('10'),
          reorderQty: decimal('2'),
          safetyStockQty: decimal('0'),
          category,
          preferredSupplierId: null,
          preferredSupplier: null,
          supplierProducts: [
            { supplierId: 'supplier-a', supplierSku: 'A2-SKU', lastUnitCost: decimal('1'), leadTimeDays: 8, supplier: supplierA },
          ],
        },
        {
          id: 'product-3',
          sku: 'SKU-3',
          name: 'Preferred fallback',
          type: ProductType.SIMPLE,
          stockUnit: 'pcs',
          reorderPoint: decimal('10'),
          reorderQty: decimal('2'),
          safetyStockQty: decimal('0'),
          category,
          preferredSupplierId: 'supplier-b',
          preferredSupplier: { id: 'supplier-b', name: 'Supplier B' },
          supplierProducts: [],
        },
      ],
    },
    stockLevel: {
      findMany: async () => [
        { productId: 'product-1', warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0') },
        { productId: 'product-2', warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0') },
        { productId: 'product-3', warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0') },
      ],
    },
  }

  const report = await getReorderReport({}, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })

  // Lead time is now product-level (no product override here -> default 14 for all);
  // this test pins supplier SELECTION, which is independent of lead time.
  assert.deepEqual(report.rows.map((row) => ({
    sku: row.sku,
    supplierId: row.supplierId,
    supplierName: row.supplierName,
    supplierSku: row.supplierSku,
    leadTimeDays: row.leadTimeDays,
  })), [
    { sku: 'SKU-1', supplierId: 'supplier-b', supplierName: 'Supplier B', supplierSku: 'B-SKU', leadTimeDays: 14 },
    { sku: 'SKU-2', supplierId: 'supplier-a', supplierName: 'Supplier A', supplierSku: 'A2-SKU', leadTimeDays: 14 },
    { sku: 'SKU-3', supplierId: 'supplier-b', supplierName: 'Supplier B', supplierSku: null, leadTimeDays: 14 },
  ])
})

test('reorder report supplier filter includes preferred suppliers and catalog-only suppliers', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async (args?: unknown) => {
        const where = (args as { where: { type: unknown; OR: unknown[] } }).where
        if (where.type === ProductType.KIT) return [] // the report's separate read of bundle recipes
        assert.deepEqual(where.OR, [
          { preferredSupplierId: 'supplier-1' },
          { supplierProducts: { some: { supplierId: 'supplier-1' } } },
        ])
        return []
      },
    },
  }

  const report = await getReorderReport(
    { supplierId: 'supplier-1' },
    { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } },
  )

  assert.equal(report.rows.length, 0)
})

test('reorder report ignores non-stock product type filters', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async (args?: unknown) => {
        const where = (args as { where: { type: { in: ProductType[] } } }).where
        if ((where.type as unknown) === ProductType.KIT) return [] // the report's separate read of bundle recipes
        assert.deepEqual(where.type.in, [
          ProductType.SIMPLE,
          ProductType.VARIANT,
          ProductType.BOM,
        ])
        return []
      },
    },
  }

  const report = await getReorderReport(
    { productType: ProductType.NON_INVENTORY },
    { deps: { client, now: () => new Date('2026-06-01T18:00:00.000Z') } },
  )

  assert.equal(report.rows.length, 0)
})

test('reorder report treats configured reorderQty zero as opt-out', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [{
        id: 'product-1',
        sku: 'SKU-1',
        name: 'Widget',
        type: ProductType.SIMPLE,
        stockUnit: 'pcs',
        reorderPoint: decimal('10'),
        reorderQty: decimal('0'),
        safetyStockQty: decimal('0'),
        category,
        preferredSupplier: null,
        supplierProducts: [],
      }],
    },
    stockLevel: {
      findMany: async () => [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0') }],
    },
  }

  const report = await getReorderReport({}, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })

  assert.equal(report.rows.length, 0)
})

test('reorder report suppresses critical urgency when inbound covers a zero-stock SKU', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [{
        id: 'product-1',
        sku: 'SKU-1',
        name: 'Widget',
        type: ProductType.SIMPLE,
        stockUnit: 'pcs',
        reorderPoint: decimal('10'),
        reorderQty: decimal('12'),
        safetyStockQty: decimal('0'),
        category,
        preferredSupplier: null,
        supplierProducts: [],
      }],
    },
    stockLevel: {
      findMany: async () => [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0') }],
    },
    purchaseOrderLine: {
      findMany: async () => [{
        id: 'pol-6',
        productId: 'product-1',
        qty: decimal('100'),
        qtyReceived: decimal('0'),
        qtyReturned: decimal('0'),
        po: { supplierId: 'supplier-1', expectedDelivery: null, destinationWarehouseId: 'warehouse-1', supplier },
      }],
    },
  }

  const report = await getReorderReport({}, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })

  assert.equal(report.rows.length, 0)
  assert.match(report.notices.join(' '), /projected available stock/)
})

test('reorder report lead time: manual override wins, else persisted observed, else default 14', async () => {
  // 90 units / 90d = 1/day, no safety stock, so reorderPoint = leadTime x 1.
  const makeClient = (over: { leadTimeDays: number | null; observedLeadTimeDays: number | null }): ReplenishmentReportClient => ({
    ...unusedClient(),
    product: {
      findMany: async () => [{
        id: 'product-1', sku: 'SKU-1', name: 'Widget', type: ProductType.SIMPLE, stockUnit: 'pcs',
        reorderPoint: null, reorderQty: null, safetyStockQty: decimal('0'),
        leadTimeDays: over.leadTimeDays, observedLeadTimeDays: over.observedLeadTimeDays,
        category, preferredSupplier: null,
        supplierProducts: [{ supplierId: 'supplier-1', supplierSku: 'S', lastUnitCost: decimal('2'), leadTimeDays: null, supplier }],
      }],
    },
    stockLevel: { findMany: async () => [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0') }] },
    stockMovement: {
      findMany: async () => [{
        productId: 'product-1', qty: decimal('90'), totalValueBase: decimal('0'),
        createdAt: new Date('2026-05-15T00:00:00.000Z'),
        product: { sku: 'SKU-1', name: 'Widget', category, supplierProducts: [{ supplier }] },
      }],
    },
  })
  const at = { thresholdDays: 90 }
  const now = () => new Date('2026-06-01T18:00:00.000Z')

  // Observed only (no manual) -> uses observed 20.
  const observed = await getReorderReport(at, { deps: { client: makeClient({ leadTimeDays: null, observedLeadTimeDays: 20 }), now } })
  assert.equal(observed.rows[0]?.leadTimeDays, 20)
  assert.equal(observed.rows[0]?.reorderPoint, '20')

  // Manual override wins over observed.
  const manual = await getReorderReport(at, { deps: { client: makeClient({ leadTimeDays: 9, observedLeadTimeDays: 20 }), now } })
  assert.equal(manual.rows[0]?.leadTimeDays, 9)
  assert.equal(manual.rows[0]?.reorderPoint, '9')

  // Neither set -> default 14.
  const def = await getReorderReport(at, { deps: { client: makeClient({ leadTimeDays: null, observedLeadTimeDays: null }), now } })
  assert.equal(def.rows[0]?.leadTimeDays, 14)
  assert.equal(def.rows[0]?.reorderPoint, '14')
})

test('reorder report surfaces default lead-time fallback; no-movement product defaults to ABC class C', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async (args?: unknown) => {
        if ((args as { where: { type: unknown } }).where.type === ProductType.KIT) return [] // the separate read of bundle recipes
        const supplierProducts = (args as { select: { supplierProducts: { orderBy: unknown } } }).select.supplierProducts
        assert.deepEqual(supplierProducts.orderBy, [{ lastUnitCost: 'asc' }, { updatedAt: 'desc' }])
        return [{
          id: 'product-1',
          sku: 'SKU-1',
          name: 'Widget',
          type: ProductType.SIMPLE,
          stockUnit: 'pcs',
          reorderPoint: decimal('1'),
          reorderQty: null,
          safetyStockQty: decimal('0'),
          category,
          preferredSupplier: null,
          supplierProducts: [],
        }]
      },
    },
    stockLevel: {
      findMany: async () => [{ productId: 'product-1', warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0') }],
    },
  }

  const report = await getReorderReport({}, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })

  // No demand-window movement → product is absent from the ranked map, so it
  // takes the default class C.
  assert.equal(report.rows[0]?.abcClass, 'C')
  assert.equal(report.rows[0]?.leadTimeDays, 14)
  assert.match(report.notices.join(' '), /Default 14-day lead time/)
  assert.match(report.notices.join(' '), /ABC class is computed by demand volume/)
})

test('reorder report computes ABC class by demand volume (Pareto 80/95 on units)', async () => {
  // Classification uses the cumulative share of the SKUs ranked ABOVE each one.
  // A=800, B=150, C=49, D=1 (total 1000) → share-before = 0% / 80% / 95% / 99.9%.
  const movements = [
    { id: 'a', qty: '800' },
    { id: 'b', qty: '150' },
    { id: 'c', qty: '49' },
    { id: 'd', qty: '1' },
  ]
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => movements.map((m) => ({
        id: m.id,
        sku: `SKU-${m.id.toUpperCase()}`,
        name: `Product ${m.id}`,
        type: ProductType.SIMPLE,
        stockUnit: 'pcs',
        reorderPoint: decimal('100000'), // force every product into the report
        reorderQty: decimal('1'),
        safetyStockQty: decimal('0'),
        category,
        preferredSupplier: null,
        supplierProducts: [{ supplierId: 'supplier-1', supplierSku: 'S', lastUnitCost: decimal('1'), leadTimeDays: 7, supplier }],
      })),
    },
    stockLevel: {
      findMany: async () => movements.map((m) => ({ productId: m.id, warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0') })),
    },
    stockMovement: {
      findMany: async () => movements.map((m) => ({
        productId: m.id,
        qty: decimal(m.qty),
        totalValueBase: decimal('0'), // imports carry zero value — volume basis must still classify
        createdAt: new Date('2026-05-15T00:00:00.000Z'),
        product: { sku: `SKU-${m.id.toUpperCase()}`, name: `Product ${m.id}`, category, supplierProducts: [{ supplier }] },
      })),
    },
  }

  const report = await getReorderReport({ thresholdDays: 90 }, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })
  const abcBySku = new Map(report.rows.map((row) => [row.sku, row.abcClass]))
  assert.equal(abcBySku.get('SKU-A'), 'A') // share-before 0%   → A
  assert.equal(abcBySku.get('SKU-B'), 'B') // share-before 80%  → B
  assert.equal(abcBySku.get('SKU-C'), 'C') // share-before 95%  → C
  assert.equal(abcBySku.get('SKU-D'), 'C') // share-before 99.9% → C
})

test('reorder report: a single dominant mover is class A, not pushed to C by its own volume', async () => {
  // Regression for the share-after bug: ranking by cumulative share INCLUDING the
  // SKU would put the 960-unit product at 96% → C. It must be A.
  const movements = [
    { id: 'big', qty: '960' },
    { id: 'small', qty: '40' },
  ]
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => movements.map((m) => ({
        id: m.id,
        sku: `SKU-${m.id.toUpperCase()}`,
        name: `Product ${m.id}`,
        type: ProductType.SIMPLE,
        stockUnit: 'pcs',
        reorderPoint: decimal('100000'),
        reorderQty: decimal('1'),
        safetyStockQty: decimal('0'),
        category,
        preferredSupplier: null,
        supplierProducts: [{ supplierId: 'supplier-1', supplierSku: 'S', lastUnitCost: decimal('1'), leadTimeDays: 7, supplier }],
      })),
    },
    stockLevel: {
      findMany: async () => movements.map((m) => ({ productId: m.id, warehouseId: 'warehouse-1', quantity: decimal('0'), reservedQty: decimal('0') })),
    },
    stockMovement: {
      findMany: async () => movements.map((m) => ({
        productId: m.id,
        qty: decimal(m.qty),
        totalValueBase: decimal('0'),
        createdAt: new Date('2026-05-15T00:00:00.000Z'),
        product: { sku: `SKU-${m.id.toUpperCase()}`, name: `Product ${m.id}`, category, supplierProducts: [{ supplier }] },
      })),
    },
  }

  const report = await getReorderReport({ thresholdDays: 90 }, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })
  const abcBySku = new Map(report.rows.map((row) => [row.sku, row.abcClass]))
  assert.equal(abcBySku.get('SKU-BIG'), 'A')   // share-before 0%  → A
  assert.equal(abcBySku.get('SKU-SMALL'), 'C') // share-before 96% → C
})

test('reorder report caps velocity source rows', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: { findMany: async () => [] },
    stockMovement: {
      findMany: async () => Array.from({ length: 50001 }, (_, index) => ({
        productId: `product-${index}`,
        qty: decimal('1'),
        totalValueBase: decimal('1'),
        createdAt: new Date('2026-06-01T00:00:00.000Z'),
        product: { sku: `SKU-${index}`, name: 'Widget', category, supplierProducts: [] },
      })),
    },
  }

  await assert.rejects(
    () => getReorderReport({}, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } }),
    /source rows exceed 50,000/,
  )
})

test('backorder report aggregates active sales demand not covered by committed shipments and allocations', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    salesOrderLine: {
      findMany: async () => [
        {
          id: 'line-1',
          orderId: 'order-1',
          productId: 'product-1',
          sku: 'SKU-1',
          description: 'Widget',
          qty: decimal('10'),
          order: { orderNumber: 'SO-1', createdAt: new Date('2026-05-01T00:00:00.000Z'), expectedDelivery: null, status: 'PROCESSING' },
          product: { id: 'product-1', sku: 'SKU-1', name: 'Widget', type: ProductType.SIMPLE, stockUnit: 'pcs', category, supplierProducts: [{ supplier }] },
        },
        {
          id: 'line-2',
          orderId: 'order-2',
          productId: 'product-1',
          sku: 'SKU-1',
          description: 'Widget',
          qty: decimal('3'),
          order: { orderNumber: 'SO-2', createdAt: new Date('2026-05-03T00:00:00.000Z'), expectedDelivery: null, status: 'ALLOCATED' },
          product: { id: 'product-1', sku: 'SKU-1', name: 'Widget', type: ProductType.SIMPLE, stockUnit: 'pcs', category, supplierProducts: [{ supplier }] },
        },
      ],
    },
    // The fulfillment graph the report now converts component rows through. Both lines are SIMPLE,
    // so each is a single self-requirement of factor 1 and the arithmetic below is unchanged.
    product: {
      findMany: async (args?: unknown) => (args as { where: { id: { in: string[] } } }).where.id.in
        .map((id) => ({ id, type: ProductType.SIMPLE, productComponents: [] })),
    },
    orderAllocation: {
      findMany: async (args?: unknown) => {
        assert.deepEqual((args as { where: { lineId: { in: string[] } } }).where.lineId.in.sort(), ['line-1', 'line-2'])
        return [{ lineId: 'line-1', productId: 'product-1', warehouseId: 'warehouse-1', qty: decimal('4') }]
      },
    },
    shipmentLine: {
      findMany: async () => [{
        lineId: 'line-1',
        productId: 'product-1',
        qty: decimal('2'),
        shipment: { status: 'PACKED', warehouseId: 'warehouse-1' },
      }],
    },
    purchaseOrderLine: {
      findMany: async () => [{
        id: 'pol-7',
        productId: 'product-1',
        qty: decimal('20'),
        qtyReceived: decimal('5'),
        qtyReturned: decimal('0'),
        po: { supplierId: 'supplier-1', expectedDelivery: new Date('2026-05-20T00:00:00.000Z'), destinationWarehouseId: null, supplier },
      }],
    },
  }

  const report = await getBackorderDemandReport({}, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })

  assert.equal(report.rows.length, 1)
  assert.equal(report.rows[0]?.orderCount, 2)
  assert.equal(report.rows[0]?.orderedQty, '13')
  assert.equal(report.rows[0]?.committedQty, '2')
  assert.equal(report.rows[0]?.allocatedQty, '2')
  assert.equal(report.rows[0]?.backorderQty, '9')
  assert.equal(report.rows[0]?.inboundOpenPoQty, '15')
  assert.equal(report.rows[0]?.projectedFillDate, '2026-05-20')
  assert.match(report.notices.join(' '), /Unassigned inbound POs/)
})

test('component shortage report includes draft and in-progress production demand', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    productionOrder: {
      findMany: async () => [
        {
          id: 'prod-1',
          reference: 'MO-1',
          status: 'DRAFT',
          warehouseId: 'warehouse-1',
          qtyPlanned: decimal('10'),
          qtyProduced: decimal('2'),
          scheduledAt: new Date('2026-06-15T00:00:00.000Z'),
          outputProductId: 'bom-1',
          componentSnapshot: null,
          outputProduct: {
            sku: 'BOM-1',
            name: 'Assembly',
            manufacturingBom: {
              items: [{
                parentProductId: 'bom-1',
                componentProductId: 'component-1',
                qty: decimal('2'),
                component: { id: 'component-1', sku: 'COMP-1', name: 'Component', type: ProductType.SIMPLE, stockUnit: 'pcs', category, supplierProducts: [{ supplier }] },
              }],
            },
          },
          warehouse: { code: 'WH1', name: 'Main warehouse' },
        },
        {
          id: 'prod-2',
          reference: 'MO-2',
          status: 'IN_PROGRESS',
          warehouseId: 'warehouse-1',
          qtyPlanned: decimal('3'),
          qtyProduced: decimal('0'),
          scheduledAt: new Date('2026-06-10T00:00:00.000Z'),
          outputProductId: 'bom-2',
          componentSnapshot: [{ componentId: 'component-1', qty: 1 }],
          outputProduct: {
            sku: 'BOM-2',
            name: 'Second assembly',
            manufacturingBom: {
              items: [{
                parentProductId: 'bom-2',
                componentProductId: 'component-1',
                qty: decimal('1'),
                component: { id: 'component-1', sku: 'COMP-1', name: 'Component', type: ProductType.SIMPLE, stockUnit: 'pcs', category, supplierProducts: [{ supplier }] },
              }],
            },
          },
          warehouse: { code: 'WH1', name: 'Main warehouse' },
        },
      ],
    },
    product: { findMany: async () => [{ id: 'component-1', sku: 'COMP-1', name: 'Component', type: ProductType.SIMPLE, stockUnit: 'pcs', category, supplierProducts: [{ supplier }] }] },
    stockLevel: {
      findMany: async () => [{ productId: 'component-1', warehouseId: 'warehouse-1', quantity: decimal('8'), reservedQty: decimal('1') }],
    },
    purchaseOrderLine: {
      findMany: async () => [{
        id: 'pol-8',
        productId: 'component-1',
        qty: decimal('4'),
        qtyReceived: decimal('1'),
        qtyReturned: decimal('0'),
        po: { supplierId: 'supplier-1', expectedDelivery: null, destinationWarehouseId: 'warehouse-1', supplier },
      }],
    },
  }

  const report = await getComponentShortageReport({}, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })

  assert.equal(report.rows.length, 1)
  assert.equal(report.rows[0]?.productionOrderCount, 2)
  assert.equal(report.rows[0]?.requiredQty, '19')
  assert.equal(report.rows[0]?.availableQty, '7')
  assert.equal(report.rows[0]?.inboundOpenPoQty, '3')
  assert.equal(report.rows[0]?.shortageQty, '9')
  assert.deepEqual(report.rows[0]?.outputProducts, ['BOM-1 Assembly', 'BOM-2 Second assembly'])
  assert.equal(report.rows[0]?.earliestScheduledAt?.slice(0, 10), '2026-06-10')
  assert.match(report.notices.join(' '), /without a destination warehouse/)
})

test('reorder report labels BOM products with the latest production order manufacturer', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [
        {
          id: 'bom-product',
          sku: 'BOM-TABLE',
          name: 'Oak table',
          type: ProductType.BOM,
          stockUnit: 'each',
          reorderPoint: decimal(5),
          reorderQty: decimal(8),
          safetyStockQty: decimal(0),
          category,
          preferredSupplierId: null,
          preferredSupplier: null,
          supplierProducts: [],
        },
      ],
    },
    productionOrder: {
      findMany: async () => [
        {
          outputProductId: 'bom-product',
          warehouseId: 'wh-main',
          manufacturerId: 'sup-co-pack',
          manufacturer: { name: 'Co-Pack Co' },
          outputProduct: { type: ProductType.BOM },
          createdAt: new Date('2026-03-01T00:00:00.000Z'),
        },
      ],
    },
  }
  const report = await getReorderReport({}, { deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z') } })
  assert.equal(report.rows.length, 1)
  assert.equal(report.rows[0]?.supplierName, 'Manufactured by Co-Pack Co')
  assert.equal(report.rows[0]?.supplierId, null)
})

test('reorder report falls back to "Manufactured in-house" when no manufacturer is set', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [
        {
          id: 'bom-product',
          sku: 'BOM-CHAIR',
          name: 'Oak chair',
          type: ProductType.BOM,
          stockUnit: 'each',
          reorderPoint: decimal(5),
          reorderQty: decimal(8),
          safetyStockQty: decimal(0),
          category,
          preferredSupplierId: null,
          preferredSupplier: null,
          supplierProducts: [],
        },
      ],
    },
    productionOrder: {
      findMany: async () => [
        {
          outputProductId: 'bom-product',
          warehouseId: 'wh-main',
          manufacturerId: null,
          manufacturer: null,
          outputProduct: { type: ProductType.BOM },
          createdAt: new Date('2026-03-01T00:00:00.000Z'),
        },
      ],
    },
  }
  const report = await getReorderReport({}, { deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z') } })
  assert.equal(report.rows[0]?.supplierName, 'Manufactured in-house')
})

test('reorder report folds BOM component demand into the component reorder math', async () => {
  // Oak board (RAW) is a component of Oak table (BOM). The BOM needs 8 units
  // produced (gap = 5 reorder point - 0 available - 0 inbound, max with
  // configured reorderQty 8). Each BOM unit consumes 2 oak boards. So the
  // raw material picks up 16 units of extra demand on top of its own gap.
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [
        {
          id: 'raw-oak',
          sku: 'RAW-OAK',
          name: 'Oak board',
          type: ProductType.SIMPLE,
          stockUnit: 'each',
          reorderPoint: decimal(0),
          reorderQty: decimal(0),
          safetyStockQty: decimal(0),
          category,
          preferredSupplierId: null,
          preferredSupplier: null,
          supplierProducts: [
            { supplierId: 'sup-timber', supplierSku: 'OAK-1', lastUnitCost: decimal(5), leadTimeDays: 7, supplier: { name: 'Timber Co' } },
          ],
        },
        {
          id: 'bom-table',
          sku: 'BOM-TABLE',
          name: 'Oak table',
          type: ProductType.BOM,
          stockUnit: 'each',
          reorderPoint: decimal(5),
          reorderQty: decimal(8),
          safetyStockQty: decimal(0),
          category,
          preferredSupplierId: null,
          preferredSupplier: null,
          supplierProducts: [],
        },
      ],
    },
    bomItem: {
      findMany: async () => [
        { parentProductId: 'bom-table', componentProductId: 'raw-oak', qty: decimal(2), bom: { productId: 'bom-table' } },
      ],
    },
  }
  const report = await getReorderReport({}, { deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z') } })
  const rawRow = report.rows.find((r) => r.sku === 'RAW-OAK')
  assert.ok(rawRow, 'raw material row present')
  assert.equal(rawRow?.reorderPoint, '16')
  assert.equal(rawRow?.suggestedReorderQty, '16')
  assert.deepEqual(rawRow?.neededFor, ['BOM BOM-TABLE'])
})

test('reorder report counts only the CLAIMED recipe when other active Boms list the same parent', async () => {
  // Oak board (RAW) is a component of Oak table (BOM). The BOM needs 8 units
  // produced (gap = 5 reorder point - 0 available - 0 inbound, max with
  // configured reorderQty 8). Each BOM unit consumes 2 oak boards. So the
  // raw material picks up 16 units of extra demand on top of its own gap.
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [
        {
          id: 'raw-oak',
          sku: 'RAW-OAK',
          name: 'Oak board',
          type: ProductType.SIMPLE,
          stockUnit: 'each',
          reorderPoint: decimal(0),
          reorderQty: decimal(0),
          safetyStockQty: decimal(0),
          category,
          preferredSupplierId: null,
          preferredSupplier: null,
          supplierProducts: [
            { supplierId: 'sup-timber', supplierSku: 'OAK-1', lastUnitCost: decimal(5), leadTimeDays: 7, supplier: { name: 'Timber Co' } },
          ],
        },
        {
          id: 'bom-table',
          sku: 'BOM-TABLE',
          name: 'Oak table',
          type: ProductType.BOM,
          stockUnit: 'each',
          reorderPoint: decimal(5),
          reorderQty: decimal(8),
          safetyStockQty: decimal(0),
          category,
          preferredSupplierId: null,
          preferredSupplier: null,
          supplierProducts: [],
        },
      ],
    },
    bomItem: {
      findMany: async () => [
        { parentProductId: 'bom-table', componentProductId: 'raw-oak', qty: decimal(2), bom: { productId: 'bom-table' } },
        // Stray duplicates: an unclaimed legacy Bom, and a Bom claimed for some OTHER product.
        { parentProductId: 'bom-table', componentProductId: 'raw-oak', qty: decimal(3), bom: { productId: null } },
        { parentProductId: 'bom-table', componentProductId: 'raw-oak', qty: decimal(5), bom: { productId: 'bom-other' } },
      ],
    },
  }
  const report = await getReorderReport({}, { deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z') } })
  const rawRow = report.rows.find((r) => r.sku === 'RAW-OAK')
  assert.ok(rawRow, 'raw material row present')
  assert.equal(rawRow?.reorderPoint, '16', 'duplicates must not add 8 x 3 + 8 x 5 to demand')
  assert.equal(rawRow?.suggestedReorderQty, '16')
  assert.deepEqual(rawRow?.neededFor, ['BOM BOM-TABLE'])
})

test('reorder report aggregates raw-material demand across multiple parent BOMs', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [
        {
          id: 'raw-oak',
          sku: 'RAW-OAK',
          name: 'Oak board',
          type: ProductType.SIMPLE,
          stockUnit: 'each',
          reorderPoint: decimal(0),
          reorderQty: decimal(0),
          safetyStockQty: decimal(0),
          category,
          preferredSupplierId: null,
          preferredSupplier: null,
          supplierProducts: [
            { supplierId: 'sup-timber', supplierSku: 'OAK-1', lastUnitCost: decimal(5), leadTimeDays: 7, supplier: { name: 'Timber Co' } },
          ],
        },
        {
          id: 'bom-table',
          sku: 'BOM-TABLE',
          name: 'Oak table',
          type: ProductType.BOM,
          stockUnit: 'each',
          reorderPoint: decimal(5),
          reorderQty: decimal(5),
          safetyStockQty: decimal(0),
          category,
          preferredSupplierId: null,
          preferredSupplier: null,
          supplierProducts: [],
        },
        {
          id: 'bom-shelf',
          sku: 'BOM-SHELF',
          name: 'Oak shelf',
          type: ProductType.BOM,
          stockUnit: 'each',
          reorderPoint: decimal(4),
          reorderQty: decimal(4),
          safetyStockQty: decimal(0),
          category,
          preferredSupplierId: null,
          preferredSupplier: null,
          supplierProducts: [],
        },
      ],
    },
    bomItem: {
      findMany: async () => [
        { parentProductId: 'bom-table', componentProductId: 'raw-oak', qty: decimal(2), bom: { productId: 'bom-table' } },
        { parentProductId: 'bom-shelf', componentProductId: 'raw-oak', qty: decimal(1), bom: { productId: 'bom-shelf' } },
      ],
    },
  }
  const report = await getReorderReport({}, { deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z') } })
  const rawRow = report.rows.find((r) => r.sku === 'RAW-OAK')
  // 5 tables × 2 oak + 4 shelves × 1 oak = 14 extra units of demand.
  assert.equal(rawRow?.suggestedReorderQty, '14')
  assert.deepEqual(rawRow?.neededFor, ['BOM BOM-SHELF', 'BOM BOM-TABLE'])
})

test('backorder report counts KIT coverage in kits, not in component units (o3d-4kfh r3)', async () => {
  // OrderAllocation and ShipmentLine rows are LEAF-COMPONENT quantities; the sales line is in
  // parent units. Summing them by line and comparing against `line.qty` compares two different
  // units of measure, and the `min(orderedQty, ...)` clamp then made the mismatch invisible.
  //
  // 10 kits ordered, kit = 2 x COMP-A + 1 x COMP-B (deliberately unequal factors). Five kits are
  // PICKING, which is 10 + 5 = 15 COMPONENT units: clamped to 10 that read as "all ten kits
  // committed", so remaining demand was zero, backorderQty was zero and the row was dropped from
  // the report entirely. The other five kits are not allocated at all — a real, five-kit
  // replenishment demand that never reached the report.
  const kitProduct = {
    id: 'kit-1',
    sku: 'KIT-1',
    name: 'Widget kit',
    type: ProductType.KIT,
    stockUnit: 'pcs',
    category,
    supplierProducts: [{ supplier }],
  }
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    salesOrderLine: {
      findMany: async () => [{
        id: 'line-1',
        orderId: 'order-1',
        productId: 'kit-1',
        sku: 'KIT-1',
        description: 'Widget kit',
        qty: decimal('10'),
        order: { orderNumber: 'SO-1', createdAt: new Date('2026-05-01T00:00:00.000Z'), expectedDelivery: null, status: 'PROCESSING' },
        product: kitProduct,
      }],
    },
    product: {
      findMany: async (args?: unknown) => (args as { where: { id: { in: string[] } } }).where.id.in
        .map((id) => (id === 'kit-1'
          ? {
            id,
            type: ProductType.KIT,
            productComponents: [
              { componentId: 'comp-a', qty: decimal('2'), component: { sku: 'COMP-A', type: ProductType.SIMPLE, oversellAllowed: false } },
              { componentId: 'comp-b', qty: decimal('1'), component: { sku: 'COMP-B', type: ProductType.SIMPLE, oversellAllowed: false } },
            ],
          }
          : { id, type: ProductType.SIMPLE, productComponents: [] })),
    },
    // Exactly the five picked kits are allocated; nothing backs the other five.
    orderAllocation: {
      findMany: async () => [
        { lineId: 'line-1', productId: 'comp-a', warehouseId: 'warehouse-1', qty: decimal('10') },
        { lineId: 'line-1', productId: 'comp-b', warehouseId: 'warehouse-1', qty: decimal('5') },
      ],
    },
    shipmentLine: {
      findMany: async () => [
        { lineId: 'line-1', productId: 'comp-a', qty: decimal('10'), shipment: { status: 'PICKING', warehouseId: 'warehouse-1' } },
        { lineId: 'line-1', productId: 'comp-b', qty: decimal('5'), shipment: { status: 'PICKING', warehouseId: 'warehouse-1' } },
      ],
    },
  }

  const report = await getBackorderDemandReport({}, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })

  assert.equal(report.rows.length, 1, 'the five-kit shortage must reach the report at all')
  assert.equal(report.rows[0]?.productId, 'kit-1')
  assert.equal(report.rows[0]?.orderedQty, '10')
  assert.equal(report.rows[0]?.committedQty, '5', 'five KITS committed, not fifteen component units')
  assert.equal(report.rows[0]?.allocatedQty, '0', 'the retained rows cover only what is already committed')
  assert.equal(report.rows[0]?.backorderQty, '5')
})

function shortageComponent() {
  return { id: 'component-1', sku: 'COMP-1', name: 'Component', type: ProductType.SIMPLE, stockUnit: 'pcs', category, supplierProducts: [{ supplier }] }
}

function shortageOrder(overrides: Record<string, unknown>) {
  return {
    id: 'prod-1',
    reference: 'MO-1',
    status: 'IN_PROGRESS',
    warehouseId: 'warehouse-1',
    outputProductId: 'bom-1',
    qtyPlanned: decimal('10'),
    qtyProduced: decimal('0'),
    scheduledAt: null,
    componentSnapshot: null,
    outputProduct: {
      sku: 'BOM-1',
      name: 'Assembly',
      manufacturingBom: { items: [{ parentProductId: 'bom-1', componentProductId: 'component-1', qty: decimal('7'), component: shortageComponent() }] },
    },
    warehouse: { code: 'WH1', name: 'Main warehouse' },
    ...overrides,
  }
}

test('component shortage plans a started order from its frozen snapshot, not the current recipe', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    productionOrder: { findMany: async () => [shortageOrder({ componentSnapshot: [{ componentId: 'component-1', qty: 2 }] })] },
    product: { findMany: async () => [shortageComponent()] },
  }
  const report = await getComponentShortageReport({}, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })
  assert.equal(report.rows[0]?.requiredQty, '20', 'snapshot 2 x 10, not the re-imported 7 x 10')
})

test('component shortage plans a DRAFT order from the claimed recipe and ignores items of other parents', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    productionOrder: {
      findMany: async () => [shortageOrder({
        status: 'DRAFT',
        outputProduct: {
          sku: 'BOM-1',
          name: 'Assembly',
          manufacturingBom: { items: [
            { parentProductId: 'bom-1', componentProductId: 'component-1', qty: decimal('7'), component: shortageComponent() },
            { parentProductId: 'bom-other', componentProductId: 'component-1', qty: decimal('100'), component: shortageComponent() },
          ] },
        },
      })],
    },
  }
  const report = await getComponentShortageReport({}, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })
  assert.equal(report.rows[0]?.requiredQty, '70')
})

test('component shortage treats an empty snapshot as a real zero-component recipe', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    productionOrder: { findMany: async () => [shortageOrder({ componentSnapshot: [] })] },
  }
  const report = await getComponentShortageReport({}, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })
  assert.equal(report.rows.length, 0)
})

test('component shortage does NOT plan a started order whose snapshot is null or malformed from the live recipe, and names it', async () => {
  for (const componentSnapshot of [null, 'garbage', [{ componentId: 'component-1', qty: -1 }], [{ qty: 1 }]]) {
    const client: ReplenishmentReportClient = {
      ...unusedClient(),
      productionOrder: { findMany: async () => [shortageOrder({ reference: 'MO-BROKEN', componentSnapshot })] },
    }
    const report = await getComponentShortageReport({}, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })
    assert.equal(report.rows.length, 0, `snapshot ${JSON.stringify(componentSnapshot)} must not fall back to the claimed recipe (7 x 10)`)
    const notice = report.notices.find((n) => /no usable frozen recipe/.test(n))
    assert.ok(notice, 'the exclusion must be surfaced')
    assert.match(notice, /MO-BROKEN/)
  }
})

test('component shortage has no unfrozen notice when every started order is frozen', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    productionOrder: { findMany: async () => [shortageOrder({ componentSnapshot: [] })] },
  }
  const report = await getComponentShortageReport({}, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })
  assert.equal(report.notices.some((n) => /no usable frozen recipe/.test(n)), false)
})

test('reorder report names a BOM product that needs building but has no claimed recipe, instead of silently dropping its component demand', async () => {
  const bomProduct = {
    id: 'bom-table', sku: 'BOM-TABLE', name: 'Oak table', type: ProductType.BOM, stockUnit: 'each',
    reorderPoint: decimal(5), reorderQty: decimal(8), safetyStockQty: decimal(0), category,
    preferredSupplierId: null, preferredSupplier: null, supplierProducts: [],
  }
  const baseClient = (bomItems: unknown[]): ReplenishmentReportClient => ({
    ...unusedClient(),
    product: { findMany: async () => [bomProduct] },
    // Only an UNCLAIMED legacy Bom lists this parent: the claim filter leaves nothing for it.
    bomItem: { findMany: async () => bomItems },
  })
  const unclaimedOnly = baseClient([{ parentProductId: 'bom-table', componentProductId: 'raw-oak', qty: decimal(2), bom: { productId: null } }])
  const withoutRecipe = await getReorderReport({}, { deps: { client: unclaimedOnly, now: () => new Date('2026-06-30T00:00:00.000Z') } })
  const notice = withoutRecipe.notices.find((n) => /No claimed recipe/.test(n))
  assert.ok(notice, 'the missing recipe must be surfaced')
  assert.match(notice, /BOM-TABLE/)

  const claimed = baseClient([{ parentProductId: 'bom-table', componentProductId: 'raw-oak', qty: decimal(2), bom: { productId: 'bom-table' } }])
  const withRecipe = await getReorderReport({}, { deps: { client: claimed, now: () => new Date('2026-06-30T00:00:00.000Z') } })
  assert.equal(withRecipe.notices.some((n) => /No claimed recipe/.test(n)), false)
})

test('component shortage names a DRAFT order whose product has no claimed recipe instead of counting it as covered', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    productionOrder: {
      findMany: async () => [shortageOrder({
        status: 'DRAFT',
        reference: 'MO-DRAFT-NOCLAIM',
        outputProduct: { sku: 'BOM-1', name: 'Assembly', manufacturingBom: null },
      })],
    },
  }
  const report = await getComponentShortageReport({}, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })
  assert.equal(report.rows.length, 0)
  const notice = report.notices.find((n) => /no claimed recipe/.test(n))
  assert.ok(notice, 'the unplanned draft must be surfaced')
  assert.match(notice, /MO-DRAFT-NOCLAIM/)
})

test('component shortage has no no-claimed-recipe notice when every draft has a claimed recipe', async () => {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    productionOrder: { findMany: async () => [shortageOrder({ status: 'DRAFT' })] },
  }
  const report = await getComponentShortageReport({}, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })
  assert.equal(report.notices.some((n) => /no claimed recipe/.test(n)), false)
})

test('earliestInboundDateByProduct uses the line date over the order date and ignores fully received lines', () => {
  const po = { supplierId: 'supplier-1', expectedDelivery: new Date('2026-06-20T00:00:00.000Z'), destinationWarehouseId: null, status: 'PO_SENT', supplier }
  const base = { productId: 'product-1', outstandingQty: decimal('10'), po }
  const dates = earliestInboundDateByProduct([
    { ...base, expectedDelivery: new Date('2026-06-05T00:00:00.000Z') },
    { ...base, expectedDelivery: null },
    { ...base, productId: 'product-2', expectedDelivery: new Date('2026-06-25T00:00:00.000Z') },
    { ...base, productId: 'product-3', expectedDelivery: new Date('2026-06-01T00:00:00.000Z'), outstandingQty: decimal('0') },
    { ...base, productId: 'product-3', expectedDelivery: null },
  ])
  assert.equal(dates.get('product-1'), '2026-06-05', 'the line date beats the later order date')
  assert.equal(dates.get('product-2'), '2026-06-25', 'a later line date is not capped at the order date')
  assert.equal(dates.get('product-3'), '2026-06-20', 'a received line no longer counts; the other follows the order')
})

test('inbound arrivals and the late-PO logic use the effective line date (line date, else the order date)', async () => {
  const po = { supplierId: 'supplier-1', expectedDelivery: new Date('2026-05-25T00:00:00.000Z'), destinationWarehouseId: null, status: 'PO_SENT', supplier }
  const base = { outstandingQty: decimal('10'), po }
  const lines = [
    { ...base, productId: 'a', expectedDelivery: new Date('2026-06-10T00:00:00.000Z') }, // order date is past, the line date is not
    { ...base, productId: 'a', expectedDelivery: null },
    { ...base, productId: 'b', expectedDelivery: null, po: { ...po, expectedDelivery: null } },
    { ...base, productId: 'b', expectedDelivery: new Date('2026-06-12T00:00:00.000Z'), po: { ...po, expectedDelivery: null } },
  ]
  const arrivals = inboundArrivalsByProduct(lines)
  assert.deepEqual(arrivals.get('a')?.map((x) => [x.date, String(x.qty)]), [['2026-05-25', '10'], ['2026-06-10', '10']])
  assert.deepEqual(arrivals.get('b')?.map((x) => [x.date, String(x.qty)]), [['2026-06-12', '10']], 'a line date dates a line whose order has none')
  assert.deepEqual([...undatedInboundProductIds(lines)], ['b'], 'only the line with neither date is undated')

  // End to end: the order date is a week overdue, but the line says the goods are due later, so nothing is late.
  const mk = { id: 'p1', sku: 'P1', name: 'P1', type: ProductType.SIMPLE, stockUnit: 'pcs', reorderPoint: null, reorderQty: decimal('12'), safetyStockQty: decimal('20'), leadTimeDays: 5,
    category, preferredSupplier: null, supplierProducts: [{ supplierId: 'supplier-1', supplierSku: 'P1', lastUnitCost: decimal('2'), leadTimeDays: 5, supplier }] }
  const client = (lineDate: Date | null): ReplenishmentReportClient => ({
    ...unusedClient(),
    product: { findMany: async () => [mk] },
    stockLevel: { findMany: async () => [{ productId: 'p1', warehouseId: 'warehouse-1', quantity: decimal('15'), reservedQty: decimal('0'), warehouse: { code: 'WH1', name: 'Main' } }] },
    stockMovement: { findMany: async () => [{ productId: 'p1', qty: decimal('900'), totalValueBase: decimal('1800'), createdAt: new Date('2026-05-20T12:00:00.000Z'), product: { sku: 'P1', name: 'P1', category, supplierProducts: [{ supplier }] } }] },
    purchaseOrderLine: { findMany: async () => [{ id: 'pol-3', productId: 'p1', qty: decimal('500'), qtyReceived: decimal('0'), qtyReturned: decimal('0'), expectedDelivery: lineDate, po: { ...po, destinationWarehouseId: 'warehouse-1' } }] },
  })
  const run = (c: ReplenishmentReportClient) => getReorderReport({ thresholdDays: 90, includeZero: true }, { deps: { client: c, now: () => new Date('2026-06-01T18:00:00.000Z') } })
  const followsOrder = (await run(client(null))).rows[0]
  assert.equal(followsOrder?.lateInboundQty, '500', 'no line date: the past order date makes it late')
  const ownDate = (await run(client(new Date('2026-06-20T00:00:00.000Z')))).rows[0]
  assert.equal(ownDate?.lateInboundQty, '0', 'a future line date overrides the past order date')
  const lateLine = (await run(client(new Date('2026-05-28T00:00:00.000Z')))).rows[0]
  assert.equal(lateLine?.lateInboundDueDate, '2026-05-28', 'a past line date is the late due date')
})

// ---- o3d-s8n.3: the Ignore stockouts toggle ----

function stockoutFixture(captured: { countArgs?: unknown }) {
  const client: ReplenishmentReportClient = {
    ...unusedClient(),
    product: {
      findMany: async () => [
        { id: 'p-1', sku: 'SKU-1', name: 'Widget', type: ProductType.SIMPLE, stockUnit: 'pcs', reorderPoint: null, reorderQty: null, safetyStockQty: decimal('0'), leadTimeDays: 10, category, preferredSupplier: null, supplierProducts: [{ supplierId: 'supplier-1', supplierSku: null, lastUnitCost: decimal('1'), leadTimeDays: 10, supplier }] },
        { id: 'p-2', sku: 'SKU-2', name: 'Gadget', type: ProductType.SIMPLE, stockUnit: 'pcs', reorderPoint: null, reorderQty: null, safetyStockQty: decimal('0'), leadTimeDays: 10, category, preferredSupplier: null, supplierProducts: [{ supplierId: 'supplier-1', supplierSku: null, lastUnitCost: decimal('1'), leadTimeDays: 10, supplier }] },
      ],
    },
    stockLevel: { findMany: async () => [] },
    stockMovement: {
      findMany: async () => [
        { productId: 'p-1', qty: decimal('90'), totalValueBase: decimal('0'), createdAt: new Date('2026-05-20T12:00:00.000Z'), product: { sku: 'SKU-1', name: 'Widget', category, supplierProducts: [{ supplier }] } },
        { productId: 'p-2', qty: decimal('9'), totalValueBase: decimal('0'), createdAt: new Date('2026-05-20T12:00:00.000Z'), product: { sku: 'SKU-2', name: 'Gadget', category, supplierProducts: [{ supplier }] } },
      ],
    },
    purchaseOrderLine: { findMany: async () => [] },
  }
  const deps = {
    client,
    now: () => new Date('2026-06-01T18:00:00.000Z'),
    loadStockoutDayCounts: async (input: unknown) => {
      captured.countArgs = input
      return new Map([
        ['p-1', { stockoutDays: 30, coveredDays: 60 }],
        ['p-2', { stockoutDays: 85, coveredDays: 85 }], // 85 >= 90 * 0.9 = 81: clamped
      ])
    },
    loadSnapshotCoverage: async () => ({ firstCoveredDate: '2026-04-10', coveredDays: 60, windowDays: 90 }),
  }
  return deps
}

test('Ignore stockouts off: demand, rows and notices are exactly the toggle-less report, and no snapshot query runs', async () => {
  const captured: { countArgs?: unknown } = {}
  const deps = stockoutFixture(captured)
  const withoutFlag = await getReorderReport({ thresholdDays: 90, includeZero: true }, { deps })
  const flagFalse = await getReorderReport({ thresholdDays: 90, includeZero: true, ignoreStockouts: false }, { deps })
  assert.equal(JSON.stringify(flagFalse), JSON.stringify(withoutFlag))
  assert.equal(captured.countArgs, undefined)
  assert.equal(withoutFlag.rows.find((row) => row.productId === 'p-1')!.averageDailyDemand, '1')
  assert.ok(withoutFlag.rows.every((row) => !('stockoutAdjustment' in row)))
  assert.ok(withoutFlag.notices.every((notice) => !notice.includes('Ignore stockouts')))
})

test('Ignore stockouts on: stockout days leave the denominator, the 90% guard keeps the unadjusted rate, and the report says so', async () => {
  const captured: { countArgs?: { productIds: string[]; warehouseId?: string; dateFrom: string; dateTo: string } } = {}
  const deps = stockoutFixture(captured)
  const report = await getReorderReport({ thresholdDays: 90, includeZero: true, ignoreStockouts: true, warehouseId: 'wh-1' }, { deps })
  const p1 = report.rows.find((row) => row.productId === 'p-1')!
  const p2 = report.rows.find((row) => row.productId === 'p-2')!
  assert.equal(p1.averageDailyDemand, '1.5') // 90 / (90 - 30)
  assert.deepEqual(p1.stockoutAdjustment, { stockoutDays: 30, effectiveDays: 60, clamped: false })
  assert.equal(p2.averageDailyDemand, '0.1') // 9 / 90, NOT 9 / 5
  assert.deepEqual(p2.stockoutAdjustment, { stockoutDays: 85, effectiveDays: 90, clamped: true })
  // one batched call over the products that sold, scoped to the warehouse and the demand window
  assert.deepEqual(captured.countArgs!.productIds.sort(), ['p-1', 'p-2'])
  assert.equal(captured.countArgs!.warehouseId, 'wh-1')
  assert.equal(captured.countArgs!.dateFrom, '2026-03-04')
  assert.equal(captured.countArgs!.dateTo, '2026-06-01')
  // reorder maths follow the adjusted rate
  assert.equal(p1.reorderPoint, '15') // 1.5 * 10 lead time
  assert.ok(report.notices.some((notice) => notice.includes('Ignore stockouts is on')))
  assert.ok(report.notices.some((notice) => notice.includes('cover 60 of the 90') && notice.includes('2026-04-10')))
  assert.ok(report.notices.some((notice) => notice.includes('90% or more') && notice.includes('SKU-2')))
})

test('Ignore stockouts on with no snapshot coverage at all: demand is unchanged and the notice says nothing could be checked', async () => {
  const captured: { countArgs?: unknown } = {}
  const deps = {
    ...stockoutFixture(captured),
    loadStockoutDayCounts: async (input: { productIds: string[] }) => new Map(input.productIds.map((id) => [id, { stockoutDays: 0, coveredDays: 0 }])),
    loadSnapshotCoverage: async () => ({ firstCoveredDate: null, coveredDays: 0, windowDays: 90 }),
  }
  const on = await getReorderReport({ thresholdDays: 90, includeZero: true, ignoreStockouts: true }, { deps })
  const off = await getReorderReport({ thresholdDays: 90, includeZero: true }, { deps })
  assert.deepEqual(on.rows, off.rows)
  assert.ok(on.notices.some((notice) => notice.includes('never run')))
})

test('a mixed-date draft PO gives every product its own date (an undated line cannot borrow the earliest line date)', () => {
  const po = { supplierId: 'supplier-1', expectedDelivery: new Date('2026-12-05T00:00:00.000Z'), destinationWarehouseId: null, status: 'PO_SENT', supplier }
  const base = { outstandingQty: decimal('10') }
  // As generated: every line dated (floor for the undated row), header = earliest line date.
  const dated = [
    { ...base, productId: 'a', expectedDelivery: new Date('2026-12-05T00:00:00.000Z'), po },
    { ...base, productId: 'b', expectedDelivery: new Date('2026-12-20T00:00:00.000Z'), po },
  ]
  const arrivals = inboundArrivalsByProduct(dated)
  assert.deepEqual(arrivals.get('a')?.map((x) => x.date), ['2026-12-05'])
  assert.deepEqual(arrivals.get('b')?.map((x) => x.date), ['2026-12-20'], 'b keeps its own later date')
  // Unusable lead time: the header is null too, so the undated line stays undated (no borrowed date).
  const nullHeader = { ...po, expectedDelivery: null }
  const undated = [
    { ...base, productId: 'a', expectedDelivery: new Date('2026-12-05T00:00:00.000Z'), po: nullHeader },
    { ...base, productId: 'b', expectedDelivery: null, po: nullHeader },
  ]
  assert.equal(inboundArrivalsByProduct(undated).has('b'), false, 'no arrival date is invented for b')
  assert.deepEqual([...undatedInboundProductIds(undated)], ['b'])
})

test('Ignore stockouts refuses a demand window over the cap: demand unadjusted, no snapshot query, a notice says so', async () => {
  const captured: { countArgs?: unknown } = {}
  const deps = stockoutFixture(captured)
  const on = await getReorderReport({ thresholdDays: 400, includeZero: true, ignoreStockouts: true }, { deps })
  const off = await getReorderReport({ thresholdDays: 400, includeZero: true }, { deps })
  assert.equal(captured.countArgs, undefined)
  assert.deepEqual(on.rows, off.rows)
  assert.ok(on.notices.some((notice) => notice.includes('longer than the 365 days')))
})

test('Ignore stockouts: a refused snapshot scan keeps demand unadjusted, says so, and does not fail the report', async () => {
  const captured: { countArgs?: unknown } = {}
  const base = stockoutFixture(captured)
  const refusing = {
    ...base,
    loadStockoutDayCounts: async () => { throw new SourceScanTooLargeError('Stockout snapshot rows', 50000, { rowCount: 50001 }) },
  }
  const on = await getReorderReport({ thresholdDays: 90, includeZero: true, ignoreStockouts: true }, { deps: refusing })
  const off = await getReorderReport({ thresholdDays: 90, includeZero: true }, { deps: base })
  assert.deepEqual(on.rows, off.rows)
  assert.ok(on.notices.some((notice) => notice.includes('too many inventory snapshot rows')))
  // under the limit the adjustment still applies
  const ok = await getReorderReport({ thresholdDays: 90, includeZero: true, ignoreStockouts: true }, { deps: base })
  assert.equal(ok.rows.find((row) => row.productId === 'p-1')!.averageDailyDemand, '1.5')
})
