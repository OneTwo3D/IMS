import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

const signedIn = async () => ({ user: { id: undefined, role: 'ADMIN' } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: signedIn, requireInternalUser: signedIn, requireRole: signedIn, requireFreshPermission: signedIn } })
mock.module('@/lib/auth', { namedExports: { auth: signedIn } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })

/**
 * The Allocated Inventory (1210) balance after refunds, through the REAL services against a real Postgres: the
 * allocator, shipment confirmation and dispatch, the daily batch, the refund service and the post-refund release.
 * Line of 5, price 10, cost 4, no tax, shipping or discount. Sales is net income; Inventory is the change from the
 * start. Allocated Inventory and Unearned Revenue must end at 0 in every case.
 *
 * The manual allocation editor, "add allocation" and the over-allocation release are exercised at the end of the file.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

async function openRig() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const [{ Prisma, PrismaClient }, { PrismaPg }, refunds, { runDailyBatchSync }, { db: appDb }, allocation, shipments, costLayers, { resolveRefundReservationReleaseOutbox }, invariants, editor, rebalancer] = await Promise.all([
    import('@/app/generated/prisma/client'),
    import('@prisma/adapter-pg'),
    import('@/lib/domain/sales/refund-service'),
    import('@/lib/connectors/xero/daily-sync'),
    import('@/lib/db'),
    import('@/lib/domain/sales/allocation-service'),
    import('@/lib/domain/sales/shipment-service'),
    import('@/lib/cost-layers'),
    import('@/lib/domain/sales/refund-reservation-release-outbox'),
    import('@/lib/domain/accounting/invariants'),
    import('@/app/actions/allocation'),
    import('@/lib/fulfillment/overallocation-rebalancer'),
  ])
  const connectionString = process.env.DATABASE_URL
  assert.ok(connectionString, 'DATABASE_URL is set')
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  return {
    Prisma, db, appDb, runDailyBatchSync, resolveRefundReservationReleaseOutbox,
    createSalesOrderRefund: refunds.createSalesOrderRefund,
    retrySalesOrderRefundAccounting: refunds.retrySalesOrderRefundAccounting,
    allocateSalesOrder: allocation.allocateSalesOrder,
    confirmSalesOrderShipments: shipments.confirmSalesOrderShipments,
    transitionShipmentStatus: shipments.transitionShipmentStatus,
    updateSnapshotsForCostLayerChange: costLayers.updateSnapshotsForCostLayerChange,
    refreshShipmentCogsForCostLayerChange: costLayers.refreshShipmentCogsForCostLayerChange,
    updateAllocation: editor.updateAllocation,
    addAllocation: editor.addAllocation,
    deallocateOrder: editor.deallocateOrder,
    releaseReservationsForRemovalInTx: rebalancer.releaseReservationsForRemovalInTx,
    collectAccountingInvariantRows: invariants.collectAccountingInvariantRows,
    evaluateAccountingInvariantRows: invariants.evaluateAccountingInvariantRows,
  }
}

type Rig = Awaited<ReturnType<typeof openRig>>

const SETTINGS: Array<[string, string]> = [
  ['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_cogs_account', '5000'], ['xero_inventory_account', '1200'],
  ['xero_allocated_inventory_account', '1210'], ['xero_unearned_revenue_account', '2100'], ['xero_sales_account', '4000'],
  ['xero_transit_account', '1250'],
]
const accountingSettings = {
  connector: 'xero', syncEnabled: true, salesAccount: '4000', shippingAccount: '4010', discountAccount: '', cogsAccount: '5000',
  inventoryRevaluationAccount: '', inventoryAccount: '1200', allocatedInventoryAccount: '1210', unearnedRevenueAccount: '2100',
  transitAccount: '1250', accountsReceivableAccount: '', accountsPayableAccount: '', realisedFxGainLossAccount: '',
  unrealisedFxGainLossAccount: '', manufacturingOverheadAccount: '', euVatIossAccount: '', euVatDdpAccount: '', euFeeAccount: '',
  roundingDifferenceAccount: '', paymentAccountMap: '{}', invoiceUrlTemplate: '', billUrlTemplate: '', reverseChargeSalesTaxType: '',
} as never

type Line = { accountCode: string; debit?: number; credit?: number }
const BATCH_TYPES = ['DAILY_BATCH_REVENUE_DEFERRAL', 'DAILY_BATCH_INVENTORY_ALLOC', 'DAILY_BATCH_GROUP_B'] as const

/** One component of the line's product per unit. */
type Part = { factor: number; unitCost: number }
const KIT: Part[] = [{ factor: 2, unitCost: 1 }, { factor: 1, unitCost: 2 }]
type Source = 'ims' | 'shop'
type RefundOptions = { withReturn?: boolean; source?: Source; chargeback?: boolean }
type Options = {
  kit?: Part[]
  /** Stock (in line units) on hand in the main and second warehouse when the order is first allocated. */
  stock?: [number, number?]
  /** Unit cost of a plain product (default 4). */
  unitCost?: number
  /** Cost layers of the main warehouse for a plain product, oldest first (default: one layer at 4). */
  layers?: Array<{ qty: number; unitCost: number }>
}

async function scenario(rig: Rig, options: Options) {
  const { Prisma, db } = rig
  const D = (v: string | number) => new Prisma.Decimal(String(v))
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
  for (const [key, value] of SETTINGS) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  await db.accountingSyncLog.deleteMany({ where: { type: { in: [...BATCH_TYPES, 'ALLOCATION_REVERSAL'] } } })
  const ORDERED = 5
  const main = await db.warehouse.create({ data: { code: `AM${suffix.slice(0, 8)}`, name: `ab main ${suffix}`, availableForSale: true }, select: { id: true } })
  const second = await db.warehouse.create({ data: { code: `AS${suffix.slice(0, 8)}`, name: `ab second ${suffix}`, availableForSale: true }, select: { id: true } })
  // Not for sale: what comes back must never be picked up by the allocator.
  const returns = await db.warehouse.create({ data: { code: `AR${suffix.slice(0, 8)}`, name: `ab returns ${suffix}`, availableForSale: false }, select: { id: true } })
  const product = await db.product.create({ data: { sku: `AB-${suffix}`, name: `ab ${suffix}`, type: options.kit ? 'KIT' : 'SIMPLE' }, select: { id: true } })
  const parts: Array<Part & { productId: string }> = []
  for (const [index, part] of (options.kit ?? [{ factor: 1, unitCost: options.unitCost ?? 4 }]).entries()) {
    const productId = options.kit
      ? (await db.product.create({ data: { sku: `AC${index}-${suffix}`, name: `ac ${index}`, type: 'SIMPLE' }, select: { id: true } })).id
      : product.id
    if (options.kit) await db.productComponent.create({ data: { productId: product.id, componentId: productId, qty: D(part.factor) } })
    parts.push({ ...part, productId })
  }
  const productIds = [...new Set([product.id, ...parts.map((part) => part.productId)])]

  let layerAge = 0
  /** Puts `units` line units of stock (every component) into a warehouse, as a receipt does: a new cost layer and the level. */
  const stockIn = async (warehouseId: string, units: number, cost?: number) => {
    for (const part of parts) {
      const qty = units * part.factor
      await db.costLayer.create({ data: { productId: part.productId, warehouseId, receivedQty: D(qty), remainingQty: D(qty), unitCostBase: D(cost ?? part.unitCost), receivedAt: new Date(Date.now() - 1_000_000 + layerAge++ * 1000) } })
      await db.stockLevel.upsert({
        where: { productId_warehouseId: { productId: part.productId, warehouseId } },
        create: { productId: part.productId, warehouseId, quantity: D(qty), reservedQty: D(0) },
        update: { quantity: { increment: D(qty) } },
      })
    }
  }
  /** Takes `units` line units of unreserved stock out of a warehouse (newest layers first), as a stock write-down does. */
  const stockOut = async (warehouseId: string, units: number) => {
    for (const part of parts) {
      let left = units * part.factor
      const layers = await db.costLayer.findMany({ where: { productId: part.productId, warehouseId, remainingQty: { gt: 0 } }, orderBy: { receivedAt: 'desc' } })
      for (const layer of layers) {
        const take = Math.min(left, Number(layer.remainingQty))
        if (take <= 0) continue
        await db.costLayer.update({ where: { id: layer.id }, data: { remainingQty: { decrement: D(take) } } })
        left -= take
      }
      await db.stockLevel.update({ where: { productId_warehouseId: { productId: part.productId, warehouseId } }, data: { quantity: { decrement: D(units * part.factor) } } })
    }
  }
  if (options.layers) for (const layer of options.layers) await stockIn(main.id, layer.qty, layer.unitCost)
  else await stockIn(main.id, options.stock?.[0] ?? ORDERED)
  if (options.stock?.[1]) await stockIn(second.id, options.stock[1])

  const order = await db.salesOrder.create({
    data: {
      orderNumber: `AB-${suffix.slice(0, 8)}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: D(1), shipFromWarehouseId: main.id,
      subtotalForeign: D(50), totalForeign: D(50), subtotalBase: D(50), taxBase: D(0), totalBase: D(50),
      accountingInvoiceId: `INV-${suffix}`, paidAt: new Date(),
      lines: { create: [{ productId: product.id, description: 'ab', qty: D(ORDERED), unitPriceForeign: D(10), unitPriceBase: D(10), taxForeign: D(0), taxBase: D(0), totalForeign: D(50), totalBase: D(50) }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const lineId = order.lines[0].id

  const refundJournals: Line[][] = []
  let creditNotes = 0
  let invoiced = 50
  let externalRefundId = Math.floor(Math.random() * 1_000_000_000)

  const post = () => db.accountingSyncLog.updateMany({ where: { type: { in: [...BATCH_TYPES, 'ALLOCATION_REVERSAL'] }, status: 'PENDING' }, data: { status: 'SYNCED' } })
  const allocate = async () => {
    const result = await rig.allocateSalesOrder(db, { orderId: order.id, userId: null })
    assert.equal(result.success, true, `allocate (${result.success ? '' : result.error})`)
  }
  /** The post-refund release exactly as the refund action runs it. The reversal it queues is then posted. */
  const release = async (options: { post?: boolean; mayWait?: boolean } = {}): Promise<'released' | 'waiting'> => {
    const result = await rig.allocateSalesOrder(db, {
      orderId: order.id, userId: null, refuseIfShipmentsExist: true, trimUnshippedWhenShipmentsExist: true,
      // The action resolves the refund's durable backstop in the same transaction; dispatch waits for it.
      onReconciledInTx: async (tx) => {
        for (const refund of await tx.salesOrderRefund.findMany({ where: { orderId: order.id }, select: { id: true } })) await rig.resolveRefundReservationReleaseOutbox(refund.id, { client: tx })
      },
    })
    // A refund still waiting for its accounting: nothing is released until a retry has finished it.
    if (options.mayWait && result.waitingForRefund) return 'waiting'
    assert.equal(result.success, true, `release (${result.success ? '' : result.error})`)
    if (options.post !== false) await post()
    return 'released'
  }
  /** A release that ran while the refund was still waiting. The allocator now refuses that; orders released before it did can still hold this state. */
  const releaseBeforeRetry = async () => {
    const ids = (await db.salesOrderRefund.findMany({ where: { orderId: order.id, accountingRetryRequired: true }, select: { id: true } })).map((refund) => refund.id)
    assert.ok(ids.length > 0, 'a refund is waiting')
    await db.salesOrderRefund.updateMany({ where: { id: { in: ids } }, data: { accountingRetryRequired: false } })
    try {
      await release()
    } finally {
      await db.salesOrderRefund.updateMany({ where: { id: { in: ids } }, data: { accountingRetryRequired: true } })
    }
  }
  const batch = async () => {
    const run = await rig.runDailyBatchSync()
    assert.deepEqual(run.errors, [], 'the batch ran clean')
    await post()
  }

  const rows = () => db.orderAllocation.findMany({ where: { orderId: order.id }, orderBy: { id: 'asc' } })
  const shippedUnits = async () => {
    const lines = await db.shipmentLine.findMany({ where: { shipment: { orderId: order.id, status: 'SHIPPED' }, productId: parts[0].productId }, select: { qty: true } })
    return lines.reduce((sum, line) => sum + Number(line.qty), 0) / parts[0].factor
  }
  /**
   * The draft shipment(s) for what is allocated and not yet committed. Before any refund that is "Create Shipments".
   * After one it is written here from the rows: "Create Shipments" takes the refunded units off rows the release has
   * ALREADY trimmed for them, so it would build short (a separate fault). Dispatch and its caps are the real service.
   */
  const confirm = async () => {
    if (await db.salesOrderRefund.count({ where: { orderId: order.id } }) === 0) return void await rig.confirmSalesOrderShipments(db, order.id)
    await db.shipment.deleteMany({ where: { orderId: order.id, status: 'PENDING' } })
    const committed = await db.shipmentLine.findMany({ where: { shipment: { orderId: order.id } }, select: { lineId: true, productId: true, qty: true, shipment: { select: { warehouseId: true } } } })
    for (const warehouseId of [main.id, second.id]) {
      const lines = (await rows()).filter((row) => row.warehouseId === warehouseId).map((row) => ({
        lineId: row.lineId,
        productId: row.productId,
        qty: Number(row.qty) - committed.filter((line) => line.lineId === row.lineId && line.productId === row.productId && line.shipment.warehouseId === warehouseId).reduce((sum, line) => sum + Number(line.qty), 0),
      })).filter((line) => line.qty > 0)
      if (lines.length > 0) await db.shipment.create({ data: { orderId: order.id, warehouseId, status: 'PENDING', lines: { create: lines.map((line) => ({ ...line, qty: D(line.qty) })) } } })
    }
  }
  /** Dispatches every draft shipment (creating one first if there is none) and says how many units that was. */
  const dispatch = async () => {
    const before = await shippedUnits()
    if (await db.shipment.count({ where: { orderId: order.id, status: 'PENDING' } }) === 0) await confirm()
    for (const shipment of await db.shipment.findMany({ where: { orderId: order.id, status: 'PENDING' }, select: { id: true } })) {
      for (const targetStatus of ['PICKING', 'PACKED', 'SHIPPED']) {
        // The order is promoted in the same transaction, as the app's shipment buttons do.
        const result = await rig.transitionShipmentStatus(db, { shipmentId: shipment.id, targetStatus, completion: {} })
        assert.equal(result.success, true, `${targetStatus} (${result.success ? '' : result.error})`)
      }
    }
    return (await shippedUnits()) - before
  }
  /** A parcel of `units` more than the rows hold, to show dispatch refuses it. Dropped again afterwards. */
  const overShip = async (units: number) => {
    const shipment = await db.shipment.create({ data: { orderId: order.id, warehouseId: main.id, status: 'PACKED', lines: { create: parts.map((part) => ({ lineId, productId: part.productId, qty: D(units * part.factor) })) } }, select: { id: true } })
    try {
      const result = await rig.transitionShipmentStatus(db, { shipmentId: shipment.id, targetStatus: 'SHIPPED' })
      if (!result.success) throw new Error(result.error)
    } finally {
      await db.shipmentLine.deleteMany({ where: { shipmentId: shipment.id, shipment: { status: { not: 'SHIPPED' } } } })
      await db.shipment.deleteMany({ where: { id: shipment.id, status: { not: 'SHIPPED' } } })
    }
  }
  /** `units` must be what goes out, then the batch journals it. */
  const ship = async (units: number) => {
    assert.equal(await dispatch(), units, 'units dispatched')
    await batch()
  }
  /** Ships `first` of the 5 first, all 5 allocated and (by the batch) reclassified before they leave. */
  const startShipped = async (first: number) => {
    await stockOut(main.id, ORDERED - first)
    await allocate()
    await confirm()
    await stockIn(main.id, ORDERED - first)
    await allocate()
    await batch()
    await ship(first)
  }

  /** A returns-inbox parcel of `units` line units, logged and not yet restocked: one row per component. */
  const logParcel = async (units: number) => {
    for (const part of parts) {
      await db.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `AB-${randomUUID()}`, orderId: order.id, productId: part.productId, qty: D(units * part.factor), warehouseId: returns.id, receivedAt: new Date(), status: 'NEW' } })
    }
  }

  const request = (qty: number, how: RefundOptions = {}, settings: typeof accountingSettings = accountingSettings) => rig.createSalesOrderRefund(db, {
    orderId: order.id,
    lines: [{ lineId, productId: product.id, description: 'ab', qty, totalBase: qty * 10 }],
    reason: 'Customer refund', creditNotePrefix: `AB${suffix.slice(0, 6)}-`,
    ...(how.withReturn ? { returnWarehouseId: returns.id } : {}),
    ...(how.source === 'shop' ? { externalRefundId: ++externalRefundId } : {}),
    ...(how.chargeback ? { chargeback: true } : {}),
    accountingSettings: settings, activeAccountingConnector: 'xero',
  })
  /** The refund's journals as the caller queues them. */
  const queueReversals = async (syncs: unknown) => {
    for (const sync of (syncs ?? []) as Array<{ type: string; referenceType: string; referenceId: string; idempotencyKey?: string; payload: Record<string, unknown> }>) {
      const lines = (sync.payload as { lines?: Line[] }).lines
      if (lines && sync.type !== 'CREDIT_NOTE') refundJournals.push(lines)
      await db.accountingSyncLog.create({ data: { connector: 'xero', type: sync.type as never, status: 'SYNCED', referenceType: sync.referenceType, referenceId: sync.referenceId, payload: { ...sync.payload, _idempotencyKey: sync.idempotencyKey } as never } })
    }
  }
  const refund = async (qty: number, how: RefundOptions = {}) => {
    const result = await request(qty, how)
    assert.equal(result.success, true, `refund (${result.success ? '' : result.error})`)
    if (!result.success) throw new Error('unreachable')
    assert.equal(result.accountingWarning, undefined, 'the staging succeeded')
    creditNotes += qty * 10
    await queueReversals(result.accountingSyncs)
    await db.salesOrderRefund.update({ where: { id: result.createdRefund.id }, data: { accountingRetryRequired: false } })
    return result.createdRefund.id
  }
  const refundFailingStaging = async (qty: number, how: RefundOptions = {}) => {
    const broken = new Proxy(accountingSettings as object, {
      get: (target, key) => { if (key === 'inventoryAccount' || key === 'unearnedRevenueAccount' || key === 'transitAccount') throw new Error('settings unavailable'); return Reflect.get(target, key) },
    }) as never
    const result = await request(qty, how, broken)
    assert.equal(result.success, true, `refund (${result.success ? '' : result.error})`)
    if (!result.success) throw new Error('unreachable')
    assert.notEqual(result.accountingWarning, undefined, 'the staging failed')
    creditNotes += qty * 10
    return result.createdRefund.id
  }
  const retry = async (refundId: string) => {
    const result = await rig.retrySalesOrderRefundAccounting(db, { refundId, accountingSettings, activeAccountingConnector: 'xero' })
    assert.equal(result.success, true, `retry (${result.success ? '' : result.error})`)
    if (!result.success) return
    await queueReversals(result.accountingSyncs)
    await db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired: false } })
  }

  /** Every journal line IMS sends. The refunds' own rows are counted from what the service returned, not twice. */
  const ledgerLines = async () => {
    const rows = await db.accountingSyncLog.findMany({
      where: { OR: [{ type: { in: [...BATCH_TYPES] } }, { type: 'ALLOCATION_REVERSAL', referenceType: 'SalesOrder', referenceId: order.id }] },
      select: { payload: true, settlementBasis: true },
    })
    return [...rows.filter((row) => row.settlementBasis !== 'HELD_SHADOW').map((row) => (row.payload as { lines: Line[] }).lines), ...refundJournals].flat()
  }
  const net = async (code: string) => Math.round((await ledgerLines()).filter((l) => l.accountCode === code).reduce((sum, l) => sum + (l.debit ?? 0) - (l.credit ?? 0), 0) * 100) / 100
  const journals = async () => (await db.accountingSyncLog.findMany({ where: { OR: [{ type: { in: [...BATCH_TYPES] } }, { referenceId: order.id }, { referenceType: 'SalesOrderRefund' }] }, orderBy: { createdAt: 'asc' }, select: { type: true, payload: true } }))
    .map((row) => `  ${row.type}: ${((row.payload as { lines?: Line[] }).lines ?? []).map((l) => `${l.debit ? 'DR' : 'CR'} ${l.accountCode} ${l.debit ?? l.credit}`).join(', ')}`).join('\n')
  const figures = async () => ({
    sales: Math.round((invoiced - creditNotes - await net('4000')) * 100) / 100 + 0,
    cogs: await net('5000') + 0,
    inventory: await net('1200') + 0,
    allocated: await net('1210') + 0,
    unearned: await net('2100') + 0,
  })
  /** 1210 after a step. Collected and asserted with the end figures, so a failing case still says where it ends. */
  const steps: string[] = []
  const allocated = async (expected: number, step: string) => {
    const actual = await net('1210')
    if (actual !== expected) steps.push(`1210 after ${step}: ${actual}, expected ${expected}`)
  }
  const booked = async () => (await db.salesOrderRefundLine.findMany({ where: { refund: { orderId: order.id } }, orderBy: { refund: { createdAt: 'asc' } }, select: { bookedUnshippedQty: true } }))
    .map((line) => (line.bookedUnshippedQty == null ? null : Number(line.bookedUnshippedQty)))
  /** A landed cost correction of every layer of the order's products: the layer and every snapshot that names it. */
  const revalue = async (from: number, to: number) => db.$transaction(async (tx) => {
    const layers = await tx.costLayer.findMany({ where: { productId: { in: productIds }, unitCostBase: D(from) }, select: { id: true } })
    for (const layer of layers) {
      await tx.costLayer.update({ where: { id: layer.id }, data: { unitCostBase: D(to) } })
      await rig.updateSnapshotsForCostLayerChange(tx, layer.id, to)
    }
  }, { timeout: 30_000 })
  /**
   * A freight cost arriving late on the layers costing `from`: the layer (bought on a purchase order), every snapshot
   * that names it, and the dispatched shipments' COGS with their share still to be credited to Stock in Transit.
   */
  const purchaseOrders: Array<{ id: string; supplierId: string }> = []
  const lateCost = async (from: number, to: number) => {
    const supplier = await db.supplier.create({ data: { name: `ab supplier ${suffix}` }, select: { id: true } })
    const layers = await db.costLayer.findMany({ where: { productId: { in: productIds }, unitCostBase: D(from) }, select: { id: true, productId: true, receivedQty: true } })
    for (const [index, layer] of layers.entries()) {
      const money = D(Number(layer.receivedQty) * from)
      const po = await db.purchaseOrder.create({
        data: {
          reference: `ABPO-${suffix}-${index}`, supplierId: supplier.id, currency: 'GBP', fxRateToBase: D(1), subtotalForeign: money, subtotalBase: money, totalForeign: money, totalBase: money,
          lines: { create: [{ productId: layer.productId, qty: layer.receivedQty, unitCostForeign: D(from), unitCostBase: D(from), totalForeign: money, totalBase: money }] },
        },
        select: { id: true, lines: { select: { id: true } } },
      })
      purchaseOrders.push({ id: po.id, supplierId: supplier.id })
      await db.$transaction(async (tx) => {
        await tx.costLayer.update({ where: { id: layer.id }, data: { unitCostBase: D(to), poLineId: po.lines[0].id } })
        await rig.updateSnapshotsForCostLayerChange(tx, layer.id, to)
        await rig.refreshShipmentCogsForCostLayerChange(tx, layer.id, { accountingSettings, offsetCostDeltaToTransit: true, isDailyBatchPostingEnabled: async () => true })
      }, { timeout: 30_000 })
    }
  }
  /** The lines of the last shipment journal. */
  const lastShipmentJournal = async () => {
    const log = await db.accountingSyncLog.findFirstOrThrow({ where: { type: 'DAILY_BATCH_GROUP_B' }, orderBy: { createdAt: 'desc' }, select: { payload: true } })
    return (log.payload as { lines: Line[] }).lines.map((l) => `${l.debit ? 'DR' : 'CR'} ${l.accountCode} ${l.debit ?? l.credit}`).sort()
  }
  /** What the refunded-order check says about this order, from the database. */
  const openFindings = async () => rig.evaluateAccountingInvariantRows(await rig.collectAccountingInvariantRows(db as never))
    .filter((finding) => finding.orderId === order.id && finding.code === 'allocated_inventory_refunded_order_open')
    .map((finding) => (finding.details as { openAllocated: number }).openAllocated)
  /** Data written before pins carried the price A2 posted. */
  const forgetPostedPrices = async () => {
    for (const row of await rows()) {
      const entries = (row.costLayerSnapshot ?? []) as Array<Record<string, unknown>>
      await db.orderAllocation.update({ where: { id: row.id }, data: { costLayerSnapshot: entries.map((entry) => { const { postedUnitCostBase: _drop, ...rest } = entry; return rest }) as never } })
    }
  }
  /**
   * The order line changed by `units`. The line is rewritten directly, standing for an order edit (an order with a
   * refund cannot be edited in IMS, so there it stands for a change made at the shop); the invoice moves with it.
   */
  const growLine = async (units: number) => {
    const qty = Number((await db.salesOrderLine.findUniqueOrThrow({ where: { id: lineId } })).qty) + units
    await db.salesOrderLine.update({ where: { id: lineId }, data: { qty: D(qty), totalForeign: D(qty * 10), totalBase: D(qty * 10) } })
    await db.salesOrder.update({ where: { id: order.id }, data: { subtotalForeign: D(qty * 10), totalForeign: D(qty * 10), subtotalBase: D(qty * 10), totalBase: D(qty * 10) } })
    invoiced += units * 10
  }

  /** The row of the line's (first) component in a warehouse. */
  const rowAt = async (warehouseId: string) => (await rows()).filter((row) => row.warehouseId === warehouseId)
  /** The manual allocation editor: every component row in `from` set to `units` line units at `to` (0 deletes). Its reversal is then posted. */
  const edit = async (from: string, to: string, units: number) => {
    for (const part of parts) {
      const row = (await rowAt(from)).find((candidate) => candidate.productId === part.productId)
      assert.ok(row, 'there is a row to edit')
      const result = await rig.updateAllocation(row.id, to, units * part.factor)
      assert.equal(result.success, true, `edit (${result.success ? '' : result.error})`)
    }
    await post()
  }
  /** "Add allocation" of `units` of the line's product. */
  const add = async (warehouseId: string, units: number) => {
    const result = await rig.addAllocation(order.id, lineId, product.id, warehouseId, units)
    assert.equal(result.success, true, `add (${result.success ? '' : result.error})`)
    await post()
  }
  const deallocate = async () => {
    const result = await rig.deallocateOrder(order.id)
    assert.equal(result.success, true, `deallocate (${result.success ? '' : result.error})`)
    await post()
  }
  /** A stock removal of `units` line units, as a stock adjustment books it: the over-allocation release first, then the stock. */
  const remove = async (warehouseId: string, units: number) => {
    await rig.appDb.$transaction(async (tx) => {
      for (const part of parts) {
        const qty = units * part.factor
        await rig.releaseReservationsForRemovalInTx(tx, { productId: part.productId, warehouseId }, qty, { source: 'stock_adjustment' })
        let left = qty
        for (const layer of await tx.costLayer.findMany({ where: { productId: part.productId, warehouseId, remainingQty: { gt: 0 } }, orderBy: { receivedAt: 'desc' } })) {
          const take = Math.min(left, Number(layer.remainingQty))
          if (take > 0) await tx.costLayer.update({ where: { id: layer.id }, data: { remainingQty: { decrement: D(take) } } })
          left -= take
        }
        await tx.stockLevel.update({ where: { productId_warehouseId: { productId: part.productId, warehouseId } }, data: { quantity: { decrement: D(qty) } } })
      }
    }, { timeout: 30_000 })
    await post()
  }
  /** Stock removal that takes `units` line units off the order: the unreserved stock goes first, and all of it comes back afterwards. */
  const takeOff = async (warehouseId: string, units: number) => {
    const level = await db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: parts[0].productId, warehouseId } } })
    const gone = (Number(level.quantity) - Number(level.reservedQty)) / parts[0].factor + units
    await remove(warehouseId, gone)
    await stockIn(warehouseId, gone)
  }
  /** Line units of each warehouse's rows. */
  const held = async () => (await rows()).filter((row) => row.productId === parts[0].productId)
    .map((row) => `${row.warehouseId === main.id ? 'main' : 'second'} ${Number(row.qty) / parts[0].factor}`).sort()

  const clean = async () => {
    const refundIds = (await db.salesOrderRefund.findMany({ where: { orderId: order.id }, select: { id: true } })).map((r) => r.id)
    await db.accountingSyncLog.deleteMany({ where: { OR: [{ type: { in: [...BATCH_TYPES, 'ALLOCATION_REVERSAL'] } }, { referenceType: 'SalesOrderRefund', referenceId: { in: refundIds } }, { referenceId: order.id }] } }).catch(() => {})
    await db.cogsSubledgerMovement.deleteMany({ where: { OR: [{ sourceRef: { in: refundIds } }, { idempotencyKey: { startsWith: 'dispatch:' } }, { idempotencyKey: { startsWith: 'refund-unjournaled-return:' } }] } }).catch(() => {})
    await db.activityLog.deleteMany({ where: { entityId: { in: [order.id, ...refundIds] } } }).catch(() => {})
    await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: order.id } } }).catch(() => {})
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
    await db.stockLevel.deleteMany({ where: { productId: { in: productIds } } }).catch(() => {})
    for (const po of purchaseOrders) {
      await db.transitSubledgerMovement.deleteMany({ where: { sourceRef: po.id } }).catch(() => {})
      await db.purchaseOrderLine.deleteMany({ where: { poId: po.id } }).catch(() => {})
      await db.purchaseOrder.delete({ where: { id: po.id } }).catch(() => {})
      await db.supplier.delete({ where: { id: po.supplierId } }).catch(() => {})
    }
    await db.productComponent.deleteMany({ where: { productId: product.id } }).catch(() => {})
    await db.warehouse.deleteMany({ where: { id: { in: [main.id, second.id, returns.id] } } }).catch(() => {})
    for (const id of [...productIds].reverse()) await db.product.delete({ where: { id } }).catch(() => {})
  }

  return {
    db, rig, orderId: order.id, main: main.id, second: second.id, parts,
    edit, add, remove, takeOff, deallocate, held,
    allocate, release, releaseBeforeRetry, batch, confirm, dispatch, overShip, ship, startShipped, logParcel, refund, refundFailingStaging, retry, post,
    stockIn, stockOut, lateCost, lastShipmentJournal, openFindings, journals, figures, allocated, steps, booked, rows, revalue, forgetPostedPrices, growLine, clean,
  }
}
type Scenario = Awaited<ReturnType<typeof scenario>>

async function withOrder<T>(options: Options, body: (s: Scenario) => Promise<T>): Promise<T> {
  const rig = await openRig()
  let s: Scenario | undefined
  try {
    s = await scenario(rig, options)
    return await body(s)
  } finally {
    await s?.clean()
    await rig.db.$disconnect()
    await rig.appDb.$disconnect()
  }
}

/** The plan's end figures: sales, COGS and the change in Inventory; Allocated Inventory and Unearned end at zero. */
const end = (sales: number, cogs: number) => ({ sales, cogs, inventory: -cogs + 0, allocated: 0, unearned: 0 })

async function checkEnd(s: Scenario, label: string, expected: ReturnType<typeof end>) {
  const actual = await s.figures()
  if (process.env.JOURNALS) console.log(`JOURNALS ${label}:\n${await s.journals()}`)
  console.log(`CASE ${label}: ${JSON.stringify(actual)} booked=${JSON.stringify(await s.booked())} steps=${JSON.stringify(s.steps)}`)
  assert.deepEqual(actual, expected)
  assert.deepEqual(s.steps, [])
}

/** Allocated (all 5) and reclassified by the batch. */
async function reclassified(s: Scenario) {
  await s.allocate()
  await s.batch()
  await s.allocated(20, 'the reclassification')
}

const variants = (kit: boolean): Array<[string, Options]> => (kit ? [['', {}], [' kit', { kit: KIT }]] : [['', {}]])

for (const [suffix, options] of variants(true)) {
  for (const source of ['ims', 'shop'] as const) {
    test(`case 1 (F1): refund 1, release, ship 4 [${source}${suffix}]`, { skip }, async () => {
      await withOrder(options, async (s) => {
        await reclassified(s)
        await s.refund(1, { source })
        await s.release()
        await s.allocated(16, 'the refund and release')
        await s.ship(4)
        await checkEnd(s, `1 ${source}${suffix}`, end(40, 16))
      })
    })
  }
}

/** Pins as written now, and as written before a pin carried the price A2 posted (the row's amount is then the price). */
const PINS = ['priced pins', 'old pins'] as const

for (const pins of PINS) test(`case 2 (F2): A2 on 3, grown to 5, refund 3, ship 2 [${pins}]`, { skip }, async () => {
  await withOrder({ stock: [3] }, async (s) => {
    await s.allocate()
    await s.batch()
    await s.allocated(12, 'the reclassification of 3')
    if (pins === 'old pins') await s.forgetPostedPrices()
    await s.stockIn(s.main, 2)
    await s.allocate()
    await s.allocated(12, 'the growth')
    await s.refund(3)
    await s.release()
    await s.ship(2)
    await checkEnd(s, `2 ${pins}`, end(20, 8))
  })
})

for (const pins of PINS) for (const path of ['no shipment', 'one unit already shipped'] as const) {
  test(`case 3 (F2): refund 1, release, refund 1, release, ship 3 [${path}, ${pins}]`, { skip }, async () => {
    await withOrder({}, async (s) => {
      if (path === 'no shipment') await reclassified(s)
      else await s.startShipped(1)
      if (pins === 'old pins') await s.forgetPostedPrices()
      for (const step of [1, 2]) {
        await s.refund(1)
        await s.release()
        await s.allocated((path === 'no shipment' ? 20 : 16) - step * 4, `refund and release ${step}`)
      }
      await s.ship(path === 'no shipment' ? 3 : 2)
      await checkEnd(s, `3 ${path} ${pins}`, end(30, 12))
    })
  })
}

for (const [suffix, options] of variants(true)) for (const pins of PINS) test(`case 4 (F2): 2 of 5 moved to the second warehouse, refund 2, ship 3 [${pins}${suffix}]`, { skip }, async () => {
  await withOrder({ ...options, stock: [3] }, async (s) => {
    // 3 units go onto a shipment being picked at the main warehouse; the other 2 are allocated there afterwards.
    await s.allocate()
    await s.confirm()
    const [picking] = await s.db.shipment.findMany({ where: { orderId: s.orderId }, select: { id: true } })
    assert.equal((await s.rig.transitionShipmentStatus(s.db, { shipmentId: picking.id, targetStatus: 'PICKING' })).success, true)
    await s.stockIn(s.main, 2)
    await s.allocate()
    await s.batch()
    await s.allocated(20, 'the reclassification')
    if (pins === 'old pins') await s.forgetPostedPrices()
    // The ship-from warehouse changes: the allocator moves the 2 uncommitted units there.
    await s.stockIn(s.second, 2)
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { shipFromWarehouseId: s.second } })
    await s.allocate()
    assert.deepEqual((await s.rows()).map((row) => `${row.warehouseId === s.main ? 'main' : 'second'} ${Number(row.qty) / s.parts.find((part) => part.productId === row.productId)!.factor}`).sort(), s.parts.flatMap(() => ['main 3', 'second 2']).sort())
    await s.allocated(20, 'the warehouse move')
    await s.refund(2)
    await s.release()
    await s.allocated(12, 'the refund and release')
    for (const targetStatus of ['PACKED', 'SHIPPED']) {
      const result = await s.rig.transitionShipmentStatus(s.db, { shipmentId: picking.id, targetStatus })
      assert.equal(result.success, true, result.success ? '' : result.error)
    }
    await s.batch()
    await checkEnd(s, `4 ${pins}${suffix}`, end(30, 12))
  })
})

test('case 5: the refund relieves the first warehouse, the release drops the unit from the second', { skip }, async () => {
  await withOrder({ stock: [3, 2] }, async (s) => {
    await reclassified(s)
    await s.refund(1)
    await s.release()
    assert.deepEqual((await s.rows()).map((row) => `${row.warehouseId === s.main ? 'main' : 'second'} ${Number(row.qty)}`).sort(), ['main 3', 'second 1'])
    await s.allocated(16, 'the refund and release')
    await s.ship(4)
    await checkEnd(s, '5', end(40, 16))
  })
})

for (const [suffix, options] of variants(true)) {
  for (const path of ['no shipment', 'draft shipment'] as const) {
    test(`case 6: staging fails, release, the reversal posts, retry, ship 4 [${path}${suffix}]`, { skip }, async () => {
      await withOrder(options, async (s) => {
        await reclassified(s)
        if (path === 'draft shipment') await s.confirm()
        const refundId = await s.refundFailingStaging(1)
        await s.releaseBeforeRetry()
        await s.retry(refundId)
        await s.allocated(16, 'the release and retry')
        await s.ship(4)
        await checkEnd(s, `6 ${path}${suffix}`, end(40, 16))
      })
    })
  }
}

test('case 7 (F3): 5 to 4 to 5 before A2 reruns, full refund, no return', { skip }, async () => {
  await withOrder({}, async (s) => {
    await reclassified(s)
    await s.growLine(-1)
    await s.allocate()
    await s.post()
    await s.growLine(1)
    await s.allocate()
    await s.post()
    await s.allocated(16, '5 to 4 to 5')
    await s.refund(5)
    await s.release()
    await s.batch()
    await checkEnd(s, '7', end(0, 0))
  })
})

test('case 8 (F3): 5 to 4 to 5, A2 reruns, ship 5', { skip }, async () => {
  await withOrder({}, async (s) => {
    await reclassified(s)
    await s.growLine(-1)
    await s.allocate()
    await s.post()
    await s.growLine(1)
    await s.allocate()
    await s.batch()
    await s.allocated(20, 'A2 again')
    await s.ship(5)
    await checkEnd(s, '8', end(50, 20))
  })
})

test('case 9 (F4): old pins revalued from 4 to 3, full refund, nothing shipped', { skip }, async () => {
  await withOrder({}, async (s) => {
    await reclassified(s)
    await s.forgetPostedPrices()
    await s.revalue(4, 3)
    await s.refund(5)
    await s.release()
    await checkEnd(s, '9', end(0, 0))
  })
})

// The same fault needs a row that holds more than A2 pinned: a backorder filled after A2 grows the row in place.
test('case 9 (F4), a row grown after A2: old pins revalued from 4 to 3, full refund, nothing shipped', { skip }, async () => {
  await withOrder({ stock: [4] }, async (s) => {
    await s.allocate()
    await s.batch()
    await s.stockIn(s.main, 1)
    await s.allocate()
    await s.allocated(16, 'the growth')
    await s.forgetPostedPrices()
    await s.revalue(4, 3)
    await s.refund(5)
    await s.release()
    await checkEnd(s, '9 grown row', end(0, 0))
  })
})

for (const [suffix, options] of variants(true)) {
  for (const source of ['ims', 'shop'] as const) {
    test(`case 10: ship 2, refund 1 unshipped unit, ship 2 [${source}${suffix}]`, { skip }, async () => {
      await withOrder(options, async (s) => {
        await s.startShipped(2)
        await s.refund(1, { source })
        await s.release()
        await s.ship(2)
        // A shop refund cancels the unshipped unit first, so it ends as the refund made in IMS does.
        await checkEnd(s, `10 ${source}${suffix}`, end(40, 16))
      })
    })
    test(`case 11: ship 2, refund 1 shipped unit with a return, ship 3 [${source}${suffix}]`, { skip }, async () => {
      await withOrder(options, async (s) => {
        await s.startShipped(2)
        // A shop refund returns a shipped unit only where its parcel was logged first; without one it cancels an unshipped unit.
        if (source === 'shop') await s.logParcel(1)
        await s.refund(1, { source, withReturn: true })
        await s.release()
        await s.ship(3)
        await checkEnd(s, `11 ${source}${suffix}`, end(40, 16))
      })
    })
  }
}

// A shop refund with no logged return cancels an unshipped unit, so the order then owes only 2 more units, not 3 (dispatch
// refuses the third): case 12 and the shop form of case 10 are the same sequence.
test('case 12: ship 2, refund 1 shipped unit with nothing back, ship what is still owed [shop]', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.startShipped(2)
    await s.refund(1, { source: 'shop' })
    await s.release()
    await assert.rejects(s.overShip(3), /would ship more than remains after refunds/)
    await s.ship(2)
    await checkEnd(s, '12 shop', end(40, 16))
  })
})

test('case 13: ship 5, refund 1 with a return', { skip }, async () => {
  await withOrder({}, async (s) => {
    await reclassified(s)
    await s.ship(5)
    await s.refund(1, { withReturn: true })
    await s.release()
    await checkEnd(s, '13', end(40, 16))
  })
})

test('case 14: ship 5, refund 1 with nothing back', { skip }, async () => {
  await withOrder({}, async (s) => {
    await reclassified(s)
    await s.ship(5)
    await s.refund(1)
    await s.release()
    await checkEnd(s, '14', end(40, 20))
  })
})

test('case 15: chargeback, nothing shipped', { skip }, async () => {
  await withOrder({}, async (s) => {
    await reclassified(s)
    await s.refund(5, { chargeback: true })
    await s.release()
    await checkEnd(s, '15', end(0, 0))
  })
})

test('case 16: chargeback after shipping 2', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.startShipped(2)
    await s.refund(5, { chargeback: true })
    await s.release()
    await s.batch()
    await checkEnd(s, '16', end(0, 8))
  })
})

test('case 17: chargeback after shipping 5', { skip }, async () => {
  await withOrder({}, async (s) => {
    await reclassified(s)
    await s.ship(5)
    await s.refund(5, { chargeback: true })
    await s.release()
    await checkEnd(s, '17', end(0, 20))
  })
})

test('case 18: refund 2, release, line grown by 2, A2 reruns, ship 5', { skip }, async () => {
  await withOrder({ stock: [7] }, async (s) => {
    await reclassified(s)
    await s.refund(2)
    await s.release()
    await s.allocated(12, 'the refund and release')
    await s.growLine(2)
    await s.allocate()
    await s.batch()
    await s.allocated(20, 'A2 again')
    await s.ship(5)
    await checkEnd(s, '18', end(50, 20))
  })
})

// ---------------------------------------------------------------------------
// Mixed cost: pins of 3 at 4 and 2 at 6. Only Allocated Inventory = 0 and Unearned = 0 carry over from the table;
// Inventory must mirror COGS.
// ---------------------------------------------------------------------------
const MIXED: Options = { layers: [{ qty: 3, unitCost: 4 }, { qty: 2, unitCost: 6 }] }

async function checkMixed(s: Scenario, label: string, sales: number) {
  const actual = await s.figures()
  console.log(`CASE ${label}: ${JSON.stringify(actual)} steps=${JSON.stringify(s.steps)}`)
  assert.deepEqual(s.steps, [])
  assert.equal(actual.allocated, 0, '1210')
  assert.equal(actual.unearned, 0, 'unearned')
  assert.equal(actual.sales, sales, 'sales')
  assert.equal(actual.inventory, -actual.cogs, 'inventory mirrors COGS')
}

test('mixed cost, case 1: refund 1, release, ship 4', { skip }, async () => {
  await withOrder(MIXED, async (s) => {
    await s.allocate()
    await s.batch()
    await s.allocated(24, 'the reclassification')
    await s.refund(1)
    await s.release()
    await s.ship(4)
    await checkMixed(s, 'mixed 1', 40)
  })
})

for (const path of ['no shipment', 'one unit already shipped'] as const) {
  test(`mixed cost, case 3: refund 1, release, refund 1, release, ship 3 [${path}]`, { skip }, async () => {
    await withOrder(MIXED, async (s) => {
      if (path !== 'no shipment') {
        await s.db.stockLevel.updateMany({ where: { warehouseId: s.main }, data: { quantity: 1 } })
        await s.allocate()
        await s.confirm()
        await s.db.stockLevel.updateMany({ where: { warehouseId: s.main }, data: { quantity: 5 } })
      }
      await s.allocate()
      await s.batch()
      await s.allocated(24, 'the reclassification')
      if (path !== 'no shipment') await s.ship(1)
      for (let i = 0; i < 2; i++) {
        await s.refund(1)
        await s.release()
      }
      await s.ship(path === 'no shipment' ? 3 : 2)
      await checkMixed(s, `mixed 3 ${path}`, 30)
    })
  })
}

// ---------------------------------------------------------------------------
// Refunds are netted by the layer they name, newest pin first, everywhere the pins are read.
// ---------------------------------------------------------------------------
test('mixed cost, case 1 with a late landed cost on the old layer before the shipment is journaled', { skip }, async () => {
  await withOrder(MIXED, async (s) => {
    await s.allocate()
    await s.batch()
    await s.allocated(24, 'the reclassification')
    await s.refund(1)
    await s.release()
    await s.allocated(18, 'the refund of the unit at 6')
    assert.equal(await s.dispatch(), 4, 'units dispatched')
    await s.lateCost(4, 5)
    await s.batch()
    const journal = await s.lastShipmentJournal()
    const figures = await s.figures()
    console.log(`CASE late cost: ${JSON.stringify(figures)} shipment journal=${JSON.stringify(journal)}`)
    assert.deepEqual(journal, ['CR 1210 18', 'CR 1250 3', 'CR 4000 40', 'DR 2100 40', 'DR 5000 21'])
    assert.deepEqual([figures.allocated, figures.cogs, figures.inventory, figures.unearned], [0, 21, -18, 0])
  })
})

test('mixed cost: a second refund does not take the pin the first one took, after the line grew', { skip }, async () => {
  await withOrder({ layers: [{ qty: 3, unitCost: 4 }, { qty: 2, unitCost: 6 }, { qty: 4, unitCost: 8 }] }, async (s) => {
    await s.allocate()
    await s.batch()
    await s.allocated(24, 'the reclassification')
    await s.refund(1)
    await s.release()
    await s.allocated(18, 'the first refund')
    await s.growLine(1)
    await s.allocate()
    await s.batch()
    await s.allocated(24, 'the grown unit is reclassified at 6: the order already holds the three at 4')
    await s.refund(1)
    await s.release()
    await s.allocated(18, 'the second refund takes the unit at 6')
    await s.ship(4)
    const figures = await s.figures()
    console.log(`CASE second refund: ${JSON.stringify(figures)} steps=${JSON.stringify(s.steps)}`)
    assert.deepEqual(s.steps, [])
    assert.deepEqual([figures.allocated, figures.cogs, figures.inventory, figures.sales], [0, 18, -18, 40])
  })
})

test('the shipment journal does not net a deleted refund out of the pins', { skip }, async () => {
  await withOrder({}, async (s) => {
    await reclassified(s)
    assert.equal(await s.dispatch(), 5, 'units dispatched')
    // Both set by hand. A soft-deleted refund row naming a pin (IMS refuses to delete a refund that released Allocated
    // Inventory), and a shipment with no cost snapshot, which the journal costs from the pins still standing.
    const [row] = await s.rows()
    await s.db.salesOrderRefund.create({
      data: {
        orderId: s.orderId, creditNoteNumber: `ABDEL-${s.orderId.slice(-8)}`, totalForeign: 10, totalBase: 10, deletedAt: new Date(),
        lines: { create: [{ description: 'ab', qty: 1, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10, totalBase: 10, costLayerSnapshot: [{ costLayerId: (row.costLayerSnapshot as Array<{ costLayerId: string }>)[0].costLayerId, qty: '1', unitCostBase: '4', orderAllocationId: row.id, source: 'allocation' }] }] },
      },
    })
    await s.db.shipmentLine.updateMany({ where: { shipment: { orderId: s.orderId } }, data: { costLayerSnapshot: s.rig.Prisma.DbNull } })
    await s.db.shipment.updateMany({ where: { orderId: s.orderId }, data: { cogsBatchAmount: null } })
    // Such a shipment consumed no layer when it left; the journal does that for it.
    await s.db.costLayer.updateMany({ where: { id: (row.costLayerSnapshot as Array<{ costLayerId: string }>)[0].costLayerId }, data: { remainingQty: 5 } })
    await s.batch()
    assert.ok((await s.lastShipmentJournal()).includes('CR 1210 20'), 'all 5 pinned units are relieved')
  })
})

test('the refunded-order check reads the database: silent when closed, reports a finished order left open', { skip }, async () => {
  await withOrder({}, async (s) => {
    await reclassified(s)
    const refundId = await s.refund(1)
    await s.release()
    await s.ship(4)
    assert.deepEqual(await s.openFindings(), [], 'closed at 0')
    // Set by hand, standing for any path that loses the refund's relief.
    await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { allocatedReliefAmount: 0 } })
    assert.deepEqual(await s.openFindings(), [4])
  })
})

// ---------------------------------------------------------------------------
// Concurrency, on case 1.
// ---------------------------------------------------------------------------
test('case 1 with a landed cost correction running against the release', { skip }, async () => {
  for (let round = 0; round < 6; round++) {
    await withOrder({}, async (s) => {
      await reclassified(s)
      await s.refund(1)
      await Promise.all([s.release({ post: false }), s.revalue(4, 3)])
      await s.post()
      await s.allocated(16, `the release (round ${round}): the reversal is what A2 posted, not the revalued cost`)
      for (const row of await s.rows()) {
        for (const entry of (row.costLayerSnapshot ?? []) as Array<Record<string, string>>) {
          assert.deepEqual([Number(entry.unitCostBase), Number(entry.postedUnitCostBase)], [3, 4], 'neither writer lost the other')
        }
      }
      await s.revalue(3, 4)
      await s.ship(4)
      await checkEnd(s, `concurrency revaluation ${round}`, end(40, 16))
    })
  }
})

test('case 1 with the release racing the retry of a failed staging', { skip }, async () => {
  for (let round = 0; round < 8; round++) {
    await withOrder({}, async (s) => {
      await reclassified(s)
      if (round % 2) await s.confirm()
      const refundId = await s.refundFailingStaging(1)
      let held = false
      const calls = [async () => { held = await s.release({ post: false, mayWait: true }) === 'waiting' }, () => s.retry(refundId)]
      if (round % 4 > 1) calls.reverse()
      await Promise.all(calls.map((call) => call()))
      // The release that came first changed nothing and runs after the retry, as the retry action does it.
      if (held) await s.release({ post: false })
      await s.post()
      await s.allocated(16, `the race (round ${round})`)
      await s.ship(4)
      await checkEnd(s, `concurrency retry ${round}`, end(40, 16))
    })
  }
})

// ---------------------------------------------------------------------------
// The manual allocation editor, "add allocation" and the over-allocation release on an order the batch has stamped:
// units kept keep their pins, units taken off are reversed once, units added are reclassified by the next pass.
// ---------------------------------------------------------------------------

/** When the edit happens: before the batch has reclassified anything, after it, or after a refunded unit was released. */
const WHEN = ['before the batch', 'after the batch', 'after a partial refund'] as const
type When = (typeof WHEN)[number]

/** Allocates, then reclassifies and refunds as `when` says. Returns the units the order still owes and whether 1210 is debited. */
async function reach(s: Scenario, when: When) {
  await s.allocate()
  if (when === 'before the batch') return { owed: 5, debited: false }
  await s.batch()
  await s.allocated(20, 'the reclassification')
  if (when === 'after the batch') return { owed: 5, debited: true }
  await s.refund(1)
  await s.release()
  await s.allocated(16, 'the refund and release')
  return { owed: 4, debited: true }
}

/** Ships `units`, then checks Allocated Inventory is closed and only those units left stock. */
async function shipAndClose(s: Scenario, label: string, units: number, cost = 4) {
  await s.ship(units)
  const figures = await s.figures()
  console.log(`CASE ${label}: ${JSON.stringify(figures)} steps=${JSON.stringify(s.steps)}`)
  assert.deepEqual(s.steps, [])
  assert.deepEqual([figures.allocated, figures.cogs, figures.inventory], [0, units * cost, -units * cost])
}

for (const [suffix, options] of variants(true)) for (const when of WHEN) {
  if (!options.kit) test(`manual edit: decrease by one [${when}${suffix}]`, { skip }, async () => {
    await withOrder(options, async (s) => {
      const { owed, debited } = await reach(s, when)
      await s.edit(s.main, s.main, owed - 1)
      await s.allocated(debited ? (owed - 1) * 4 : 0, 'the decrease')
      await s.batch()
      await s.allocated((owed - 1) * 4, 'the next batch')
      await shipAndClose(s, `decrease ${when}${suffix}`, owed - 1)
    })
  })

  if (!options.kit) test(`manual edit: the row deleted, then added back [${when}${suffix}]`, { skip }, async () => {
    await withOrder(options, async (s) => {
      const { owed, debited } = await reach(s, when)
      await s.edit(s.main, s.main, 0)
      await s.allocated(0, 'the delete')
      await s.batch()
      await s.allocated(0, 'a batch with nothing allocated')
      await s.add(s.main, owed)
      await s.batch()
      await s.allocated(owed * 4, `the units added back${debited ? '' : ' (first reclassification)'}`)
      await shipAndClose(s, `delete and add ${when}${suffix}`, owed)
    })
  })

  if (!options.kit) test(`manual edit: the row moved to the second warehouse [${when}${suffix}]`, { skip }, async () => {
    await withOrder({ ...options, stock: [5, 5] }, async (s) => {
      const { owed, debited } = await reach(s, when)
      await s.edit(s.main, s.second, owed)
      assert.deepEqual(await s.held(), [`second ${owed}`])
      await s.allocated(debited ? owed * 4 : 0, 'the move')
      await s.batch()
      await s.allocated(owed * 4, 'the next batch')
      await shipAndClose(s, `move ${when}${suffix}`, owed)
    })
  })

  if (!options.kit) test(`manual edit: a reduced row grown again [${when}${suffix}]`, { skip }, async () => {
    await withOrder(options, async (s) => {
      const { owed, debited } = await reach(s, when)
      await s.edit(s.main, s.main, owed - 2)
      await s.edit(s.main, s.main, owed)
      await s.allocated(debited ? (owed - 2) * 4 : 0, 'two units off and on again')
      await s.batch()
      await s.allocated(owed * 4, 'the next batch')
      await shipAndClose(s, `grow ${when}${suffix}`, owed)
    })
  })

  test(`over-allocation release: stock removal takes units [${when}${suffix}]`, { skip }, async () => {
    await withOrder(options, async (s) => {
      const { owed, debited } = await reach(s, when)
      // After a refund the release has freed one unit, so one more has to go before the order gives any up.
      await s.remove(s.main, 5 - owed + 2)
      assert.deepEqual(await s.held(), [`main ${owed - 2}`])
      await s.allocated(debited ? (owed - 2) * 4 : 0, 'the removal')
      await s.batch()
      await s.allocated((owed - 2) * 4, 'the next batch')
      await shipAndClose(s, `removal ${when}${suffix}`, owed - 2)
    })
  })

  test(`over-allocation release: the whole row, then stock comes back [${when}${suffix}]`, { skip }, async () => {
    await withOrder(options, async (s) => {
      const { owed } = await reach(s, when)
      await s.remove(s.main, 5)
      assert.deepEqual(await s.held(), [])
      await s.allocated(0, 'the removal')
      await s.stockIn(s.main, owed)
      await s.allocate()
      await s.batch()
      await s.allocated(owed * 4, 'the units allocated again')
      await shipAndClose(s, `removal of all ${when}${suffix}`, owed)
    })
  })
}

for (const [suffix, options] of variants(true)) for (const how of ['editor', 'add allocation'] as const) {
  if (!options.kit || how === 'add allocation') test(`units added after the batch are reclassified by the next pass only [${how}${suffix}]`, { skip }, async () => {
    await withOrder({ ...options, stock: [3] }, async (s) => {
      await s.allocate()
      await s.batch()
      await s.allocated(12, 'the reclassification of 3')
      await s.stockIn(s.main, 2)
      if (how === 'editor') await s.edit(s.main, s.main, 5)
      else await s.add(s.main, 2)
      await s.allocated(12, 'the addition')
      await s.batch()
      await s.allocated(20, 'the next batch: the 2 new units once')
      await s.batch()
      await s.allocated(20, 'a further batch')
      await shipAndClose(s, `added ${how}${suffix}`, 5)
    })
  })
}

test('units added in the second warehouse after the batch, then merged back into one row', { skip }, async () => {
  await withOrder({ stock: [3, 2] }, async (s) => {
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { shipFromWarehouseId: s.main } })
    await s.add(s.main, 3)
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { status: 'ALLOCATED' } })
    await s.batch()
    await s.allocated(12, 'the reclassification of 3')
    await s.add(s.second, 2)
    await s.batch()
    await s.allocated(20, 'the 2 added')
    await s.stockIn(s.main, 2)
    await s.edit(s.second, s.main, 2)
    assert.deepEqual(await s.held(), ['main 5'])
    await s.allocated(20, 'the merge')
    await s.batch()
    await s.allocated(20, 'the next batch')
    await shipAndClose(s, 'merge', 5)
  })
})

test('after a partial refund, a row merged into another keeps the balance', { skip }, async () => {
  await withOrder({ stock: [3, 2] }, async (s) => {
    await reclassified(s)
    await s.refund(1)
    await s.release()
    assert.deepEqual(await s.held(), ['main 3', 'second 1'])
    await s.stockIn(s.main, 1)
    await s.edit(s.second, s.main, 1)
    assert.deepEqual(await s.held(), ['main 4'])
    await s.allocated(16, 'the merge')
    await s.batch()
    await s.allocated(16, 'the next batch')
    await shipAndClose(s, 'refund then merge', 4)
  })
})

test('repeated edits each reverse and reclassify only what changed', { skip }, async () => {
  await withOrder({ stock: [5, 5] }, async (s) => {
    await reclassified(s)
    await s.edit(s.main, s.main, 4)
    await s.allocated(16, '5 to 4')
    await s.edit(s.main, s.main, 4)
    await s.allocated(16, 'saved unchanged')
    await s.edit(s.main, s.main, 2)
    await s.allocated(8, '4 to 2')
    await s.add(s.second, 3)
    await s.batch()
    await s.allocated(20, '3 added in the second warehouse')
    await s.edit(s.main, s.second, 2)
    assert.deepEqual(await s.held(), ['second 5'])
    await s.allocated(20, 'merged into the second warehouse')
    await s.edit(s.second, s.main, 5)
    await s.allocated(20, 'moved back')
    await s.edit(s.main, s.main, 1)
    await s.allocated(4, 'down to 1')
    await s.edit(s.main, s.main, 0)
    await s.allocated(0, 'deleted')
    await s.add(s.main, 2)
    await s.edit(s.main, s.main, 5)
    await s.batch()
    await s.allocated(20, 'all 5 again')
    await shipAndClose(s, 'repeated', 5)
  })
})

test('deallocate and allocate again after the batch: the units are reclassified again', { skip }, async () => {
  await withOrder({}, async (s) => {
    await reclassified(s)
    await s.deallocate()
    await s.allocated(0, 'the deallocation')
    await s.allocate()
    await s.batch()
    await s.allocated(20, 'allocated again')
    await shipAndClose(s, 'deallocate', 5)
  })
})

/** Pins of 3 at 4 and 2 at 6: the editor keeps the oldest pins, which are the layers dispatch then takes. */
for (const change of ['decrease', 'removal'] as const) {
  test(`mixed cost: ${change} from 5 to 4 reverses the unit at 6`, { skip }, async () => {
    await withOrder(MIXED, async (s) => {
      await s.allocate()
      await s.batch()
      await s.allocated(24, 'the reclassification')
      if (change === 'decrease') await s.edit(s.main, s.main, 4)
      else await s.remove(s.main, 1)
      await s.allocated(18, `the ${change}`)
      await s.batch()
      // The removal took the newest layer (the unit at 6), so both leave 3 at 4 and 1 at 6 or 4 to dispatch.
      await s.ship(4)
      const figures = await s.figures()
      console.log(`CASE mixed ${change}: ${JSON.stringify(figures)} steps=${JSON.stringify(s.steps)}`)
      assert.deepEqual(s.steps, [])
      assert.deepEqual([figures.allocated, figures.cogs, figures.inventory], [0, 18, -18])
    })
  })
}

test('mixed cost: after a refund of the unit at 6, a further decrease reverses one unit at 4', { skip }, async () => {
  await withOrder(MIXED, async (s) => {
    await s.allocate()
    await s.batch()
    await s.refund(1)
    await s.release()
    await s.allocated(18, 'the refund')
    await s.edit(s.main, s.main, 3)
    await s.allocated(12, 'the decrease: the oldest three pins stay, all at 4')
    await shipAndClose(s, 'mixed refund then decrease', 3)
  })
})

test('the manual editor still refuses a change once a shipment is journaled', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.startShipped(2)
    const [row] = await s.rows()
    const edited = await s.rig.updateAllocation(row.id, s.main, 4)
    assert.match(edited.error ?? '', /after shipments have been posted/)
    const added = await s.rig.addAllocation(s.orderId, row.lineId, row.productId, s.second, 1)
    assert.match(added.error ?? '', /after shipments have been posted/)
    await s.ship(3)
  })
})

test('a manual edit while the batch runs', { skip }, async () => {
  for (let round = 0; round < 12; round++) {
    await withOrder({ stock: [5, 5] }, async (s) => {
      await s.allocate()
      // Half the rounds start stamped, half with everything still to reclassify.
      if (round % 2) await s.batch()
      const [row] = await s.rows()
      const shape = round % 3
      const edit = () => s.rig.updateAllocation(row.id, shape === 1 ? s.second : s.main, shape === 2 ? 0 : shape === 1 ? 5 : 3)
      const calls: Array<() => Promise<unknown>> = [edit, () => s.rig.runDailyBatchSync().then((run) => assert.deepEqual(run.errors, []))]
      if (round % 4 > 1) calls.reverse()
      const results = await Promise.all(calls.map((call) => call()))
      const edited = results.find((result) => result && typeof result === 'object' && 'success' in result) as { success: boolean; error?: string }
      assert.equal(edited.success, true, edited.error)
      await s.post()
      await s.batch()
      const owed = [3, 5, 0][shape]
      await s.allocated(owed * 4, `the race (round ${round})`)
      if (owed > 0) await shipAndClose(s, `race ${round}`, owed)
      else assert.deepEqual(s.steps, [])
    })
  }
})

// ---------------------------------------------------------------------------
// Fractional costs. Each reversal is rounded to pence, so several of them can leave a penny or two of the debit: the one
// that takes the last reclassified unit off the order takes exactly what is open.
// ---------------------------------------------------------------------------

/** Units come off one at a time (or as named), then all 5 are allocated again, reclassified and shipped. 1210 ends at 0. */
async function takenOffThenAgain(s: Scenario, how: 'editor' | 'rebalancer' | 'editor then deallocation' | 'rebalancer then deallocation', units: number) {
  await s.allocate()
  await s.batch()
  const one = how.startsWith('editor') ? (left: number) => s.edit(s.main, s.main, left) : () => s.takeOff(s.main, 1)
  const last = how.endsWith('deallocation') ? 1 : 0
  for (let left = units - 1; left >= last; left--) await one(left)
  if (last) await s.deallocate()
  assert.deepEqual(await s.held(), [])
  await s.allocated(0, 'every unit taken off')
  await s.allocate()
  await s.batch()
  await s.ship(5)
  await s.allocated(0, 'the shipment of the units allocated again')
  assert.deepEqual(s.steps, [])
}

const ROUNDING: Array<[string, number]> = [['reversals round down', 1.3333], ['reversals round up', 1.6667], ['two halves', 1.334]]
for (const [direction, unitCost] of ROUNDING) for (const how of ['editor', 'rebalancer', 'editor then deallocation', 'rebalancer then deallocation'] as const) {
  test(`fractional cost, ${direction}: one at a time by ${how}`, { skip }, async () => {
    await withOrder({ unitCost, stock: [5] }, async (s) => { await takenOffThenAgain(s, how, 5) })
  })
}

test('fractional cost: 2 units, 2 to 1 to 0', { skip }, async () => {
  await withOrder({ unitCost: 1.334, stock: [2] }, async (s) => {
    await s.allocate()
    await s.batch()
    await s.edit(s.main, s.main, 1)
    await s.edit(s.main, s.main, 0)
    await s.allocated(0, 'deleted')
    await s.stockIn(s.main, 3)
    await s.allocate()
    await s.batch()
    await s.ship(5)
    await s.allocated(0, 'the shipment')
    assert.deepEqual(s.steps, [])
  })
})

const KITS: Array<[string, Part[]]> = [
  ['reversals round down', [{ factor: 1, unitCost: 1.3333 }, { factor: 1, unitCost: 2.3333 }, { factor: 1, unitCost: 0.7833 }]],
  ['reversals round up', [{ factor: 1, unitCost: 1.3367 }, { factor: 1, unitCost: 2.3367 }, { factor: 1, unitCost: 0.7867 }]],
]
for (const [direction, kit] of KITS) for (const how of ['one stock removal', 'deallocation'] as const) {
  test(`fractional cost kit, ${direction}: ${how}`, { skip }, async () => {
    await withOrder({ kit }, async (s) => {
      await s.allocate()
      await s.batch()
      if (how === 'deallocation') await s.deallocate()
      else await s.remove(s.main, 5)
      await s.allocated(0, how)
      if (how !== 'deallocation') await s.stockIn(s.main, 5)
      await s.allocate()
      await s.batch()
      await s.ship(5)
      await s.allocated(0, 'the shipment')
      assert.deepEqual(s.steps, [])
    })
  })
}

test('fractional cost: a real amount left open by a refused reversal is never swept into a later one', { skip }, async () => {
  await withOrder({ unitCost: 1.3333 }, async (s) => {
    await s.allocate()
    await s.batch()
    await s.db.accountingSyncLog.updateMany({ where: { type: 'DAILY_BATCH_INVENTORY_ALLOC' }, data: { status: 'PENDING' } })
    const [row] = await s.rows()
    const refused = await s.rig.updateAllocation(row.id, s.main, 3)
    assert.equal(refused.success, true, refused.error)
    await s.post()
    await s.allocated(6.67, 'the refused reversal')
    await s.edit(s.main, s.main, 0)
    // The 2 refused units (2.67) are still owed by hand, as the refusal says: only the 3 reversed now come off (4.00).
    await s.allocated(2.67, 'the deletion')
    assert.deepEqual(s.steps, [])
  })
})

/** A refund of 1 whose staging failed, then every unit comes off: what a later retry does must not relieve a unit twice. */
for (const released of [true, false]) for (const retried of ['never', 'before the units are added', 'after the batch', 'after the shipment'] as const) {
  test(`unread refund relief: ${released ? 'released then ' : ''}row deleted, 4 added again [retry ${retried}]`, { skip }, async () => {
    await withOrder({}, async (s) => {
      await reclassified(s)
      const refundId = await s.refundFailingStaging(1)
      if (released) await s.releaseBeforeRetry()
      await s.edit(s.main, s.main, 0)
      await s.allocated(0, 'the deletion')
      if (retried === 'before the units are added') await s.retry(refundId)
      await s.allocated(0, 'the deletion and retry')
      await s.add(s.main, 4)
      await s.batch()
      await s.allocated(16, 'the 4 added again')
      if (retried === 'after the batch') await s.retry(refundId)
      await s.allocated(16, 'the retry')
      // Dispatch waits for the post-refund release where none has run yet, but not for that of a refund still waiting for its accounting.
      if (!released && retried !== 'never' && retried !== 'after the shipment') await s.release()
      await s.allocated(16, 'the release')
      await s.ship(4)
      await s.allocated(0, 'the shipment')
      if (retried === 'after the shipment') await s.retry(refundId)
      await s.allocated(0, 'the end')
      assert.deepEqual(s.steps, [])
    })
  })
}

/** A small seeded generator, so a failing sequence can be replayed. */
function random(seed: number) {
  let state = seed
  return (below: number) => {
    state = (state * 48271) % 2147483647
    return state % below
  }
}

/**
 * Random editor, add, release, deallocation and allocation steps. The expectation is kept here, apart from the code: 1210
 * is what the reclassified units still on the order cost (to within rounding), exactly 0 whenever none is, and exactly 0
 * after the last allocation ships.
 */
for (const [seed, unitCost] of [[11, 1.3333], [23, 1.6667], [37, 0.7835], [41, 2.3349], [53, 1.005], [67, 3.4999]] as const) {
  test(`fractional cost: random sequence ${seed} at ${unitCost}`, { skip }, async () => {
    await withOrder({ unitCost, stock: [8] }, async (s) => {
      const next = random(seed)
      let held = 0
      let debited = 0
      const trace: string[] = []
      const check = async (step: string) => {
        trace.push(step)
        const actual = (await s.figures()).allocated
        const expected = debited * unitCost
        if (debited === 0 ? actual !== 0 : Math.abs(actual - expected) > 0.05) assert.fail(`1210 ${actual}, expected ${expected.toFixed(4)} after ${trace.join(', ')}`)
      }
      const takenTo = (left: number) => { held = left; debited = Math.min(debited, left) }
      for (let round = 0; round < 3; round++) {
        for (let step = 0; step < 12; step++) {
          const choice = next(6)
          if (held === 0) {
            if (choice < 3) { held = 1 + next(5); await s.add(s.main, held) } else { held = 5; await s.allocate() }
            // The batch takes allocated orders; "add allocation" leaves the status to the operator.
            await s.db.salesOrder.update({ where: { id: s.orderId }, data: { status: 'ALLOCATED' } })
            await check(`hold ${held}`)
          } else if (choice === 0) {
            takenTo(next(held)); await s.edit(s.main, s.main, held); await check(`edit down to ${held}`)
          } else if (choice === 1) {
            const by = 1 + next(held); takenTo(held - by); await s.takeOff(s.main, by); await check(`release ${by}`)
          } else if (choice === 2 && held < 5) {
            const by = 1 + next(5 - held); held += by; await s.add(s.main, by); await check(`add ${by}`)
          } else if (choice === 3 && step % 4 === 3) {
            takenTo(0); await s.deallocate(); await check('deallocate')
          } else {
            await s.batch(); debited = held; await check('batch')
          }
        }
        if (held > 0) { takenTo(0); await s.deallocate() }
        await check('round end')
      }
      await s.allocate()
      await s.batch()
      await s.ship(5)
      debited = 0
      await check('shipped')
      assert.deepEqual(s.steps, [])
    })
  })
}
