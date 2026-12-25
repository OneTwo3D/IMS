import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

import { Prisma } from '@/app/generated/prisma/client'
import type { LandedCostServiceDeps } from '@/lib/domain/purchasing/landed-cost-service'

// The active chart CHANGES between reads: every read of the live settings returns the next connector.
let liveReads = 0
const chartFor = (connector: string) => ({ connector, inventoryAccount: `inv-${connector}`, transitAccount: `transit-${connector}` })

let loaded: Promise<typeof import('@/lib/domain/purchasing/landed-cost-service')> | undefined
// The active chart CHANGES between reads: every read of the live settings returns the next connector.
function load() {
  loaded ??= (async () => {
    const actualAccounting = await import('@/lib/accounting')
    mock.module('@/lib/accounting', {
      namedExports: { ...actualAccounting, getAccountingSettings: async () => chartFor(`connector-${++liveReads}`) },
    })
    return import('@/lib/domain/purchasing/landed-cost-service')
  })()
  return loaded
}

function poTx() {
  const po = {
    id: 'po-1', reference: 'PO-1', status: 'RECEIVED', subtotalBase: '1.00',
    lines: [{
      id: 'line-a', qty: '1', unitCostBase: '1.00', totalBase: '1.00', product: { weight: 1 },
      costLayers: [{ id: 'layer-a', unitCostBase: '1.00', receivedQty: '1', remainingQty: '0' }],
    }],
    freightCostLines: [{ amountBase: '0.10', distributionMethod: 'BY_QUANTITY' }],
    landedCostLinks: [],
  }
  return {
    purchaseOrder: { findUnique: async () => po },
    purchaseOrderLine: { update: async (a: unknown) => a },
    costLayer: { update: async (a: unknown) => a, findUnique: async () => ({ unitCostBase: '1', receivedQty: '1', remainingQty: '0' }) },
    costLayerSourceLine: { update: async () => ({}) },
    landedCostRevaluationRun: { create: async () => ({ id: 'audit-1' }) },
  }
}

test('every COGS reversal in one recalculation is asked of the SAME chart, even if the active connector changes between walks', async () => {
  const { recalculateDirectLandedCosts, queueLandedCostAdjustmentJournals } = await load()
  liveReads = 0
  const seen: Array<{ site: string; connector: unknown }> = []
  const deps = {
    getReturnedQtyForCostLayer: async () => new Prisma.Decimal(0),
    getSupplierReturnedQtyForCostLayer: async () => new Prisma.Decimal(0),
    getManufacturingConsumedQtyForCostLayer: async () => new Prisma.Decimal(0),
    getReversalConsumedQtyForCostLayer: async () => new Prisma.Decimal(0),
    getTransferConsumedQtyForCostLayer: async () => new Prisma.Decimal(0),
    getInTransitTransferLinesForCostLayer: async () => [],
    recordTransferTransitRevaluations: async () => {},
    // layer-a feeds out-1: so one root refresh AND one downstream (propagation) refresh run.
    getDependentOutputSourceLines: async (_tx: unknown, id: string) =>
      id === 'layer-a' ? [{ sourceLineId: 's1', outputCostLayerId: 'out-1', qty: new Prisma.Decimal(1) }] : [],
    updateSnapshotsForCostLayerChange: async () => 0,
    refreshShipmentCogsForCostLayerChange: async (_tx: unknown, layerId: string, opts: { accountingSettings?: { connector?: unknown } | null }) => {
      seen.push({ site: layerId, connector: opts.accountingSettings?.connector })
      return { shipmentsUpdated: 1, cogsRevaluationDelta: new Prisma.Decimal('0.05') }
    },
    refreshSalesOrderLineCogsForCostLayerChange: async () => 0,
    recordCostLayerRevaluation: async () => false,
    warnWeightFallback: () => {},
    warnWeightZeroLines: () => {},
  } as unknown as LandedCostServiceDeps

  const supplied = chartFor('supplied') as never
  const result = await recalculateDirectLandedCosts(poTx() as never, 'po-1', deps, { triggeredById: null, reason: 'direct_landed_cost_recalculation', accountingSettings: supplied })

  assert.deepEqual(seen.map((s) => s.site).sort(), ['layer-a', 'out-1'], 'a root refresh and a downstream refresh both ran')
  assert.equal(new Set(seen.map((s) => s.connector)).size, 1, 'root and downstream reversals saw one connector')
  assert.equal(liveReads, 0, 'the live chart (which changes on every read) was never consulted mid-recalculation')
  assert.equal(seen[0].connector, 'supplied')
  assert.equal(result.chart?.connector, seen[0].connector, 'the result carries the chart the reversals ran under')

  // The adjustment journals reuse that chart instead of re-reading a (by now different) live one.
  await queueLandedCostAdjustmentJournals({ ...result, inventoryTransitAdjustments: [], cogsAdjustments: [] })
  assert.equal(liveReads, 0, 'journals did not re-read the live chart when the recalculation carried one')
})

test('a caller-supplied chart is used as is and the live chart is never read', async () => {
  const { recalculateDirectLandedCosts } = await load()
  liveReads = 0
  const supplied = chartFor('supplied') as never
  const seen: unknown[] = []
  const deps = {
    getReturnedQtyForCostLayer: async () => new Prisma.Decimal(0),
    getSupplierReturnedQtyForCostLayer: async () => new Prisma.Decimal(0),
    getManufacturingConsumedQtyForCostLayer: async () => new Prisma.Decimal(0),
    getReversalConsumedQtyForCostLayer: async () => new Prisma.Decimal(0),
    getTransferConsumedQtyForCostLayer: async () => new Prisma.Decimal(0),
    getInTransitTransferLinesForCostLayer: async () => [],
    recordTransferTransitRevaluations: async () => {},
    getDependentOutputSourceLines: async () => [],
    updateSnapshotsForCostLayerChange: async () => 0,
    refreshShipmentCogsForCostLayerChange: async (_tx: unknown, _id: string, opts: { accountingSettings?: unknown }) => {
      seen.push(opts.accountingSettings)
      return { shipmentsUpdated: 0, cogsRevaluationDelta: new Prisma.Decimal(0) }
    },
    refreshSalesOrderLineCogsForCostLayerChange: async () => 0,
    recordCostLayerRevaluation: async () => false,
    warnWeightFallback: () => {},
    warnWeightZeroLines: () => {},
  } as unknown as LandedCostServiceDeps
  await recalculateDirectLandedCosts(poTx() as never, 'po-1', deps, { triggeredById: null, reason: 'direct_landed_cost_recalculation', accountingSettings: supplied })
  assert.deepEqual(seen, [supplied])
  assert.equal(liveReads, 0)
})
