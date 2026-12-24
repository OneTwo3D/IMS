import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { config } from 'dotenv'

/**
 * One order of one line (a plain product, or a kit of two components), against a real Postgres, driven through the app's own
 * allocation, shipment, daily batch, refund, retry, returns-inbox restock and release code. Price 10, cost 4 per unit, 5 ordered.
 *
 * Offline: the batch only writes PENDING sync-log rows (marked SYNCED here, standing for the connector) and the refund service only
 * RETURNS its syncs. Used by the shop-refund tests; the caller imports './scratch-database-setup' first.
 */

export const TRANSIT_SWITCH = 'refund_returns_in_transit_enabled'
export const BATCH_TYPES = ['DAILY_BATCH_REVENUE_DEFERRAL', 'DAILY_BATCH_INVENTORY_ALLOC', 'DAILY_BATCH_GROUP_B'] as const
const RETURN_TYPES = ['STOCK_RECEIPT', 'INVENTORY_ADJUSTMENT'] as const

const SETTINGS: Array<[string, string]> = [
  ['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_cogs_account', '5000'], ['xero_inventory_account', '1200'],
  ['xero_allocated_inventory_account', '1210'], ['xero_unearned_revenue_account', '2100'], ['xero_sales_account', '4000'],
  ['xero_transit_account', '1250'],
]
export const accountingSettings = {
  connector: 'xero', syncEnabled: true, salesAccount: '4000', shippingAccount: '4010', discountAccount: '', cogsAccount: '5000',
  inventoryRevaluationAccount: '', inventoryAccount: '1200', allocatedInventoryAccount: '1210', unearnedRevenueAccount: '2100',
  transitAccount: '1250', accountsReceivableAccount: '', accountsPayableAccount: '', realisedFxGainLossAccount: '',
  unrealisedFxGainLossAccount: '', manufacturingOverheadAccount: '', euVatIossAccount: '', euVatDdpAccount: '', euFeeAccount: '',
  roundingDifferenceAccount: '', paymentAccountMap: '{}', invoiceUrlTemplate: '', billUrlTemplate: '', reverseChargeSalesTaxType: '',
} as never

type JournalLine = { accountCode: string; debit?: number; credit?: number }

export async function openShopRefundRig() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const [{ Prisma }, { db }, refunds, allocation, shipments, { runDailyBatchSync }, { restockWmsReturnInboxTx }, netting] = await Promise.all([
    import('@/app/generated/prisma/client'),
    import('@/lib/db'),
    import('@/lib/domain/sales/refund-service'),
    import('@/lib/domain/sales/allocation-service'),
    import('@/lib/domain/sales/shipment-service'),
    import('@/lib/connectors/xero/daily-sync'),
    import('@/lib/domain/inventory/wms-return-restock'),
    import('@/lib/domain/sales/refund-demand-netting'),
  ])
  return { Prisma, db, ...refunds, ...allocation, ...shipments, runDailyBatchSync, restockWmsReturnInboxTx, ...netting }
}
export type ShopRefundRig = Awaited<ReturnType<typeof openShopRefundRig>>

export type ShopRefundOptions = {
  kit?: boolean
  /** Returns in transit switch (default off). */
  transit?: boolean
  /** Units ordered (default 5). */
  ordered?: number
  /** Units in stock at first (default: all of them). The rest is backordered until `receive`. */
  stock?: number
  /** Two order lines of the same product, of these quantities (instead of one line). */
  lines?: number[]
}

export async function shopRefundScenario(rig: ShopRefundRig, options: ShopRefundOptions = {}) {
  const { Prisma, db } = rig
  const D = (v: string | number) => new Prisma.Decimal(String(v))
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
  const settings: Array<[string, string]> = [...SETTINGS, [TRANSIT_SWITCH, options.transit ? 'true' : 'false']]
  const previous = await db.setting.findMany({ where: { key: { in: settings.map(([key]) => key) } } })
  for (const [key, value] of settings) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  await db.accountingSyncLog.deleteMany({ where: { type: { in: [...BATCH_TYPES, ...RETURN_TYPES] } } })
  const main = await db.warehouse.create({ data: { code: `SM${suffix.slice(0, 8)}`, name: `shop main ${suffix}`, availableForSale: true }, select: { id: true } })
  const returns = await db.warehouse.create({ data: { code: `SR${suffix.slice(0, 8)}`, name: `shop returns ${suffix}`, availableForSale: false }, select: { id: true } })

  const lineQtys = options.lines ?? [options.ordered ?? 5]
  const ordered = lineQtys.reduce((a, b) => a + b, 0)
  const stock = options.stock ?? ordered
  const product = await db.product.create({ data: { sku: `SH-${suffix}`, name: `sh ${suffix}`, type: options.kit ? 'KIT' : 'SIMPLE', oversellAllowed: false }, select: { id: true } })
  const parts: Array<{ productId: string; factor: number; unitCost: number }> = []
  for (const [index, part] of (options.kit ? [{ factor: 1, unitCost: 2 }, { factor: 2, unitCost: 1 }] : [{ factor: 1, unitCost: 4 }]).entries()) {
    const productId = options.kit
      ? (await db.product.create({ data: { sku: `SHC${index}-${suffix}`, name: `shc ${index}`, type: 'SIMPLE', oversellAllowed: false }, select: { id: true } })).id
      : product.id
    if (options.kit) await db.productComponent.create({ data: { productId: product.id, componentId: productId, qty: D(part.factor) } })
    parts.push({ ...part, productId })
  }
  const productIds = [...new Set([product.id, ...parts.map((part) => part.productId)])]
  const addStock = async (units: number) => {
    for (const part of parts) {
      await db.costLayer.create({ data: { productId: part.productId, warehouseId: main.id, receivedQty: D(units * part.factor), remainingQty: D(units * part.factor), unitCostBase: D(part.unitCost) } })
      await db.stockLevel.upsert({
        where: { productId_warehouseId: { productId: part.productId, warehouseId: main.id } },
        create: { productId: part.productId, warehouseId: main.id, quantity: D(units * part.factor), reservedQty: D(0) },
        update: { quantity: { increment: D(units * part.factor) } },
      })
    }
  }
  if (stock > 0) await addStock(stock)

  const total = 10 * ordered
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `SH-${suffix.slice(0, 8)}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: D(1),
      subtotalForeign: D(total), totalForeign: D(total), subtotalBase: D(total), taxBase: D(0), totalBase: D(total),
      accountingInvoiceId: `INV-${suffix}`, paidAt: new Date(), shipFromWarehouseId: main.id,
      lines: {
        create: lineQtys.map((qty) => ({ productId: product.id, description: 'sh', qty: D(qty), unitPriceForeign: D(10), unitPriceBase: D(10), taxForeign: D(0), taxBase: D(0), totalForeign: D(10 * qty), totalBase: D(10 * qty) })),
      },
    },
    select: { id: true, lines: { select: { id: true, qty: true }, orderBy: { id: 'asc' } } },
  })
  const lineId = order.lines[0]!.id

  const allocate = () => rig.allocateSalesOrder(db, { orderId: order.id })
  await allocate()

  const batch = async () => {
    const run = await rig.runDailyBatchSync()
    assert.deepEqual(run.errors, [], 'the batch ran clean')
    await db.accountingSyncLog.updateMany({ where: { type: { in: [...BATCH_TYPES] } }, data: { status: 'SYNCED' } })
  }

  const move = async (shipmentId: string, statuses: string[]) => {
    for (const targetStatus of statuses) {
      const moved = await rig.transitionShipmentStatus(db, { shipmentId, targetStatus })
      assert.equal(moved.success, true, `${targetStatus} (${JSON.stringify(moved)})`)
    }
  }
  /** A new draft of everything still to send, cut down to `units` line units (all of it when not given). Returns the draft id. */
  const draft = async (units?: number) => {
    const { createdShipments } = await rig.confirmSalesOrderShipments(db, order.id)
    const id = createdShipments[0]!.id
    if (units != null) {
      const lines = await db.shipmentLine.findMany({ where: { shipmentId: id }, select: { id: true, productId: true } })
      for (const line of lines) await db.shipmentLine.update({ where: { id: line.id }, data: { qty: D(units * parts.find((p) => p.productId === line.productId)!.factor) } })
    }
    return id
  }
  const dispatch = (shipmentId: string) => move(shipmentId, ['PICKING', 'PACKED', 'SHIPPED'])
  const ship = async (units?: number) => dispatch(await draft(units))
  /** Line units actually dispatched, counted on the first component. */
  const shippedUnits = async () => Number((await db.shipmentLine.aggregate({ where: { productId: parts[0]!.productId, shipment: { orderId: order.id, status: 'SHIPPED' } }, _sum: { qty: true } }))._sum.qty ?? 0) / parts[0]!.factor

  const refundJournals: JournalLine[][] = []
  let creditNotes = 0
  let externalRefundId = Math.floor(Math.random() * 1_000_000_000)
  type RefundHow = { noWarehouse?: boolean; inIms?: boolean; lines?: Array<{ lineId: string; qty: number; unmatched?: boolean }>; externalRefundId?: number; client?: ShopRefundRig['db'] }
  const request = (qty: number, how: RefundHow = {}, settingsFor: typeof accountingSettings = accountingSettings) => {
    const lines = how.lines ?? [{ lineId, qty }]
    return rig.createSalesOrderRefund(how.client ?? db, {
      orderId: order.id,
      // `unmatched`: a shop refund line IMS could not tie to a product.
      lines: lines.map((line) => ({ ...(line.unmatched ? { lineId: line.lineId, productId: null } : { lineId: line.lineId, productId: product.id }), description: 'sh', qty: line.qty, totalBase: line.qty * 10 })),
      reason: 'Customer refund', creditNotePrefix: `SH${suffix.slice(0, 6)}-`,
      ...(how.noWarehouse ? {} : { returnWarehouseId: returns.id }),
      ...(how.inIms ? {} : { externalRefundId: how.externalRefundId ?? ++externalRefundId }),
      accountingSettings: settingsFor, activeAccountingConnector: 'xero',
    })
  }
  const queueReversals = async (syncs: unknown) => {
    for (const sync of (syncs ?? []) as Array<{ type: string; referenceType: string; referenceId: string; idempotencyKey?: string; payload: Record<string, unknown> }>) {
      const lines = (sync.payload as { lines?: JournalLine[] }).lines
      if (lines && sync.type !== 'CREDIT_NOTE') refundJournals.push(lines)
      await db.accountingSyncLog.create({ data: { connector: 'xero', type: sync.type as never, status: 'SYNCED', referenceType: sync.referenceType, referenceId: sync.referenceId, payload: { ...sync.payload, _idempotencyKey: sync.idempotencyKey } as never } })
      if (sync.type === 'COGS_REVERSAL') await rig.recordRefundTransitFromSync(db, sync as never, { queued: true })
    }
  }
  /** What the refund's post-commit release does: give back the reservation of the units that will never ship. */
  const release = () => db.$transaction((tx) => rig.trimUnshippedAllocationsForRefundTx(tx, { orderId: order.id, noDemand: false, userId: null }))
  const refund = async (qty: number, how: RefundHow = {}) => {
    const result = await request(qty, how)
    assert.equal(result.success, true, `refund (${result.success ? '' : result.error})`)
    if (!result.success) throw new Error('unreachable')
    assert.equal(result.accountingWarning, undefined)
    creditNotes += qty * 10
    await queueReversals(result.accountingSyncs)
    await db.salesOrderRefund.update({ where: { id: result.createdRefund.id }, data: { accountingRetryRequired: false } })
    await release()
    return result
  }
  /** A refund whose second step really fails: saved, nothing staged or restocked, and NOTHING released. It is left waiting. */
  const refundWaiting = async (qty: number, how: RefundHow = {}) => {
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
  const refundFailingStaging = async (qty: number, how: RefundHow = {}) => {
    const refundId = await refundWaiting(qty, how)
    await release()
    return refundId
  }
  const retry = async (refundId: string) => {
    const result = await rig.retrySalesOrderRefundAccounting(db, { refundId, accountingSettings, activeAccountingConnector: 'xero' })
    assert.equal(result.success, true, `retry (${result.success ? '' : result.error})`)
    if (!result.success) return
    await queueReversals(result.accountingSyncs)
    await db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired: false } })
    await release()
  }

  /** A logged parcel of `units` line units in the returns inbox: one row per component. */
  const parcel = async (units: number, status: 'NEW' | 'UNDER_REVIEW' | 'QUARANTINED' | 'REFUNDED_ONLY' | 'DISMISSED' | 'REPLACED' | 'INSPECT' = 'NEW') => {
    const ids: string[] = []
    for (const part of parts) {
      ids.push((await db.wmsReturnsInbox.create({
        data: { connector: 'mintsoft', externalReturnId: `SH-${randomUUID()}`, orderId: order.id, productId: part.productId, qty: D(units * part.factor), warehouseId: returns.id, receivedAt: new Date(), status },
        select: { id: true },
      })).id)
    }
    return ids
  }
  /** The adjustment reason of a restock: its account is the credit side of the journal for units no refund covers. */
  const reason = await db.adjustmentReason.create({ data: { name: `returned ${suffix}`, accountCode: '4900' }, select: { id: true } })
  const restock = async (ids: string[]) => {
    for (const id of ids) {
      await db.$transaction((tx) => rig.restockWmsReturnInboxTx(tx, { id, warehouseId: returns.id, adjustmentReasonId: reason.id }, { receiptAccounting: { connector: 'xero', syncEnabled: true }, conditionCheck: false, connector: 'mintsoft', connectorLabel: 'Mintsoft' }), { timeout: 30_000 })
    }
  }
  const arrive = async (units: number) => { const ids = await parcel(units); await restock(ids); return ids }

  const ledgerLines = async () => {
    const rows = await db.accountingSyncLog.findMany({ where: { type: { in: [...BATCH_TYPES] } }, select: { payload: true, settlementBasis: true } })
    return [...rows.filter((row) => row.settlementBasis !== 'HELD_SHADOW').map((row) => (row.payload as { lines: JournalLine[] }).lines), ...refundJournals].flat()
  }
  const net = async (code: string) => Math.round((await ledgerLines()).filter((l) => l.accountCode === code).reduce((sum, l) => sum + (l.debit ?? 0) - (l.credit ?? 0), 0) * 100) / 100
  /** Ledger balances (DR - CR) over the batch and refund journals, plus the sales the order ends with. */
  const balances = async () => ({
    unearned: await net('2100'), allocated: await net('1210'), cogs: await net('5000'),
    sales: Math.round((total - creditNotes - await net('4000')) * 100) / 100,
  })
  const refundRows = () => db.salesOrderRefundLine.findMany({ where: { refund: { orderId: order.id } }, orderBy: [{ refund: { createdAt: 'asc' } }, { id: 'asc' }], select: { id: true, qty: true, bookedUnshippedQty: true, refundId: true } })
  /** The stored cancelled number of each refund line, oldest first. */
  const stored = async () => (await refundRows()).map((line) => (line.bookedUnshippedQty == null ? null : Number(line.bookedUnshippedQty)))
  /** What each refund line cancels of demand (the netted quantity), oldest first. */
  const netted = async () => {
    const rows = await rig.loadNettedRefundLines(db, { refund: { orderId: order.id, deletedAt: null } })
    const byId = new Map(rows.map((row) => [row.id, Number(row.qty)]))
    return (await refundRows()).map((line) => byId.get(line.id))
  }
  /** On hand (every warehouse), cost layer quantity and reservation, in LINE units, counted on each component. */
  const stockNow = async () => Promise.all(parts.map(async (part) => {
    const levels = await db.stockLevel.findMany({ where: { productId: part.productId }, select: { quantity: true, reservedQty: true } })
    const layers = await db.costLayer.findMany({ where: { productId: part.productId }, select: { remainingQty: true } })
    const units = (value: number) => Math.round((value / part.factor) * 1e4) / 1e4
    return {
      onHand: units(levels.reduce((s, l) => s + Number(l.quantity), 0)),
      layers: units(layers.reduce((s, l) => s + Number(l.remainingQty), 0)),
      reserved: units(levels.reduce((s, l) => s + Number(l.reservedQty), 0)),
    }
  }))
  /** Every component reads the same (a simple product has one). */
  const stockOf = async () => {
    const all = await stockNow()
    for (const one of all.slice(1)) assert.deepEqual(one, all[0], 'every component of the kit reads the same')
    return all[0]!
  }
  /** The stock-gain journal lines of the restocks of this order's parcels, net by account (DR - CR). */
  const restockJournal = async () => {
    const inboxIds = (await db.wmsReturnsInbox.findMany({ where: { orderId: order.id }, select: { id: true } })).map((r) => r.id)
    const rows = await db.accountingSyncLog.findMany({ where: { type: 'INVENTORY_ADJUSTMENT', referenceId: { in: inboxIds } }, select: { payload: true } })
    const byAccount: Record<string, number> = {}
    for (const line of rows.flatMap((row) => (row.payload as { lines: JournalLine[] }).lines)) byAccount[line.accountCode] = (byAccount[line.accountCode] ?? 0) + (line.debit ?? 0) - (line.credit ?? 0)
    return byAccount
  }
  /** On hand in the return warehouse, in line units. */
  const returnedOnHand = async () => Number((await db.stockLevel.findUnique({ where: { productId_warehouseId: { productId: parts[0]!.productId, warehouseId: returns.id } }, select: { quantity: true } }))?.quantity ?? 0) / parts[0]!.factor
  const refundWarehouses = async () => (await db.salesOrderRefund.findMany({ where: { orderId: order.id }, orderBy: { createdAt: 'asc' }, select: { returnWarehouseId: true } })).map((r) => (r.returnWarehouseId ? 'returns' : null))
  const activity = (action: string) => db.activityLog.findMany({ where: { entityId: order.id, action }, select: { description: true, level: true, metadata: true } })

  const clean = async () => {
    const documents = await db.returnExpectation.findMany({ where: { orderId: order.id }, select: { id: true } })
    const refundIds = (await db.salesOrderRefund.findMany({ where: { orderId: order.id }, select: { id: true } })).map((r) => r.id)
    const inboxIds = (await db.wmsReturnsInbox.findMany({ where: { orderId: order.id }, select: { id: true } })).map((r) => r.id)
    await db.accountingSyncLog.deleteMany({ where: { OR: [{ type: { in: [...BATCH_TYPES, ...RETURN_TYPES] } }, { referenceId: { in: [...refundIds, ...inboxIds] } }] } }).catch(() => {})
    await db.transitSubledgerMovement.deleteMany({ where: { sourceRef: { in: refundIds } } }).catch(() => {})
    await db.cogsSubledgerMovement.deleteMany({ where: { sourceRef: { in: [...refundIds, ...documents.map((d) => d.id)] } } }).catch(() => {})
    await db.cogsSubledgerMovement.deleteMany({ where: { OR: [{ idempotencyKey: { startsWith: 'dispatch:' } }, { idempotencyKey: { startsWith: 'refund-unjournaled-return:' } }] } }).catch(() => {})
    await db.activityLog.deleteMany({ where: { entityId: { in: [order.id, ...refundIds, ...inboxIds] } } }).catch(() => {})
    await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: order.id } } }).catch(() => {})
    await db.salesOrderLinePeg.deleteMany({ where: { salesOrderLine: { orderId: order.id } } }).catch(() => {})
    await db.salesOrderRefundInboxAdoption.deleteMany({ where: { inboxId: { in: inboxIds } } }).catch(() => {})
    await db.wmsOperatorTask.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.wmsReturnsInbox.deleteMany({ where: { orderId: order.id } }).catch(() => {})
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
    await db.productComponent.deleteMany({ where: { productId: product.id } }).catch(() => {})
    await db.warehouse.deleteMany({ where: { id: { in: [main.id, returns.id] } } }).catch(() => {})
    await db.adjustmentReason.deleteMany({ where: { id: reason.id } }).catch(() => {})
    for (const id of [...productIds].reverse()) await db.product.delete({ where: { id } }).catch(() => {})
    await db.setting.deleteMany({ where: { key: { in: settings.map(([key]) => key) } } })
    for (const row of previous) await db.setting.create({ data: { key: row.key, value: row.value } })
  }

  return {
    rig, db, orderId: order.id, lineId, lines: order.lines.map((l) => l.id), productId: product.id, parts, mainId: main.id, returnsId: returns.id,
    allocate, addStock, batch, draft, dispatch, ship, move, shippedUnits, request, refund, refundFailingStaging, refundWaiting, retry, release, queueReversals,
    parcel, restock, arrive, restockJournal, returnedOnHand, refundWarehouses, balances, net, stored, netted, stockOf, stockNow, activity, clean,
  }
}
export type ShopRefundScenario = Awaited<ReturnType<typeof shopRefundScenario>>

export async function withShopOrder(options: ShopRefundOptions, body: (s: ShopRefundScenario) => Promise<void>) {
  const rig = await openShopRefundRig()
  let s: ShopRefundScenario | undefined
  try {
    s = await shopRefundScenario(rig, options)
    await body(s)
  } finally {
    await s?.clean()
  }
}
