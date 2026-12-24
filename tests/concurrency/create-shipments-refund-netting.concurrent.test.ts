import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * "Create Shipments" after a refund, against a real Postgres, through the app's own refund, reservation release,
 * allocation and shipment code. The release after a refund usually trims the allocation rows already, so the build must
 * not take the refunded units off them a second time; while the rows still hold them (release refused, failed or
 * pending) it must. Every case drafts, dispatches what was drafted and checks the order owes nothing.
 *
 * Offline: nothing is queued to a connector. Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

const SETTINGS: Array<[string, string]> = [
  ['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_cogs_account', '5000'], ['xero_inventory_account', '1200'],
  ['xero_allocated_inventory_account', '1210'], ['xero_unearned_revenue_account', '2100'], ['xero_sales_account', '4000'],
  ['xero_transit_account', '1300'], ['refund_returns_in_transit_enabled', 'false'],
]
const accountingSettings = {
  connector: 'xero', syncEnabled: true, salesAccount: '4000', shippingAccount: '4010', discountAccount: '', cogsAccount: '5000',
  inventoryRevaluationAccount: '', inventoryAccount: '1200', allocatedInventoryAccount: '1210', unearnedRevenueAccount: '2100',
  transitAccount: '1300', accountsReceivableAccount: '', accountsPayableAccount: '', realisedFxGainLossAccount: '',
  unrealisedFxGainLossAccount: '', manufacturingOverheadAccount: '', euVatIossAccount: '', euVatDdpAccount: '', euFeeAccount: '',
  roundingDifferenceAccount: '', paymentAccountMap: '{}', invoiceUrlTemplate: '', billUrlTemplate: '', reverseChargeSalesTaxType: '',
} as never

const ALL_COVERED = /All allocated lines are already covered by active shipments or refunds/

async function openRig() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  // The release goes through the app's own `autoAllocateOrder`, whose page revalidation has no request to run in here.
  mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: <T>(fn: T) => fn } })
  const [{ Prisma }, { db }, refunds, allocation, shipments, release, actions, outbox, bypass] = await Promise.all([
    import('@/app/generated/prisma/client'),
    import('@/lib/db'),
    import('@/lib/domain/sales/refund-service'),
    import('@/lib/domain/sales/allocation-service'),
    import('@/lib/domain/sales/shipment-service'),
    import('@/lib/domain/sales/post-refund-release'),
    import('@/app/actions/allocation'),
    import('@/lib/domain/sales/refund-reservation-release-outbox'),
    import('@/lib/internal-action-bypass'),
  ])
  return { Prisma, db, ...refunds, ...allocation, ...shipments, ...release, ...actions, ...outbox, ...bypass }
}
let rigPromise: ReturnType<typeof openRig> | undefined

type Options = {
  /** Units ordered on the one line. */
  ordered: number
  /** Sell a kit of P1 x1 + P2 x2 instead of the single product. */
  kit?: boolean
  /** The kit's component quantities, when not 1 and 2. */
  kitFactors?: number[]
  /** Kits (or units) in stock per warehouse, in warehouse order. */
  stock: number[]
}

async function scenario(options: Options) {
  const rig = await (rigPromise ??= openRig())
  const { Prisma, db } = rig
  const D = (v: string | number) => new Prisma.Decimal(String(v))
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
  const previous = await db.setting.findMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
  for (const [key, value] of SETTINGS) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  const warehouses: string[] = []
  for (let i = 0; i < Math.max(2, options.stock.length); i++) {
    warehouses.push((await db.warehouse.create({ data: { code: `CS${i}${suffix.slice(0, 7)}`, name: `netting ${i} ${suffix}` }, select: { id: true } })).id)
  }
  const returnWarehouseId = warehouses[warehouses.length - 1]!
  const factors = options.kit ? options.kitFactors ?? [1, 2] : [1]
  const leaves: string[] = []
  for (const [index] of factors.entries()) {
    leaves.push((await db.product.create({ data: { sku: `P${index + 1}-${suffix}`, name: `P${index + 1}`, type: 'SIMPLE' }, select: { id: true } })).id)
  }
  const sold = options.kit
    ? (await db.product.create({
        data: { sku: `KIT-${suffix}`, name: 'kit', type: 'KIT', productComponents: { create: leaves.map((componentId, i) => ({ componentId, qty: D(factors[i]!) })) } },
        select: { id: true },
      })).id
    : leaves[0]!
  const addStock = async (warehouseIndex: number, units: number) => {
    const warehouseId = warehouses[warehouseIndex]!
    for (const [i, productId] of leaves.entries()) {
      const qty = D(factors[i]!).mul(units)
      await db.costLayer.create({ data: { productId, warehouseId, receivedQty: qty, remainingQty: qty, unitCostBase: D(1) } })
      await db.stockLevel.upsert({
        where: { productId_warehouseId: { productId, warehouseId } },
        create: { productId, warehouseId, quantity: qty, reservedQty: D(0) },
        update: { quantity: { increment: qty } },
      })
    }
  }
  for (const [i, units] of options.stock.entries()) if (units > 0) await addStock(i, units)

  const total = 10 * options.ordered
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `CS-${suffix.slice(0, 8)}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: D(1),
      subtotalForeign: D(total), totalForeign: D(total), subtotalBase: D(total), taxBase: D(0), totalBase: D(total),
      accountingInvoiceId: `INV-${suffix}`, paidAt: new Date(),
      lines: { create: [{ productId: sold, description: 'netting test', qty: D(options.ordered), unitPriceForeign: D(10), unitPriceBase: D(10), taxForeign: D(0), taxBase: D(0), totalForeign: D(total), totalBase: D(total) }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const lineId = order.lines[0]!.id

  const allocate = async () => {
    const result = await rig.allocateSalesOrder(db, { orderId: order.id })
    assert.equal(result.success, true, `allocate (${JSON.stringify(result)})`)
  }

  /** A returned parcel of `units` of the sold unit, logged in the returns inbox and not yet restocked. */
  const logParcel = async (units: number) => {
    for (const [i, productId] of leaves.entries()) {
      await db.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `CS-${randomUUID()}`, orderId: order.id, productId, qty: D(factors[i]!).mul(units), warehouseId: returnWarehouseId, receivedAt: new Date(), status: 'NEW' } })
    }
  }

  let lastRefundId = ''
  let externalRefundId = Math.floor(Math.random() * 1_000_000_000)
  const refund = async (qty: number, returned = false) => {
    const result = await rig.createSalesOrderRefund(db, {
      orderId: order.id,
      lines: [{ lineId, productId: sold, description: 'netting test', qty, totalBase: qty * 10 }],
      reason: returned ? 'Customer return' : 'Cancelled units', creditNotePrefix: `CS${suffix.slice(0, 6)}-`,
      returnWarehouseId: returned ? returnWarehouseId : undefined, externalRefundId: ++externalRefundId,
      accountingSettings, activeAccountingConnector: 'xero',
    })
    assert.equal(result.success, true, `refund (${result.success ? '' : result.error})`)
    if (result.success) lastRefundId = result.createdRefund.id
  }

  /** The release a refund triggers, as the refund action runs it: a rebuild, or a trim of the unshipped units once a shipment exists. */
  const release = async (refundId = lastRefundId) => {
    const outcome = await rig.releaseReservationsAfterRefund(
      { orderId: order.id, eligible: true },
      {
        allocate: (orderId) => rig.autoAllocateOrder(orderId, {
          internalBypassToken: rig.INTERNAL_ACTION_BYPASS,
          refuseIfShipmentsExist: true,
          trimUnshippedWhenShipmentsExist: true,
          onReconciledInTx: async (tx) => { await rig.resolveRefundReservationReleaseOutbox(refundId, { client: tx }) },
        }),
        log: async () => {},
      },
    )
    assert.equal(outcome.reconciled, true, `release (${JSON.stringify(outcome)})`)
  }

  /** Allocated units of the sold item per warehouse (component rows divided by their factor, checked to agree). */
  const rows = async () => {
    const all = await db.orderAllocation.findMany({ where: { orderId: order.id }, select: { productId: true, warehouseId: true, qty: true } })
    const perLeaf = leaves.map((productId, i) => warehouses.map((warehouseId) =>
      all.filter((r) => r.productId === productId && r.warehouseId === warehouseId).reduce((s, r) => s + Number(r.qty), 0) / factors[i]!))
    for (const other of perLeaf.slice(1)) assert.deepEqual(other, perLeaf[0], 'component rows stay in proportion')
    return perLeaf[0]!
  }

  /** Create Shipments: the drafted units of the sold item, after checking each component is drafted in proportion. */
  const create = async () => {
    const { createdShipments } = await rig.confirmSalesOrderShipments(db, order.id)
    const drafted = await db.shipmentLine.findMany({ where: { shipmentId: { in: createdShipments.map((s) => s.id) } }, select: { productId: true, qty: true } })
    const perLeaf = leaves.map((productId, i) => drafted.filter((l) => l.productId === productId).reduce((s, l) => s + Number(l.qty), 0) / factors[i]!)
    for (const units of perLeaf) assert.equal(units, perLeaf[0], 'component drafts stay in proportion')
    return { shipments: createdShipments, units: perLeaf[0]! }
  }

  const ship = async (shipments: Array<{ id: string }>) => {
    for (const shipment of shipments) {
      for (const targetStatus of ['PICKING', 'PACKED', 'SHIPPED']) {
        const moved = await rig.transitionShipmentStatus(db, { shipmentId: shipment.id, targetStatus })
        assert.equal(moved.success, true, `${targetStatus} (${JSON.stringify(moved)})`)
      }
    }
  }

  /** Create Shipments drafts `units`; they dispatch, and then the order owes nothing and nothing more can be drafted. */
  const shipsExactly = async (units: number, releasePending = false) => {
    const built = await create()
    assert.equal(built.units, units, 'units drafted')
    // A release still pending holds the dispatch back; the drain runs it over the drafts, which must survive it.
    if (releasePending) await release()
    await ship(built.shipments)
    assert.equal(await rig.findOrderShipmentShortfall(db, order.id), null, 'the order is fully covered')
    await assert.rejects(() => rig.confirmSalesOrderShipments(db, order.id), ALL_COVERED)
  }

  const clean = async () => {
    const refundIds = (await db.salesOrderRefund.findMany({ where: { orderId: order.id }, select: { id: true } })).map((r) => r.id)
    const productIds = [...new Set([...leaves, sold])]
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: refundIds } } }).catch(() => {})
    await db.cogsSubledgerMovement.deleteMany({ where: { OR: [{ idempotencyKey: { startsWith: 'dispatch:' } }, { idempotencyKey: { startsWith: 'refund-unjournaled-return:' } }] } }).catch(() => {})
    await db.transitSubledgerMovement.deleteMany({ where: { sourceRef: { in: refundIds } } }).catch(() => {})
    await db.activityLog.deleteMany({ where: { entityId: { in: [order.id, ...refundIds] } } }).catch(() => {})
    await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: order.id } } }).catch(() => {})
    await db.wmsOperatorTask.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.returnExpectationLine.deleteMany({ where: { expectation: { orderId: order.id } } }).catch(() => {})
    await db.returnExpectation.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.cogsEntry.deleteMany({ where: { costLayer: { productId: { in: productIds } } } }).catch(() => {})
    await db.stockMovement.deleteMany({ where: { productId: { in: productIds } } }).catch(() => {})
    await db.costLayerSourceLine.deleteMany({ where: { costLayer: { productId: { in: productIds } } } }).catch(() => {})
    await db.costLayer.deleteMany({ where: { productId: { in: productIds } } }).catch(() => {})
    await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: order.id } } }).catch(() => {})
    await db.salesOrderRefund.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.shipmentLine.deleteMany({ where: { shipment: { orderId: order.id } } }).catch(() => {})
    await db.shipment.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.orderAllocation.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.salesOrderLine.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.salesOrder.delete({ where: { id: order.id } }).catch(() => {})
    assert.equal(await db.salesOrder.count({ where: { id: order.id } }), 0, 'the order is gone')
    await db.stockLevel.deleteMany({ where: { productId: { in: productIds } } }).catch(() => {})
    await db.productComponent.deleteMany({ where: { productId: sold } }).catch(() => {})
    await db.warehouse.deleteMany({ where: { id: { in: warehouses } } }).catch(() => {})
    for (const id of [...productIds].reverse()) await db.product.delete({ where: { id } }).catch(() => {})
    await db.setting.deleteMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
    for (const row of previous) await db.setting.create({ data: { key: row.key, value: row.value } })
  }

  /** Create Shipments must be refused as fully covered and leave no draft behind, of any quantity. */
  const createRefused = async () => {
    await assert.rejects(() => rig.confirmSalesOrderShipments(db, order.id), ALL_COVERED)
    assert.equal(await db.shipment.count({ where: { orderId: order.id, status: 'PENDING' } }), 0, 'no draft shipment')
  }

  return { createRefused, orderId: order.id, allocate, addStock, refund, logParcel, release, rows, create, ship, shipsExactly, clean }
}
type Scenario = Awaited<ReturnType<typeof scenario>>

async function withOrder(options: Options, body: (s: Scenario) => Promise<void>) {
  const s = await scenario(options)
  try {
    await s.allocate()
    await body(s)
  } finally {
    await s.clean()
  }
}

test.after(async () => {
  if (skip) return
  const { db } = await import('@/lib/db')
  await db.$disconnect()
})

test('rows the release already trimmed are drafted in full', { skip }, async () => {
  await withOrder({ ordered: 5, stock: [5] }, async (s) => {
    await s.refund(1)
    await s.release()
    assert.deepEqual(await s.rows(), [4, 0])
    await s.shipsExactly(4)
  })
})

test('rows still holding the refunded units (release not done) are netted', { skip }, async () => {
  await withOrder({ ordered: 5, stock: [5] }, async (s) => {
    await s.refund(1)
    assert.deepEqual(await s.rows(), [5, 0])
    await s.shipsExactly(4, true)
  })
})

test('partly trimmed rows: only the units the rows still hold too many are netted', { skip }, async () => {
  await withOrder({ ordered: 5, stock: [5] }, async (s) => {
    await s.refund(1)
    await s.release()
    await s.refund(1)
    assert.deepEqual(await s.rows(), [4, 0])
    await s.shipsExactly(3, true)
  })
})

test('two refunds, both released', { skip }, async () => {
  await withOrder({ ordered: 5, stock: [5] }, async (s) => {
    await s.refund(1)
    await s.release()
    await s.refund(2)
    await s.release()
    assert.deepEqual(await s.rows(), [2, 0])
    await s.shipsExactly(2)
  })
})

test('a draft built before the refund is rebuilt at what is still owed', { skip }, async () => {
  await withOrder({ ordered: 5, stock: [5] }, async (s) => {
    assert.equal((await s.create()).units, 5)
    await s.refund(1)
    await s.release()
    await s.shipsExactly(4)
  })
})

for (const released of [true, false]) {
  const state = released ? 'released' : 'release not done'

  test(`refund after a part shipment, ${state}`, { skip }, async () => {
    await withOrder({ ordered: 5, stock: [2] }, async (s) => {
      await s.ship((await s.create()).shipments)
      await s.addStock(0, 3)
      await s.allocate()
      await s.refund(1)
      if (released) await s.release()
      assert.deepEqual(await s.rows(), [released ? 4 : 5, 0])
      await s.shipsExactly(2, !released)
    })
  })

  test(`shipped units refunded with a return do not reduce what is still owed, ${state}`, { skip }, async () => {
    await withOrder({ ordered: 5, stock: [3] }, async (s) => {
      await s.ship((await s.create()).shipments)
      await s.addStock(0, 2)
      await s.allocate()
      // The parcel is logged first: a shop refund without one would cancel an unshipped unit instead.
      await s.logParcel(1)
      await s.refund(1, true)
      if (released) await s.release()
      assert.deepEqual(await s.rows(), [5, 0])
      await s.shipsExactly(2, !released)
    })
  })

  test(`kit with components, ${state}`, { skip }, async () => {
    await withOrder({ ordered: 5, kit: true, stock: [5] }, async (s) => {
      await s.refund(1)
      if (released) await s.release()
      assert.deepEqual(await s.rows(), [released ? 4 : 5, 0])
      await s.shipsExactly(4, !released)
    })
  })

  for (const stock of [[3, 2], [2, 3]]) {
    // With the release not done, the drafts have to survive it: the build reduces the same warehouse the release will.
    test(`rows in two warehouses holding ${stock.join(' and ')}, ${state}`, { skip }, async () => {
      await withOrder({ ordered: 5, stock }, async (s) => {
        assert.deepEqual(await s.rows(), stock)
        await s.refund(1)
        if (released) await s.release()
        assert.equal((await s.rows()).reduce((a, b) => a + b, 0), released ? 4 : 5)
        await s.shipsExactly(4, !released)
      })
    })
  }

  test(`an under-allocated line keeps everything it holds, ${state}`, { skip }, async () => {
    await withOrder({ ordered: 5, stock: [3] }, async (s) => {
      await s.refund(1)
      if (released) await s.release()
      assert.deepEqual(await s.rows(), [3, 0])
      const built = await s.create()
      assert.equal(built.units, 3, 'units drafted')
    })
  })
}

// A component quantity of 0.3333 leaves open rows whose subtraction is not exact in floating point.
for (const { ordered, shipped, refunded } of [
  { ordered: 5, shipped: 4, refunded: 2 },
  { ordered: 5, shipped: 4, refunded: 5 },
  { ordered: 3, shipped: 1, refunded: 3 },
  { ordered: 5, shipped: 4, refunded: 1 },
  { ordered: 3, shipped: 1, refunded: 2 },
]) {
  test(`fractional kit, order ${ordered}, ${shipped} shipped, ${refunded} refunded, release not done: nothing is drafted`, { skip }, async () => {
    await withOrder({ ordered, kit: true, kitFactors: [1, 0.3333], stock: [shipped] }, async (s) => {
      await s.ship((await s.create()).shipments)
      await s.addStock(0, ordered - shipped)
      await s.allocate()
      await s.refund(refunded)
      await s.createRefused()
    })
  })
}

test('a full refund is still refused: rows released', { skip }, async () => {
  await withOrder({ ordered: 5, stock: [5] }, async (s) => {
    await s.refund(5)
    await s.release()
    await assert.rejects(() => s.create(), /No allocations to confirm/)
  })
})

test('a full refund is still refused: rows still held', { skip }, async () => {
  await withOrder({ ordered: 5, stock: [5] }, async (s) => {
    await s.refund(5)
    assert.deepEqual(await s.rows(), [5, 0])
    await assert.rejects(() => s.create(), ALL_COVERED)
  })
})
