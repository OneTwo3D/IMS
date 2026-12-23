import assert from 'node:assert/strict'
import test from 'node:test'

import { buildRefundFallbackReturnRows } from '@/lib/domain/sales/refund-service'

/**
 * A refund of a PARTLY shipped line returns whole refunded units, not the shipped/ordered fraction of them. Fake client, no database.
 */
type Fixture = { ordered: number; shipped: Record<string, number>; factors?: Record<string, number> }

function client({ ordered, shipped, factors }: Fixture) {
  const productId = factors ? 'K' : 'P'
  const order = {
    lines: [{
      id: 'L', productId, description: 'x', qty: ordered, totalBase: ordered * 10,
      fulfillmentRequirements: factors
        ? { version: 1, productId, graphVersion: 0, capturedAt: '2026-01-01T00:00:00.000Z', requirements: Object.entries(factors).map(([id, f]) => ({ productId: id, factor: String(f) })) }
        : null,
    }],
    allocations: [],
    shipments: [{
      id: 'S1',
      lines: Object.entries(shipped).map(([id, qty]) => ({
        id: `SL-${id}`, lineId: 'L', productId: id, qty, costLayerSnapshot: [{ costLayerId: `cl-${id}`, qty: String(qty), unitCostBase: '4' }],
      })),
    }],
    refunds: [],
  }
  return {
    salesOrder: { findUnique: async () => order },
    stockMovement: { findMany: async () => [], findUnique: async () => null },
    costLayer: { findMany: async () => [] },
    product: { findMany: async () => [] },
  }
}

async function rows(fixture: Fixture, qty: number, skipUnshipped: boolean) {
  const lines = [{ lineId: 'L', productId: fixture.factors ? 'K' : 'P', description: 'x', qty, totalBase: qty * 10, unitPriceBase: 10, lineKind: 'sale' as const }]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const built = await buildRefundFallbackReturnRows(client(fixture) as any, 'O1', lines as any, undefined, { skipUnshipped })
  return Object.fromEntries(built.map((row) => [row.productId, row.qty]))
}

for (const skipUnshipped of [false, true]) {
  const path = skipUnshipped ? 'storefront' : 'operator'
  test(`${path}: 3 of 5 shipped, refund 1 returns one whole unit`, async () => {
    assert.deepEqual(await rows({ ordered: 5, shipped: { P: 3 } }, 1, skipUnshipped), { P: 1 })
  })
  test(`${path}: a refund larger than what shipped returns only what shipped`, async () => {
    assert.deepEqual(await rows({ ordered: 5, shipped: { P: 3 } }, 4, skipUnshipped), { P: 3 })
  })
  test(`${path}: a fully shipped line returns the refunded quantity`, async () => {
    assert.deepEqual(await rows({ ordered: 5, shipped: { P: 5 } }, 2, skipUnshipped), { P: 2 })
  })
  test(`${path}: a partly shipped kit returns the pinned recipe per refunded kit`, async () => {
    assert.deepEqual(await rows({ ordered: 2, shipped: { A: 1, B: 2 }, factors: { A: 1, B: 2 } }, 1, skipUnshipped), { A: 1, B: 2 })
  })
  test(`${path}: a fully shipped kit returns the pinned recipe per refunded kit`, async () => {
    assert.deepEqual(await rows({ ordered: 2, shipped: { A: 2, B: 4 }, factors: { A: 1, B: 2 } }, 1, skipUnshipped), { A: 1, B: 2 })
  })
}

// A second line M, a kit with an unreadable recipe pin, on the same order: only a refund that touches M cares.
function withBrokenKit(adopted = 0) {
  const base = client({ ordered: 5, shipped: { P: 3 } })
  return {
    ...base,
    salesOrder: {
      findUnique: async () => {
        const order = await base.salesOrder.findUnique()
        return {
          ...order,
          lines: [...order.lines, { id: 'M', productId: 'K', description: 'kit', qty: 2, totalBase: 20, fulfillmentRequirements: { version: 99 } }],
          shipments: [...order.shipments, { id: 'S2', lines: [{ id: 'SL-KA', lineId: 'M', productId: 'A', qty: 1, costLayerSnapshot: [{ costLayerId: 'cl-A', qty: '1', unitCostBase: '4' }] }] }],
          refunds: adopted > 0
            ? [{
                id: 'R1', returnWarehouseId: null, returnShipmentQty: null, returnExpectation: null,
                inboxAdoptions: [{ qty: adopted, inbox: { productId: 'P' } }],
                lines: [{ id: 'RL1', productId: 'P', description: 'x', qty: adopted, totalBase: 10, unitPriceBase: 10, salesOrderLineId: 'L' }],
              }]
            : [],
        }
      },
    },
  }
}

async function brokenKitRows(fake: ReturnType<typeof withBrokenKit>, line: { lineId: string; productId: string; qty: number }, skipUnshipped: boolean) {
  const lines = [{ ...line, description: 'x', totalBase: line.qty * 10, unitPriceBase: 10, lineKind: 'sale' as const }]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const built = await buildRefundFallbackReturnRows(fake as any, 'O1', lines as any, undefined, { skipUnshipped })
  return Object.fromEntries(built.map((row) => [row.productId, row.qty]))
}

for (const skipUnshipped of [false, true]) {
  const path = skipUnshipped ? 'storefront' : 'operator'
  test(`${path}: an unreadable recipe on a line that is not refunded does not fail the refund`, async () => {
    assert.deepEqual(await brokenKitRows(withBrokenKit(), { lineId: 'L', productId: 'P', qty: 1 }, skipUnshipped), { P: 1 })
  })
  test(`${path}: an unreadable recipe on the refunded line keeps the shipped ratio`, async () => {
    assert.deepEqual(await brokenKitRows(withBrokenKit(), { lineId: 'M', productId: 'K', qty: 1 }, skipUnshipped), { A: 0.5 })
  })
  test(`${path}: units an earlier refund adopted from the returns inbox are not returned again`, async () => {
    assert.deepEqual(await brokenKitRows(withBrokenKit(1), { lineId: 'L', productId: 'P', qty: 3 }, skipUnshipped), { P: 2 })
  })
}
