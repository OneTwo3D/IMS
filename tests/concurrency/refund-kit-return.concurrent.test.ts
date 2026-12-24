import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * A refund that returns a KIT puts EVERY component back, against a real Postgres, through the app's own allocation,
 * shipment, daily batch, refund and arrival code. One refund line of a kit returns several products, so a movement is
 * unique per refund line AND product.
 *
 * The kit is C1 x1 (cost 2) + C2 x2 (cost 1): three kits are 3 x C1 and 6 x C2, 12.00 of stock in all.
 *
 * Offline: the batch only writes PENDING sync-log rows (marked SYNCED here, standing for the connector) and the refund
 * service only RETURNS its syncs. Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

const SWITCH = 'refund_returns_in_transit_enabled'
const SETTINGS: Array<[string, string]> = [
  ['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_cogs_account', '5000'], ['xero_inventory_account', '1200'],
  ['xero_allocated_inventory_account', '1210'], ['xero_unearned_revenue_account', '2100'], ['xero_sales_account', '4000'],
  ['xero_transit_account', '1300'], [SWITCH, 'false'], ['refund_delete_enabled', 'true'],
]
const accountingSettings = {
  connector: 'xero', syncEnabled: true, salesAccount: '4000', shippingAccount: '4010', discountAccount: '', cogsAccount: '5000',
  inventoryRevaluationAccount: '', inventoryAccount: '1200', allocatedInventoryAccount: '1210', unearnedRevenueAccount: '2100',
  transitAccount: '1300', accountsReceivableAccount: '', accountsPayableAccount: '', realisedFxGainLossAccount: '',
  unrealisedFxGainLossAccount: '', manufacturingOverheadAccount: '', euVatIossAccount: '', euVatDdpAccount: '', euFeeAccount: '',
  roundingDifferenceAccount: '', paymentAccountMap: '{}', invoiceUrlTemplate: '', billUrlTemplate: '', reverseChargeSalesTaxType: '',
} as never

const BATCH_TYPES = ['DAILY_BATCH_REVENUE_DEFERRAL', 'DAILY_BATCH_INVENTORY_ALLOC', 'DAILY_BATCH_GROUP_B'] as const
const KITS = 3

type JournalLine = { accountCode: string; debit?: number; credit?: number }

async function openRig() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const [{ Prisma }, { db }, refunds, { allocateSalesOrder }, shipments, { runDailyBatchSync }, { restockWmsReturnInboxTx }, { deleteSalesOrderRefund }] = await Promise.all([
    import('@/app/generated/prisma/client'),
    import('@/lib/db'),
    import('@/lib/domain/sales/refund-service'),
    import('@/lib/domain/sales/allocation-service'),
    import('@/lib/domain/sales/shipment-service'),
    import('@/lib/connectors/xero/daily-sync'),
    import('@/lib/domain/inventory/wms-return-restock'),
    import('@/lib/domain/sales/refund-delete-service'),
  ])
  return { Prisma, db, ...refunds, allocateSalesOrder, ...shipments, runDailyBatchSync, restockWmsReturnInboxTx, deleteSalesOrderRefund }
}
type Rig = Awaited<ReturnType<typeof openRig>>

/** An order of 3 kits (and, with `looseC1`, a separate line of that many C1), allocated, shipped and journaled by the app. */
async function scenario(rig: Rig, options: { looseC1?: number; journal?: boolean; spare?: number; returnToMain?: boolean } = {}) {
  const { Prisma, db } = rig
  const D = (v: string | number) => new Prisma.Decimal(String(v))
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
  const previous = await db.setting.findMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
  for (const [key, value] of SETTINGS) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  await db.accountingSyncLog.deleteMany({ where: { type: { in: [...BATCH_TYPES] } } })
  const main = await db.warehouse.create({ data: { code: `KM${suffix.slice(0, 8)}`, name: `kit main ${suffix}` }, select: { id: true } })
  const returns = await db.warehouse.create({ data: { code: `KR${suffix.slice(0, 8)}`, name: `kit returns ${suffix}` }, select: { id: true } })
  const component = async (tag: string, cost: number, stock: number) => {
    const product = await db.product.create({ data: { sku: `${tag}-${suffix}`, name: tag, type: 'SIMPLE' }, select: { id: true } })
    await db.costLayer.create({ data: { productId: product.id, warehouseId: main.id, receivedQty: D(stock), remainingQty: D(stock), unitCostBase: D(cost) } })
    await db.stockLevel.create({ data: { productId: product.id, warehouseId: main.id, quantity: D(stock), reservedQty: D(0) } })
    return product.id
  }
  const loose = options.looseC1 ?? 0
  const spare = options.spare ?? 0
  const c1 = await component('C1', 2, KITS + loose + spare)
  const c2 = await component('C2', 1, KITS * 2 + spare)
  const returnWarehouseId = options.returnToMain ? main.id : returns.id
  const kit = await db.product.create({
    data: { sku: `KIT-${suffix}`, name: 'kit', type: 'KIT', productComponents: { create: [{ componentId: c1, qty: D(1) }, { componentId: c2, qty: D(2) }] } },
    select: { id: true },
  })
  const line = (productId: string, qty: number) => ({ productId, description: 'kit test', qty: D(qty), unitPriceForeign: D(10), unitPriceBase: D(10), taxForeign: D(0), taxBase: D(0), totalForeign: D(10 * qty), totalBase: D(10 * qty) })
  const total = 10 * (KITS + loose)
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `KT-${suffix.slice(0, 8)}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: D(1),
      subtotalForeign: D(total), totalForeign: D(total), subtotalBase: D(total), taxBase: D(0), totalBase: D(total),
      accountingInvoiceId: `INV-${suffix}`, paidAt: new Date(),
      lines: { create: [line(kit.id, KITS), ...(loose ? [line(c1, loose)] : [])] },
    },
    select: { id: true, lines: { select: { id: true, productId: true } } },
  })
  const kitLineId = order.lines.find((l) => l.productId === kit.id)!.id
  const looseLineId = order.lines.find((l) => l.productId === c1)?.id

  const allocated = await rig.allocateSalesOrder(db, { orderId: order.id })
  assert.equal(allocated.success, true, `allocate (${JSON.stringify(allocated)})`)
  const { createdShipments } = await rig.confirmSalesOrderShipments(db, order.id)
  for (const shipment of createdShipments) {
    for (const targetStatus of ['PICKING', 'PACKED', 'SHIPPED']) {
      const moved = await rig.transitionShipmentStatus(db, { shipmentId: shipment.id, targetStatus })
      assert.equal(moved.success, true, `${targetStatus} (${JSON.stringify(moved)})`)
    }
  }
  if (options.journal !== false) {
    const run = await rig.runDailyBatchSync()
    assert.deepEqual(run.errors, [], 'the batch ran clean')
    await db.accountingSyncLog.updateMany({ where: { type: { in: [...BATCH_TYPES] } }, data: { status: 'SYNCED' } })
  }

  const productIds = [c1, c2, kit.id]
  let externalRefundId = Math.floor(Math.random() * 1_000_000_000)
  type Item = { lineId: string; productId: string; qty: number }
  const request = (items: Item[], settings: typeof accountingSettings = accountingSettings, dialog = false, client: typeof db = db) => rig.createSalesOrderRefund(client, {
    orderId: order.id,
    lines: items.map((item) => ({ lineId: item.lineId, productId: item.productId, description: 'kit test', qty: item.qty, totalBase: item.qty * 10 })),
    reason: 'Customer return', creditNotePrefix: `KT${suffix.slice(0, 6)}-`, returnWarehouseId, externalRefundId: dialog ? undefined : ++externalRefundId,
    accountingSettings: settings, activeAccountingConnector: 'xero',
  })
  const refund = async (items: Item[]) => {
    const result = await request(items)
    assert.equal(result.success, true, `refund (${result.success ? '' : result.error})`)
    if (!result.success) throw new Error('unreachable')
    assert.equal(result.accountingWarning, undefined)
    return result
  }
  /** A refund whose accounting staging fails once, so nothing is restocked until the retry. */
  const refundFailingStaging = async (items: Item[]) => {
    const broken = new Proxy(accountingSettings as object, {
      get: (target, key) => { if (key === 'inventoryAccount' || key === 'unearnedRevenueAccount') throw new Error('settings unavailable'); return Reflect.get(target, key) },
    }) as never
    const result = await request(items, broken)
    assert.equal(result.success, true, `refund (${result.success ? '' : result.error})`)
    if (!result.success) throw new Error('unreachable')
    assert.notEqual(result.accountingWarning, undefined, 'the staging failed')
    return result.createdRefund.id
  }

  /** What one account is debited, net, by the journals a refund returned (the credit note aside). */
  const debited = (syncs: Array<{ type: string; payload: unknown }>, account: string) => syncs
    .filter((sync) => sync.type !== 'CREDIT_NOTE')
    .flatMap((sync) => (sync.payload as { lines?: JournalLine[] }).lines ?? [])
    .filter((l) => l.accountCode === account)
    .reduce((sum, l) => sum + (l.debit ?? 0) - (l.credit ?? 0), 0)

  /** Everything the returns warehouse holds, per component: the movements, the stock level and the cost layers. */
  const returned = async () => Object.fromEntries(await Promise.all(([['c1', c1], ['c2', c2]] as const).map(async ([name, productId]) => {
    const movements = await db.stockMovement.findMany({ where: { productId, type: 'RETURN_INBOUND', toWarehouseId: returns.id }, select: { qty: true, totalValueBase: true } })
    const level = await db.stockLevel.findUnique({ where: { productId_warehouseId: { productId, warehouseId: returns.id } }, select: { quantity: true } })
    const layers = await db.costLayer.findMany({ where: { productId, warehouseId: returns.id }, select: { remainingQty: true, unitCostBase: true } })
    return [name, {
      movements: movements.length,
      moved: movements.reduce((s, m) => s + Number(m.qty), 0),
      movedValue: movements.reduce((s, m) => s + Number(m.totalValueBase), 0),
      level: Number(level?.quantity ?? 0),
      layerQty: layers.reduce((s, l) => s + Number(l.remainingQty), 0),
      layerValue: layers.reduce((s, l) => s + Number(l.remainingQty) * Number(l.unitCostBase), 0),
    }]
  }))) as Record<'c1' | 'c2', { movements: number; moved: number; movedValue: number; level: number; layerQty: number; layerValue: number }>

  const extraOrderIds: string[] = []
  /** Another order for the same component, allocated and packed in the main warehouse; the returned function ships it. */
  const packedOrder = async (productId: string) => {
    const other = await db.salesOrder.create({
      data: {
        orderNumber: `KD-${randomUUID().slice(0, 8)}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: D(1),
        subtotalForeign: D(10), totalForeign: D(10), subtotalBase: D(10), taxBase: D(0), totalBase: D(10), paidAt: new Date(),
        lines: { create: [line(productId, 1)] },
      },
      select: { id: true },
    })
    extraOrderIds.push(other.id)
    assert.equal((await rig.allocateSalesOrder(db, { orderId: other.id })).success, true)
    const { createdShipments } = await rig.confirmSalesOrderShipments(db, other.id)
    for (const targetStatus of ['PICKING', 'PACKED']) assert.equal((await rig.transitionShipmentStatus(db, { shipmentId: createdShipments[0]!.id, targetStatus })).success, true)
    return () => rig.transitionShipmentStatus(db, { shipmentId: createdShipments[0]!.id, targetStatus: 'SHIPPED' })
  }

  const clean = async () => {
    for (const id of extraOrderIds) {
      await db.shipmentLine.deleteMany({ where: { shipment: { orderId: id } } }).catch(() => {})
      await db.shipment.deleteMany({ where: { orderId: id } }).catch(() => {})
      await db.orderAllocation.deleteMany({ where: { orderId: id } }).catch(() => {})
      await db.salesOrderLine.deleteMany({ where: { orderId: id } }).catch(() => {})
      await db.salesOrder.delete({ where: { id } }).catch(() => {})
    }
    const refundIds = (await db.salesOrderRefund.findMany({ where: { orderId: order.id }, select: { id: true } })).map((r) => r.id)
    await db.accountingSyncLog.deleteMany({ where: { OR: [{ type: { in: [...BATCH_TYPES] } }, { referenceId: { in: refundIds } }] } }).catch(() => {})
    await db.cogsSubledgerMovement.deleteMany({ where: { OR: [{ idempotencyKey: { startsWith: 'dispatch:' } }, { idempotencyKey: { startsWith: 'refund-unjournaled-return:' } }] } }).catch(() => {})
    await db.transitSubledgerMovement.deleteMany({ where: { sourceRef: { in: refundIds } } }).catch(() => {})
    await db.activityLog.deleteMany({ where: { entityId: { in: [order.id, ...refundIds] } } }).catch(() => {})
    await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: order.id } } }).catch(() => {})
    // Adoptions first: they reference the inbox rows and the refunds, and either left behind keeps the order for a later file's batch.
    const inboxIds = (await db.wmsReturnsInbox.findMany({ where: { orderId: order.id }, select: { id: true } })).map((r) => r.id)
    await db.salesOrderRefundInboxAdoption.deleteMany({ where: { inboxId: { in: inboxIds } } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: inboxIds } } })
    await db.wmsOperatorTask.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.wmsReturnsInbox.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.salesOrderRefundDeletion.deleteMany({ where: { orderId: order.id } }).catch(() => {})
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
    assert.equal(await db.salesOrder.count({ where: { id: order.id } }), 0, 'the order is gone: a leftover is journaled by the next file\'s batch run')
    await db.stockLevel.deleteMany({ where: { productId: { in: productIds } } }).catch(() => {})
    await db.productComponent.deleteMany({ where: { productId: kit.id } }).catch(() => {})
    await db.warehouse.deleteMany({ where: { id: { in: [main.id, returns.id] } } }).catch(() => {})
    for (const id of [...productIds].reverse()) await db.product.delete({ where: { id } }).catch(() => {})
    await db.setting.deleteMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
    for (const row of previous) await db.setting.create({ data: { key: row.key, value: row.value } })
  }

  return { rig, db, orderId: order.id, returnsId: returns.id, c1, c2, kitLineId, looseLineId, kitId: kit.id, request, packedOrder, mainId: main.id, refund, refundFailingStaging, debited, returned, clean }
}
type Scenario = Awaited<ReturnType<typeof scenario>>

async function withOrder(options: Parameters<typeof scenario>[1], body: (s: Scenario) => Promise<void>) {
  const rig = await openRig()
  let s: Scenario | undefined
  try {
    s = await scenario(rig, options)
    await body(s)
  } finally {
    await s?.clean()
  }
}

test.after(async () => {
  if (skip) return
  const { db } = await import('@/lib/db')
  await db.$disconnect()
})

const whole = (qty1: number, qty2: number, movements1 = 1, movements2 = 1) => ({
  c1: { movements: movements1, moved: qty1, movedValue: qty1 * 2, level: qty1, layerQty: qty1, layerValue: qty1 * 2 },
  c2: { movements: movements2, moved: qty2, movedValue: qty2, level: qty2, layerQty: qty2, layerValue: qty2 },
})
const kitItem = (s: Scenario, qty: number) => ({ lineId: s.kitLineId, productId: s.kitId, qty })

test('a returned kit puts BOTH components back, and the layers are worth what the ledger returns to Inventory', { skip }, async () => {
  await withOrder({}, async (s) => {
    const result = await s.refund([kitItem(s, KITS)])
    assert.deepEqual(await s.returned(), whole(3, 6))
    assert.equal(s.debited(result.accountingSyncs, '1200'), 12)
    assert.deepEqual(result.returnedRows.map((r) => r.qty).sort(), [3, 6])
    assert.equal(await s.db.activityLog.count({ where: { entityId: result.createdRefund.id, action: 'refund_return_deduped' } }), 0)
  })
})

test('a partial return of a kit puts both components back for that kit, and later refunds the rest', { skip }, async () => {
  await withOrder({}, async (s) => {
    const first = await s.refund([kitItem(s, 1)])
    assert.deepEqual(await s.returned(), whole(1, 2))
    assert.equal(s.debited(first.accountingSyncs, '1200'), 4)
    await s.db.salesOrderRefund.update({ where: { id: first.createdRefund.id }, data: { accountingRetryRequired: false } })
    const second = await s.refund([kitItem(s, 2)])
    assert.deepEqual(await s.returned(), whole(3, 6, 2, 2))
    assert.equal(s.debited(second.accountingSyncs, '1200'), 8)
  })
})

test('a kit and one of its components on separate lines of one order all come back', { skip }, async () => {
  await withOrder({ looseC1: 2 }, async (s) => {
    const result = await s.refund([kitItem(s, KITS), { lineId: s.looseLineId!, productId: s.c1, qty: 2 }])
    assert.deepEqual(await s.returned(), whole(5, 6, 2, 1))
    assert.equal(s.debited(result.accountingSyncs, '1200'), 16)
  })
})

test('returns in transit: both components of a kit arrive and clear the 12.00 out of Stock in Transit', { skip }, async () => {
  await withOrder({}, async (s) => {
    const { db, rig } = s
    await db.setting.update({ where: { key: SWITCH }, data: { value: 'true' } })
    const result = await s.refund([kitItem(s, KITS)])
    assert.equal(result.returnedRows.length, 0)
    assert.equal(s.debited(result.accountingSyncs, '1300'), 12)
    const journal = result.accountingSyncs.find((sync) => sync.type === 'COGS_REVERSAL')!
    // What queuing the refund's journal does, standing for the connector having posted it.
    await db.accountingSyncLog.create({
      data: { connector: 'xero', type: 'COGS_REVERSAL', status: 'SYNCED', referenceType: 'SalesOrderRefund', referenceId: result.createdRefund.id, payload: { ...(journal.payload as object), _idempotencyKey: journal.idempotencyKey } },
    })
    await rig.recordRefundTransitFromSync(db, journal, { queued: true })
    for (const [productId, qty] of [[s.c1, 3], [s.c2, 6]] as const) {
      const inbox = await db.wmsReturnsInbox.create({
        data: { connector: 'mintsoft', externalReturnId: `kit-${productId}`, orderId: s.orderId, productId, qty: new rig.Prisma.Decimal(qty), warehouseId: s.returnsId, status: 'NEW' },
        select: { id: true },
      })
      await db.$transaction((tx) => rig.restockWmsReturnInboxTx(tx, { id: inbox.id, warehouseId: s.returnsId }, { receiptAccounting: { connector: 'xero', syncEnabled: true }, conditionCheck: false, connector: 'mintsoft', connectorLabel: 'Mintsoft' }))
    }
    assert.deepEqual(await s.returned(), whole(3, 6))
    const transit = await db.transitSubledgerMovement.aggregate({ where: { sourceRef: result.createdRefund.id }, _sum: { baseDelta: true } })
    assert.equal(Number(transit._sum.baseDelta), 0, 'nothing left in transit')
  })
})

test('a retried refund restocks both components once', { skip }, async () => {
  await withOrder({}, async (s) => {
    const refundId = await s.refundFailingStaging([kitItem(s, KITS)])
    assert.equal((await s.returned()).c1.moved, 0)
    const retry = () => s.rig.retrySalesOrderRefundAccounting(s.db, { refundId, accountingSettings, activeAccountingConnector: 'xero' })
    const first = await retry()
    assert.equal(first.success, true, first.success ? '' : first.error)
    assert.deepEqual(await s.returned(), whole(3, 6))
    await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired: true } })
    const second = await retry()
    assert.equal(second.success, true, second.success ? '' : second.error)
    assert.deepEqual(await s.returned(), whole(3, 6))
  })
})

test('a movement booked under the key without a product is not booked again by a retry', { skip }, async () => {
  await withOrder({}, async (s) => {
    const refundId = await s.refundFailingStaging([kitItem(s, KITS)])
    const line = await s.db.salesOrderRefundLine.findFirstOrThrow({ where: { refundId }, select: { id: true } })
    // What an earlier build left behind: component 1 only, keyed by refund, line and warehouse.
    await s.db.stockMovement.create({
      data: {
        type: 'RETURN_INBOUND', productId: s.c1, toWarehouseId: s.returnsId, qty: new s.rig.Prisma.Decimal(3), referenceType: 'SalesOrderRefund', referenceId: refundId,
        idempotencyKey: `RETURN_INBOUND:refund:${refundId}:line:${line.id}:warehouse:${s.returnsId}`,
      },
    })
    const result = await s.rig.retrySalesOrderRefundAccounting(s.db, { refundId, accountingSettings, activeAccountingConnector: 'xero' })
    assert.equal(result.success, true, result.success ? '' : result.error)
    assert.equal(await s.db.stockMovement.count({ where: { referenceId: refundId, type: 'RETURN_INBOUND' } }), 1, 'nothing booked on top of it')
    assert.equal((await s.returned()).c1.layerQty, 0)
  })
})

test('two simultaneous bookings of one kit return make exactly one set of movements', { skip }, async () => {
  await withOrder({}, async (s) => {
    const refundId = await s.refundFailingStaging([kitItem(s, KITS)])
    const line = await s.db.salesOrderRefundLine.findFirstOrThrow({ where: { refundId }, select: { id: true } })
    const params = {
      referenceType: 'SalesOrderRefund', referenceId: refundId, warehouseId: s.returnsId, note: 'Refund return',
      rows: [{ productId: s.c1, qty: 3, refundLineId: line.id, unitCostBase: 2 }, { productId: s.c2, qty: 6, refundLineId: line.id, unitCostBase: 1 }],
    }
    let release!: () => void
    const released = new Promise<void>((resolve) => { release = resolve })
    let booked!: () => void
    const holding = new Promise<void>((resolve) => { booked = resolve })
    let firstPid = 0
    const first = s.db.$transaction(async (tx) => {
      firstPid = Number((await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid)
      await s.rig.applyReturnInboundStockTx(tx, params)
      booked()
      await released
    }, { timeout: 60_000, maxWait: 15_000 })
    await holding
    const second = s.db.$transaction((tx) => s.rig.applyReturnInboundStockTx(tx, params), { timeout: 60_000, maxWait: 15_000 })
    let blocked = false
    for (let i = 0; i < 200 && !blocked; i += 1) {
      const rows = await s.db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${firstPid}::int = ANY(pg_blocking_pids(pid))`
      blocked = rows[0].n > 0
      if (!blocked) await new Promise((resolve) => setTimeout(resolve, 25))
    }
    release()
    await Promise.all([first, second])
    assert.equal(blocked, true, 'PRECONDITION: the second booking is parked on the first one\'s key')
    assert.deepEqual(await s.returned(), whole(3, 6))
  })
})

test('deleting a kit refund takes back the stock and layers of both components', { skip }, async () => {
  await withOrder({ journal: false }, async (s) => {
    // Nothing journaled and no accounting settings, so the delete has no journal or credit note to unwind.
    const result = await s.rig.createSalesOrderRefund(s.db, {
      orderId: s.orderId, lines: [{ ...kitItem(s, KITS), description: 'kit test', totalBase: KITS * 10 }],
      reason: 'Recorded in error', returnWarehouseId: s.returnsId, creditNotePrefix: `KD${randomUUID().slice(0, 6)}-`,
    })
    assert.equal(result.success, true, result.success ? '' : result.error)
    if (!result.success) return
    assert.deepEqual(await s.returned(), whole(3, 6))
    const deleted = await s.rig.deleteSalesOrderRefund(s.db, { refundId: result.createdRefund.id, actorUserId: null, reason: 'recorded in error' })
    assert.equal(deleted.success, true, JSON.stringify(deleted))
    assert.deepEqual(await s.returned(), whole(0, 0, 0, 0))
  })
})

// A restock that fails must never leave accounting that can be released for stock nobody booked.

/** The next RETURN_INBOUND movement insert fails, once (a sequence is not rolled back with its transaction). */
async function failingOnce(s: Scenario, body: () => Promise<void>) {
  await s.db.$executeRawUnsafe('CREATE SEQUENCE IF NOT EXISTS test_return_failure')
  await s.db.$executeRawUnsafe('ALTER SEQUENCE test_return_failure RESTART')
  await s.db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_fail_return_once() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.type = 'RETURN_INBOUND' AND nextval('test_return_failure') = 1 THEN RAISE EXCEPTION 'forced return movement failure'; END IF; RETURN NEW; END $$`)
  await s.db.$executeRawUnsafe('CREATE TRIGGER test_fail_return_once BEFORE INSERT ON stock_movements FOR EACH ROW EXECUTE FUNCTION test_fail_return_once()')
  try {
    await body()
  } finally {
    await s.db.$executeRawUnsafe('DROP TRIGGER test_fail_return_once ON stock_movements')
    await s.db.$executeRawUnsafe('DROP FUNCTION test_fail_return_once()')
    await s.db.$executeRawUnsafe('DROP SEQUENCE test_return_failure')
  }
}
const retryOf = (s: Scenario, refundId: string) => s.rig.retrySalesOrderRefundAccounting(s.db, { refundId, accountingSettings, activeAccountingConnector: 'xero' })
const nothing = () => whole(0, 0, 0, 0)

for (const dialog of [false, true]) {
  for (const kind of ['kit', 'simple product'] as const) {
    test(`a ${dialog ? 'dialog' : 'storefront'} ${kind} refund whose restock fails once releases nothing, and the retry books stock and journals together`, { skip }, async () => {
      await withOrder({ looseC1: 2 }, async (s) => {
        const items = kind === 'kit' ? [kitItem(s, KITS)] : [{ lineId: s.looseLineId!, productId: s.c1, qty: 2 }]
        const expected = kind === 'kit' ? whole(3, 6) : whole(2, 0, 1, 0)
        const value = kind === 'kit' ? 12 : 4
        let refundId = ''
        await failingOnce(s, async () => {
          const result = await s.request(items, accountingSettings, dialog)
          assert.equal(result.success, true, result.success ? '' : result.error)
          if (!result.success) return
          refundId = result.createdRefund.id
          assert.match(result.accountingWarning ?? '', /forced return movement failure/)
          assert.deepEqual(result.accountingSyncs, [])
          assert.deepEqual(result.returnedRows, [])
        })
        assert.deepEqual(await s.returned(), nothing())
        const before = await s.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { accountingRetryRequired: true, accountingRetrySyncs: true } })
        assert.deepEqual(before, { accountingRetryRequired: true, accountingRetrySyncs: null })
        const retried = await retryOf(s, refundId)
        assert.equal(retried.success, true, retried.success ? '' : retried.error)
        if (!retried.success) return
        assert.deepEqual(await s.returned(), expected)
        assert.equal(s.debited(retried.accountingSyncs, '1200'), value)
        assert.equal(retried.returnedRows.reduce((sum, row) => sum + row.qty, 0), kind === 'kit' ? 9 : 2, 'reported, for the shop stock push and backorders')
        const again = await retryOf(s, refundId)
        assert.equal(again.success, true, again.success ? '' : again.error)
        if (again.success) assert.deepEqual(again.returnedRows, [])
        assert.deepEqual(await s.returned(), expected)
      })
    })
  }
}

test('with no accounting to follow, a failed restock records no refund at all, and doing it again books it once', { skip }, async () => {
  await withOrder({ journal: false }, async (s) => {
    await failingOnce(s, async () => {
      await assert.rejects(s.request([kitItem(s, KITS)], accountingSettings, true), /forced return movement failure/)
    })
    assert.equal(await s.db.salesOrderRefund.count({ where: { orderId: s.orderId } }), 0)
    assert.deepEqual(await s.returned(), nothing())
    const result = await s.request([kitItem(s, KITS)], accountingSettings, true)
    assert.equal(result.success, true, result.success ? '' : result.error)
    assert.deepEqual(await s.returned(), whole(3, 6))
  })
})

/** What an earlier build left when its separate restock transaction failed: the journals recorded, no stock, no restock record. */
async function loseRestock(s: Scenario, refundId: string) {
  await s.db.stockMovement.deleteMany({ where: { referenceId: refundId, type: 'RETURN_INBOUND' } })
  await s.db.costLayer.deleteMany({ where: { warehouseId: s.returnsId } })
  await s.db.stockLevel.deleteMany({ where: { warehouseId: s.returnsId } })
  await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { returnShipmentQty: s.rig.Prisma.DbNull } })
}
const unbooked = async (s: Scenario, refundId: string) => {
  const { collectAccountingInvariantRows, evaluateAccountingInvariantRows } = await import('@/lib/domain/accounting/invariants')
  const findings = evaluateAccountingInvariantRows(await collectAccountingInvariantRows(s.db as never))
  return findings.filter((f) => f.code === 'refund_return_stock_not_booked' && f.refundId === refundId).length
}

for (const dialog of [false, true]) {
  test(`recorded journals with the restock missing (${dialog ? 'dialog' : 'storefront'}): the retry books it before handing them back`, { skip }, async () => {
    await withOrder({}, async (s) => {
      const result = await s.request([kitItem(s, KITS)], accountingSettings, dialog)
      assert.equal(result.success, true, result.success ? '' : result.error)
      if (!result.success) return
      const refundId = result.createdRefund.id
      await loseRestock(s, refundId)
      await failingOnce(s, async () => {
        const failed = await retryOf(s, refundId)
        assert.equal(failed.success, false, 'the journals are held while the stock cannot be booked')
      })
      assert.deepEqual(await s.returned(), nothing())
      const retried = await retryOf(s, refundId)
      assert.equal(retried.success, true, retried.success ? '' : retried.error)
      if (!retried.success) return
      assert.equal(s.debited(retried.accountingSyncs, '1200'), 12)
      assert.deepEqual(retried.returnedRows.map((row) => row.qty).sort(), [3, 6])
      assert.deepEqual(await s.returned(), whole(3, 6))
      await retryOf(s, refundId)
      assert.deepEqual(await s.returned(), whole(3, 6))
    })
  })
}

test('a refund already released with its restock missing is reported by the accounting invariants', { skip }, async () => {
  await withOrder({}, async (s) => {
    const result = await s.refund([kitItem(s, KITS)])
    const refundId = result.createdRefund.id
    await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired: false } })
    assert.equal(await unbooked(s, refundId), 0, 'a restocked refund is not reported')
    await loseRestock(s, refundId)
    assert.equal(await unbooked(s, refundId), 1)
  })
})

/** The warehouse books returned units in through the returns inbox. */
async function arrive(s: Scenario, productId: string, qty: number) {
  const inbox = await s.db.wmsReturnsInbox.create({
    data: { connector: 'mintsoft', externalReturnId: `late-${randomUUID()}`, orderId: s.orderId, productId, qty: new s.rig.Prisma.Decimal(qty), warehouseId: s.returnsId, status: 'NEW' },
    select: { id: true },
  })
  await s.db.$transaction((tx) => s.rig.restockWmsReturnInboxTx(tx, { id: inbox.id, warehouseId: s.returnsId }, { receiptAccounting: { connector: 'xero', syncEnabled: true }, conditionCheck: false, connector: 'mintsoft', connectorLabel: 'Mintsoft' }))
}
const arrivedOnly = async (s: Scenario) => Object.values(await s.returned()).map((c) => [c.moved, c.level])

test('the warehouse restocked every unit before the retry: the retry adopts the arrival and books no second stock-in or reversal', { skip }, async () => {
  await withOrder({}, async (s) => {
    let refundId = ''
    await failingOnce(s, async () => {
      const result = await s.request([kitItem(s, KITS)])
      if (result.success) refundId = result.createdRefund.id
    })
    await arrive(s, s.c1, 3)
    await arrive(s, s.c2, 6)
    const retried = await retryOf(s, refundId)
    assert.equal(retried.success, true, retried.success ? '' : retried.error)
    if (!retried.success) return
    assert.deepEqual(await arrivedOnly(s), [[3, 3], [6, 6]])
    assert.equal(s.debited(retried.accountingSyncs, '1200'), 0)
    assert.equal(await s.db.salesOrderRefundInboxAdoption.count({ where: { refundId } }), 2)
    assert.equal(await s.db.activityLog.count({ where: { entityId: s.orderId, action: 'refund_adopted_returns_inbox' } }), 1)
    assert.deepEqual(retried.returnedRows, [])
  })
})

test('the warehouse restocked every unit after the journals were recorded: the retry refuses and books nothing', { skip }, async () => {
  await withOrder({}, async (s) => {
    const refundId = (await s.refund([kitItem(s, KITS)])).createdRefund.id
    await loseRestock(s, refundId)
    await arrive(s, s.c2, 6)
    await arrive(s, s.c1, 3)
    const before = await arrivedOnly(s)
    const retried = await retryOf(s, refundId)
    assert.equal(retried.success, false)
    assert.match(retried.success ? '' : retried.error, /IMS cannot match them to this refund\. Nothing was booked, so no unit is counted twice\./)
    assert.deepEqual(await arrivedOnly(s), before)
  })
})

test('the warehouse restocked only some units before the retry: the retry takes them over and books in the rest', { skip }, async () => {
  await withOrder({}, async (s) => {
    let refundId = ''
    await failingOnce(s, async () => {
      const result = await s.request([kitItem(s, KITS)])
      if (result.success) refundId = result.createdRefund.id
    })
    await arrive(s, s.c1, 3)
    const retried = await retryOf(s, refundId)
    assert.equal(retried.success, true, retried.success ? '' : retried.error)
    if (!retried.success) return
    // Component 1 came from the warehouse, component 2 from the refund; only the latter's cost is reversed here.
    assert.deepEqual(await arrivedOnly(s), [[3, 3], [6, 6]])
    assert.equal(s.debited(retried.accountingSyncs, '1200'), 6)
    assert.deepEqual(retried.returnedRows.map((row) => row.qty), [6])
    assert.equal(await s.db.salesOrderRefundInboxAdoption.count({ where: { refundId } }), 1)
  })
})

/** Staging sleeps where it writes the refund line's cost snapshot: after it has taken its locks, before it restocks. */
async function pausingStaging(s: Scenario, ms: number, body: (paused: () => Promise<void>) => Promise<void>) {
  await s.db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_pause_staging() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(${ms / 1000}); RETURN NEW; END $$`)
  await s.db.$executeRawUnsafe('CREATE TRIGGER test_pause_staging BEFORE UPDATE OF "costLayerSnapshot" ON sales_order_refund_lines FOR EACH ROW EXECUTE FUNCTION test_pause_staging()')
  try {
    await body(async () => {
      for (let i = 0; i < 400; i += 1) {
        const rows = await s.db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event = 'PgSleep'`
        if (rows[0].n > 0) return
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.fail('PRECONDITION: staging reached the pause')
    })
  } finally {
    await s.db.$executeRawUnsafe('DROP TRIGGER test_pause_staging ON sales_order_refund_lines')
    await s.db.$executeRawUnsafe('DROP FUNCTION test_pause_staging()')
  }
}

// Guards for the restock now made inside staging: a build that restocks in the refund's creation transaction cannot deadlock here, so these
// pass there too. On this build, without the stock rows locked before the cost layers, they deadlock.
// The deadlock detector runs after one second: the shorter pause makes the dispatch its victim without the lock order, the longer one the refund.
for (const ms of [500, 1600]) {
  for (const path of ['first attempt', 'retry'] as const) {
    test(`guard: a dispatch from the return warehouse during a refund's ${path} (${ms} ms in staging) waits for it: both succeed`, { skip }, async () => {
      await withOrder({ spare: 5, returnToMain: true }, async (s) => {
        const ship = await s.packedOrder(s.c1)
        const retryId = path === 'retry' ? await s.refundFailingStaging([kitItem(s, KITS)]) : null
        await pausingStaging(s, ms, async (paused) => {
          const refunding = retryId ? retryOf(s, retryId) : s.request([kitItem(s, KITS)])
          await paused()
          const [refunded, shipped] = await Promise.all([refunding, ship()])
          assert.equal(shipped.success, true, `dispatch (${JSON.stringify(shipped)})`)
          assert.equal(refunded.success, true, JSON.stringify(refunded))
          if (refunded.success && 'accountingWarning' in refunded) assert.equal(refunded.accountingWarning, undefined)
        })
        assert.equal(await s.db.stockMovement.count({ where: { productId: { in: [s.c1, s.c2] }, type: 'RETURN_INBOUND', toWarehouseId: s.mainId } }), 2)
      })
    })
  }
}

/** The client, with something done between the refund's own commit and the staging transaction that follows it. */
function beforeStaging(s: Scenario, between: () => Promise<void>) {
  let transactions = 0
  return new Proxy(s.db as object, {
    get: (target, key) => {
      if (key !== '$transaction') return Reflect.get(target, key)
      return async (...args: unknown[]) => {
        if (++transactions === 2) await between()
        return (s.db.$transaction as (...a: unknown[]) => unknown).apply(s.db, args)
      }
    },
  }) as Scenario['db']
}

for (const all of [true, false]) {
  test(`${all ? 'every unit' : 'some units'} scanned in between the refund and its staging ${all ? 'are adopted' : 'are taken over and the rest booked in'}: nothing is booked twice`, { skip }, async () => {
    await withOrder({}, async (s) => {
      const client = beforeStaging(s, async () => {
        await arrive(s, s.c1, 3)
        if (all) await arrive(s, s.c2, 6)
      })
      const result = await s.request([kitItem(s, KITS)], accountingSettings, false, client)
      assert.equal(result.success, true, result.success ? '' : result.error)
      if (!result.success) return
      assert.deepEqual(await arrivedOnly(s), [[3, 3], [6, 6]])
      assert.equal(result.accountingWarning, undefined)
      assert.equal(result.returnStockNotBooked, false)
      assert.deepEqual(result.returnedRows.map((row) => row.qty), all ? [] : [6])
      assert.equal(s.debited(result.accountingSyncs, '1200'), all ? 0 : 6)
      assert.equal(await s.db.activityLog.count({ where: { entityId: s.orderId, action: 'refund_adopted_returns_inbox' } }), 1)
    })
  })
}

// Units the warehouse restocked BEFORE the refund was recorded: the refund decided about them then. A shop refund adopts them
// (returns in transit off too), so where they cover everything it returns, no second stock-in is booked; where they cover only
// part, it books its own units all the same, and nothing is held or refused afterwards.
for (const full of [false, true]) {
  for (const path of ['first attempt', 'retry'] as const) {
    // With full cover the refund adopts when it is recorded, so there is no stock-in left to fail and retry.
    const title = full
      ? `every unit restocked before the refund is adopted (${path} variant): no second stock-in, order not blocked`
      : `one unit restocked before the refund does not hold its ${path}: booked as without that arrival, order not blocked`
    test(title, { skip }, async () => {
      await withOrder({}, async (s) => {
        await arrive(s, s.c1, full ? 3 : 1)
        if (full) await arrive(s, s.c2, 6)
        if (path === 'retry' && !full) {
          const refundId = await s.refundFailingStaging([kitItem(s, KITS)])
          const retried = await retryOf(s, refundId)
          assert.equal(retried.success, true, retried.success ? '' : retried.error)
          await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired: false } })
        } else {
          const result = await s.refund([kitItem(s, 2)])
          assert.equal(result.returnStockNotBooked, false)
          await s.db.salesOrderRefund.update({ where: { id: result.createdRefund.id }, data: { accountingRetryRequired: false } })
          await s.refund([kitItem(s, 1)])
        }
        assert.deepEqual((await arrivedOnly(s)).map(([moved]) => moved), full ? [3, 6] : [4, 6])
        assert.equal(await s.db.salesOrderRefundInboxAdoption.count({ where: { refund: { orderId: s.orderId } } }), full ? 4 : 0)
      })
    })
  }
}

test('an arrival from before the refund is left alone while the ones scanned in after it are adopted by the retry', { skip }, async () => {
  await withOrder({}, async (s) => {
    await arrive(s, s.c1, 1)
    const refundId = await s.refundFailingStaging([kitItem(s, 1)])
    await arrive(s, s.c1, 1)
    await arrive(s, s.c2, 2)
    const later = await s.db.wmsReturnsInbox.findMany({ where: { orderId: s.orderId }, orderBy: { createdAt: 'asc' }, select: { id: true } })
    const retried = await retryOf(s, refundId)
    assert.equal(retried.success, true, retried.success ? '' : retried.error)
    assert.deepEqual(await arrivedOnly(s), [[2, 2], [2, 2]])
    const adopted = await s.db.salesOrderRefundInboxAdoption.findMany({ where: { refundId }, select: { inboxId: true } })
    assert.deepEqual(adopted.map((a) => a.inboxId).sort(), later.slice(1).map((inbox) => inbox.id).sort())
  })
})

test('with returns in transit on, a refund still adopts at creation what the warehouse restocked before it', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.db.setting.update({ where: { key: SWITCH }, data: { value: 'true' } })
    await arrive(s, s.c1, 3)
    await arrive(s, s.c2, 6)
    const result = await s.refund([kitItem(s, KITS)])
    assert.deepEqual(await arrivedOnly(s), [[3, 3], [6, 6]])
    assert.equal(await s.db.salesOrderRefundInboxAdoption.count({ where: { refundId: result.createdRefund.id } }), 2)
  })
})

for (const scanned of [false, true]) {
  test(`a retry that runs between the refund and its first staging${scanned ? ', after the goods were scanned in,' : ''} books once: the first attempt stops`, { skip }, async () => {
    await withOrder({}, async (s) => {
      const client = beforeStaging(s, async () => {
        if (scanned) {
          await arrive(s, s.c1, 3)
          await arrive(s, s.c2, 6)
        }
        const { id } = await s.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: s.orderId }, select: { id: true } })
        const retried = await retryOf(s, id)
        assert.equal(retried.success, true, retried.success ? '' : retried.error)
      })
      const result = await s.request([kitItem(s, KITS)], accountingSettings, false, client)
      assert.equal(result.success, true, result.success ? '' : result.error)
      if (!result.success) return
      assert.equal(result.stagedElsewhere, true)
      assert.equal(result.accountingWarning, undefined)
      assert.deepEqual(result.accountingSyncs, [])
      assert.deepEqual(await arrivedOnly(s), [[3, 3], [6, 6]])
    })
  })
}

test('a retry that starts while the first staging is under way waits for it and does not stage the refund again', { skip }, async () => {
  await withOrder({}, async (s) => {
    // One row per time staging writes a refund line's cost snapshot.
    await s.db.$executeRawUnsafe('CREATE TABLE test_staging_writes (n int)')
    await s.db.$executeRawUnsafe('CREATE OR REPLACE FUNCTION test_count_staging() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO test_staging_writes VALUES (1); RETURN NEW; END $$')
    await s.db.$executeRawUnsafe('CREATE TRIGGER test_count_staging AFTER UPDATE OF "costLayerSnapshot" ON sales_order_refund_lines FOR EACH ROW EXECUTE FUNCTION test_count_staging()')
    try {
      await pausingStaging(s, 800, async (paused) => {
        const first = s.request([kitItem(s, KITS)])
        await paused()
        const { id } = await s.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: s.orderId }, select: { id: true } })
        const [refunded, retried] = await Promise.all([first, retryOf(s, id)])
        assert.equal(refunded.success, true)
        assert.equal(retried.success, true, retried.success ? '' : retried.error)
      })
      const writes = await s.db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM test_staging_writes`
      assert.equal(writes[0].n, 1, 'staged once')
    } finally {
      await s.db.$executeRawUnsafe('DROP TRIGGER test_count_staging ON sales_order_refund_lines')
      await s.db.$executeRawUnsafe('DROP FUNCTION test_count_staging()')
      await s.db.$executeRawUnsafe('DROP TABLE test_staging_writes')
    }
    assert.deepEqual(await arrivedOnly(s), [[3, 3], [6, 6]])
    assert.equal(await s.db.stockMovement.count({ where: { productId: { in: [s.c1, s.c2] }, type: 'RETURN_INBOUND' } }), 2)
  })
})

test('the invariants report only what can be proved: shipped stock, on a refund newer than the movements retention kept', { skip }, async () => {
  await withOrder({}, async (s) => {
    const result = await s.refund([kitItem(s, KITS)])
    const refundId = result.createdRefund.id
    await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired: false } })
    await loseRestock(s, refundId)
    assert.equal(await unbooked(s, refundId), 1)

    // Every movement older than the refund gone, as retention leaves it: its own movements may have been deleted too.
    const createdAt = (await s.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { createdAt: true } })).createdAt
    const older = await s.db.stockMovement.findMany({ where: { createdAt: { lt: createdAt } } })
    await s.db.stockMovement.updateMany({ where: { id: { in: older.map((m) => m.id) } }, data: { createdAt: new Date(createdAt.getTime() + 1000) } })
    assert.equal(await unbooked(s, refundId), 0, 'not provable')
    for (const m of older) await s.db.stockMovement.update({ where: { id: m.id }, data: { createdAt: m.createdAt } })
    assert.equal(await unbooked(s, refundId), 1)

    await s.db.product.updateMany({ where: { id: { in: [s.c1, s.c2] } }, data: { type: 'NON_INVENTORY' } })
    assert.equal(await unbooked(s, refundId), 0, 'no stock product')
    await s.db.product.updateMany({ where: { id: { in: [s.c1, s.c2] } }, data: { type: 'SIMPLE' } })
    await s.db.shipment.updateMany({ where: { orderId: s.orderId }, data: { status: 'PACKED' } })
    assert.equal(await unbooked(s, refundId), 0, 'never shipped')
  })
})

test('the refund action says that the goods are not in stock when booking them failed, and what it booked when it did not', { skip }, async () => {
  mock.module('../../lib/domain/sales/post-refund-release.ts', { namedExports: { releaseReservationsAfterRefund: async () => undefined } })
  mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn } })
  const { createRefund } = await import('../../app/actions/sales.ts')
  const { INTERNAL_ACTION_BYPASS } = await import('../../lib/internal-action-bypass.ts')
  for (const failing of [true, false]) {
    await withOrder({}, async (s) => {
      // The action fences the credit note's VAT, so the order's line names a tax rate.
      const taxRate = await s.db.taxRate.create({ data: { name: `KIT-ZERO-${randomUUID().slice(0, 8)}`, rate: new s.rig.Prisma.Decimal(0), accountingTaxType: 'ZERORATEDOUTPUT', reverseCharge: false }, select: { id: true } })
      await s.db.salesOrderLine.update({ where: { id: s.kitLineId }, data: { taxRateId: taxRate.id } })
      const act = () => createRefund(s.orderId, [{ lineId: s.kitLineId, productId: s.kitId, description: 'kit test', qty: KITS, totalBase: KITS * 10, lineKind: 'sale' }],
        'Customer return', s.returnsId, { internalBypassToken: INTERNAL_ACTION_BYPASS, externalRefundId: Math.floor(Math.random() * 1_000_000_000) })
      let result!: Awaited<ReturnType<typeof createRefund>>
      if (failing) await failingOnce(s, async () => { result = await act() })
      else result = await act()
      assert.equal(result.success, true, result.error)
      assert.deepEqual(result.returnStock, { bookedUnits: failing ? 0 : 9, notBooked: failing, cancelledUnits: 0, returnedUnits: KITS, adoptedUnits: 0, unmatchedUnits: 0 })
      if (failing) assert.match(result.warning ?? '', /NOT in stock yet: use "Retry Accounting"/)
      await s.db.salesOrderLine.update({ where: { id: s.kitLineId }, data: { taxRateId: null } })
      await s.db.taxRate.delete({ where: { id: taxRate.id } })
    })
  }
})
