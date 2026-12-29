import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * THE SUPPLIER, LANDED COST AND COGS REPORTS STATE REAL DATES AND REAL COSTS, against a real database. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('@/lib/auth', { namedExports: { auth: async () => ({ user: { id: 'report-test', role: 'ADMIN', email: 'report-test@example.test' } }) } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'report-test', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'report-test', role: 'ADMIN' } }),
    requireAuth: async () => ({ user: { id: 'report-test', role: 'ADMIN' } }),
    requireAdmin: async () => ({ user: { id: 'report-test', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

const at = (value: string) => new Date(value)

test('supplier, landed cost and COGS reports', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const run = `PCR-${process.pid}-${randomUUID().slice(0, 8)}`
  const warehouse = await db.warehouse.create({ data: { code: run, name: run, type: 'STANDARD', availableForSale: false } })

  let serial = 0
  const mkProduct = async (suffix: string, data: Record<string, unknown> = {}) => {
    serial += 1
    return db.product.create({ data: { sku: `${run}-${suffix}-${serial}`, name: `${run}-${suffix}`, type: 'SIMPLE', ...data } })
  }
  const mkSupplier = (suffix: string) => db.supplier.create({ data: { name: `${run} ${suffix}`, currency: 'USD' } })

  /** An order in a foreign currency at 0.8 to base: `unit` is the base-currency unit cost. */
  const mkPo = async (supplierId: string, input: {
    status: 'PO_SENT' | 'PARTIALLY_RECEIVED' | 'RECEIVED' | 'CLOSED'
    sentAt: string
    expected?: string
    receivedAt?: string
    lines: Array<{ productId: string; qty: number; unit: number; received?: number }>
    freightBase?: number
  }) => {
    serial += 1
    const subtotal = input.lines.reduce((sum, line) => sum + line.qty * line.unit, 0)
    return db.purchaseOrder.create({
      data: {
        reference: `${run}-PO${serial}`, supplierId, status: input.status, currency: 'USD', fxRateToBase: 0.8, destinationWarehouseId: warehouse.id,
        poSentAt: at(input.sentAt), createdAt: at('2018-12-01T00:00:00Z'),
        expectedDelivery: input.expected ? at(input.expected) : null,
        receivedAt: input.receivedAt ? at(input.receivedAt) : null,
        subtotalForeign: subtotal / 0.8, subtotalBase: subtotal, totalForeign: subtotal / 0.8, totalBase: subtotal,
        lines: { create: input.lines.map((line, i) => ({ productId: line.productId, qty: line.qty, qtyReceived: line.received ?? 0, unitCostForeign: line.unit / 0.8, unitCostBase: line.unit, totalForeign: (line.qty * line.unit) / 0.8, totalBase: line.qty * line.unit, sortOrder: i })) },
        ...(input.freightBase ? { freightCostLines: { create: [{ description: 'Shipping', amountForeign: input.freightBase / 0.8, amountBase: input.freightBase, distributionMethod: 'BY_VALUE' as const }] } } : {}),
      },
      include: { lines: { orderBy: { sortOrder: 'asc' } } },
    })
  }
  const mkReceipt = (po: { id: string; lines: Array<{ id: string }> }, qty: number, receivedAt: string, arrivedAt?: string) =>
    db.purchaseReceipt.create({ data: { poId: po.id, receivedAt: at(receivedAt), ...(arrivedAt ? { arrivedAt: at(arrivedAt) } : {}), lines: { create: [{ poLineId: po.lines[0]!.id, qtyReceived: qty, warehouseId: warehouse.id }] } } })
  const mkLayer = (productId: string, poLineId: string, qty: number, unit: number, goods: number) =>
    db.costLayer.create({ data: { productId, warehouseId: warehouse.id, poLineId, receivedQty: qty, remainingQty: qty, unitCostBase: unit, goodsUnitCostBase: goods, receivedAt: at('2019-03-20T00:00:00Z') } })

  await t.test('landed cost: received units at stock cost, outstanding ones as a receipt would cost them, and the window is the order date', async () => {
    const { getLandedCostReport } = await import('@/lib/domain/inventory/inventory-costing-reports')
    const supplier = await mkSupplier('landed')
    const [a, b, c, d] = await Promise.all([mkProduct('a'), mkProduct('b'), mkProduct('c'), mkProduct('d')])
    // 10 units at 10, shipping 30: landed 13. Four received, their layer 12.
    const part = await mkPo(supplier.id, { status: 'PARTIALLY_RECEIVED', sentAt: '2019-03-10T12:00:00Z', freightBase: 30, lines: [{ productId: a.id, qty: 10, unit: 10, received: 4 }] })
    await mkReceipt(part, 4, '2019-03-20T10:00:00Z')
    await mkLayer(a.id, part.lines[0]!.id, 4, 12, 10)
    // No landed costs at all.
    await mkPo(supplier.id, { status: 'PO_SENT', sentAt: '2019-03-11T12:00:00Z', lines: [{ productId: b.id, qty: 3, unit: 7 }] })
    // The last instant of 31 March in London, and the first of 1 April (British Summer Time started that morning).
    await mkPo(supplier.id, { status: 'PO_SENT', sentAt: '2019-03-31T22:59:59Z', lines: [{ productId: c.id, qty: 1, unit: 5 }] })
    await mkPo(supplier.id, { status: 'PO_SENT', sentAt: '2019-03-31T23:00:00Z', lines: [{ productId: d.id, qty: 1, unit: 5 }] })

    const report = await getLandedCostReport({ dateFrom: '2019-03-01', dateTo: '2019-03-31' }, { paginate: false })
    const own = new Set([a.sku, b.sku, c.sku, d.sku])
    const shown = report.rows.filter((row) => own.has(row.sku)).map((row) => [row.sku, (row as { basis?: string }).basis, Number(row.qty), Number(row.goodsUnitCostBase), Number(row.landedUnitCostBase), Number(row.landedValueBase)])
      .sort((x, y) => String(x[0]).localeCompare(String(y[0])) || String(y[1]).localeCompare(String(x[1])))
    assert.deepEqual(shown, [
      [a.sku, 'received', 4, 10, 12, 48],
      [a.sku, 'expected', 6, 10, 13, 78],
      [b.sku, 'expected', 3, 7, 7, 21],
      [c.sku, 'expected', 1, 5, 5, 5],
    ])
  })

  await t.test('supplier performance: arrival decides, on the due day is on time, and an order closed short counts towards lead time', async () => {
    const { getSupplierPerformanceReport } = await import('@/lib/domain/purchasing/purchasing-analytics')
    const supplier = await mkSupplier('performance')
    const product = await mkProduct('perf')
    // Arrived in the afternoon of the due day; booked five days later.
    const onDay = await mkPo(supplier.id, { status: 'RECEIVED', sentAt: '2019-03-10T12:00:00Z', expected: '2019-03-20T00:00:00Z', receivedAt: '2019-03-25T05:44:00Z', lines: [{ productId: product.id, qty: 2, unit: 1, received: 2 }] })
    await mkReceipt(onDay, 1, '2019-03-25T05:44:00Z', '2019-03-18T12:00:00Z')
    await mkReceipt(onDay, 1, '2019-03-25T05:44:00Z', '2019-03-20T12:00:00Z')
    // Closed short: a delivery, no received date on the order. Arrived the day after it was due.
    const closed = await mkPo(supplier.id, { status: 'CLOSED', sentAt: '2019-03-10T12:00:00Z', expected: '2019-03-25T00:00:00Z', lines: [{ productId: product.id, qty: 5, unit: 1, received: 1 }] })
    await mkReceipt(closed, 1, '2019-03-26T12:00:00Z')

    const report = await getSupplierPerformanceReport({ dateFrom: '2019-03-01', dateTo: '2019-03-20' }, { paginate: false })
    const inside = report.rows.find((row) => row.supplierId === supplier.id)
    // Both deliveries of the first order arrived by 20 March; they were booked after the window.
    assert.equal(inside?.receiptCount, 2)
    assert.equal(inside?.onTimeReceiptCount, 2)

    const whole = (await getSupplierPerformanceReport({ dateFrom: '2019-03-01', dateTo: '2019-03-31' }, { paginate: false })).rows.find((row) => row.supplierId === supplier.id)
    assert.equal(whole?.receiptCount, 3)
    assert.equal(whole?.onTimeReceiptCount, 2)

    const { getSupplier } = await import('@/app/actions/suppliers')
    const row = await getSupplier(supplier.id) as unknown as { avgDeliveryDays: number }
    // 10 days (to the last arrival, 20 March) and 16 days (closed short, delivered 26 March).
    assert.equal(row.avgDeliveryDays, 13)

    // The forecast's supplier lead time counts the same two orders.
    await db.product.update({ where: { id: product.id }, data: { preferredSupplierId: supplier.id } })
    const { generateForecasts } = await import('@/app/actions/forecasting')
    const forecast = (await generateForecasts({ supplierId: supplier.id })).find((entry) => entry.productId === product.id)
    assert.equal(forecast?.avgLeadTimeDays, 13)
  })

  await t.test('the copy keeps the source order date and the arrival time, and IMS keeps its own booking time', async () => {
    const { createImsPorts } = await import('../../lib/qoblex-delta/apply-ims.ts')
    const { applyRecords } = await import('../../lib/qoblex-delta/apply.ts')
    const { mintSystemImportContext } = await import('../../lib/first-load/apply/system-import-capability.ts')
    const { resolveBaseCurrencyCode } = await import('../../lib/base-currency.ts')
    type DeltaRecord = import('../../lib/qoblex-delta/types.ts').DeltaRecord
    const currency = await resolveBaseCurrencyCode({ organisation: db.organisation })
    await db.warehouse.upsert({ where: { code: 'CBG' }, update: {}, create: { code: 'CBG', name: 'CBG', type: 'STANDARD', availableForSale: false } })
    const supplier = await db.supplier.create({ data: { name: `${run} copied`, currency } })
    const product = await mkProduct('copied')
    const system = mintSystemImportContext({ runId: run, operator: 'test' })
    const ports = createImsPorts({ system, runId: run, fetchSupplier: async () => { throw new Error('not read') } })
    const apply = async (rec: DeltaRecord) => (await applyRecords([rec], ports, at('2026-12-19T00:00:00Z')))[0]
    const number = `${run}-COPY`
    const order: DeltaRecord = {
      class: 'apply-new-po', kind: 'purchase-order', sourceId: String(randomInt(1, 2 ** 47)), number, revision: '2026-12-20T09:00:00Z', fingerprint: 'f1', reason: 'test',
      evidence: { createdAt: '2026-10-13T09:30:00Z' }, supplier: { id: 1, name: supplier.name }, currency, location: '2 Cambridge Warehouse',
      lines: [{ sku: product.sku, quantity: 4, cost: 2, poLineId: randomInt(1, 2 ** 31) }],
    }
    const created = await apply(order)
    assert.equal(created.status, 'applied', created.reason ?? '')
    const po = await db.purchaseOrder.findUniqueOrThrow({ where: { reference: number } })
    assert.equal(po.poSentAt?.toISOString(), '2026-10-13T09:30:00.000Z')

    const before = Date.now()
    const sourceId = String(randomInt(1, 2 ** 47))
    const received = await apply({
      class: 'apply-receipt', kind: 'goods-receipt', sourceId, number: `GRN-${sourceId}`, revision: '2026-12-23T10:00:00Z', reason: 'test',
      evidence: { authorizedAt: '2026-12-23T10:00:00Z' }, location: '2 Cambridge Warehouse', poNumber: number, lines: [{ sku: product.sku, quantity: 4 }],
    })
    assert.equal(received.status, 'applied', received.reason ?? '')
    const receipt = await db.purchaseReceipt.findFirstOrThrow({ where: { poId: po.id } })
    assert.equal(receipt.arrivedAt?.toISOString(), '2026-12-23T10:00:00.000Z')
    assert.ok(receipt.receivedAt.getTime() >= before - 60_000, 'the booking time is unchanged by the copy')
  })

  await t.test('the migration dates receipts that were copied before the column existed, and no others', async () => {
    const supplier = await mkSupplier('backfill')
    const product = await mkProduct('backfill')
    const po = await mkPo(supplier.id, { status: 'PARTIALLY_RECEIVED', sentAt: '2019-03-10T12:00:00Z', lines: [{ productId: product.id, qty: 9, unit: 1, received: 2 }] })
    const sourceId = String(randomInt(1, 2 ** 47))
    const copied = await mkReceipt(po, 1, '2019-03-25T05:44:00Z')
    const byHand = await mkReceipt(po, 1, '2019-03-25T05:44:00Z')
    await db.purchaseReceipt.update({ where: { id: copied.id }, data: { externalKey: `manual-receipt:qoblex-grn-${sourceId}` } })
    await db.qoblexDeltaApplied.create({ data: { sourceKind: 'goods-receipt', sourceId, sourceRevision: '2019-03-23T14:00:00+01:00', imsRef: po.reference, runId: run } })
    const sql = readFileSync(path.join(process.cwd(), 'prisma/migrations/20270101000000_purchase_receipt_arrived_at/migration.sql'), 'utf8')
    const update = sql.slice(sql.indexOf('UPDATE '))
    await db.$executeRawUnsafe(update.trim().replace(/;$/, ''))
    const rows = await db.purchaseReceipt.findMany({ where: { id: { in: [copied.id, byHand.id] } }, select: { id: true, arrivedAt: true } })
    assert.equal(rows.find((r) => r.id === copied.id)?.arrivedAt?.toISOString(), '2019-03-23T13:00:00.000Z')
    assert.equal(rows.find((r) => r.id === byHand.id)?.arrivedAt, null)
  })

  await t.test('COGS: a bundle is shared over its components by cost, exactly, apart from the same component sold on its own', async () => {
    const { getCogsReport } = await import('@/lib/domain/inventory/inventory-costing-reports')
    const kit = await mkProduct('kit', { type: 'KIT' })
    const [x, y, z] = await Promise.all([mkProduct('x'), mkProduct('y'), mkProduct('z')])
    const order = await db.salesOrder.create({
      data: {
        status: 'COMPLETED', accountingInvoiceId: `${run}-INV`, currency: 'GBP', fxRateToBase: 1, subtotalForeign: 150, subtotalBase: 150, totalForeign: 150, totalBase: 150, createdAt: at('2019-05-02T10:00:00Z'),
        lines: {
          create: [
            {
              productId: kit.id, sku: kit.sku, description: kit.name, qty: 1, unitPriceForeign: 100, unitPriceBase: 100, totalForeign: 100, totalBase: 100,
              fulfillmentRequirements: { version: 1, productId: kit.id, graphVersion: 0, capturedAt: '2019-05-02T10:00:00.000Z', requirements: [{ productId: x.id, factor: '1' }, { productId: y.id, factor: '1' }, { productId: z.id, factor: '1' }] },
            },
            { productId: x.id, sku: x.sku, description: x.name, qty: 1, unitPriceForeign: 50, unitPriceBase: 50, totalForeign: 50, totalBase: 50 },
          ],
        },
      },
      include: { lines: true },
    })
    // These dispatches are seeded without allocations or shipment snapshots: removed again, so nothing that checks the whole database sees them.
    t.after(async () => {
      const products = [x.id, y.id, z.id]
      await db.$transaction(async (tx) => {
        await tx.cogsEntry.deleteMany({ where: { costLayer: { productId: { in: products } } } })
        await tx.stockMovement.deleteMany({ where: { productId: { in: products } } })
      })
      await db.costLayer.deleteMany({ where: { productId: { in: products } } })
      await db.shipmentLine.deleteMany({ where: { shipment: { orderId: order.id } } })
      await db.shipment.deleteMany({ where: { orderId: order.id } })
      await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: order.id } } })
      await db.salesOrderRefund.deleteMany({ where: { orderId: order.id } })
      await db.salesOrderLine.deleteMany({ where: { orderId: order.id } })
      await db.salesOrder.delete({ where: { id: order.id } })
    })
    const kitLine = order.lines.find((line) => line.productId === kit.id)!
    const ownLine = order.lines.find((line) => line.productId === x.id)!
    const shipment = await db.shipment.create({ data: { orderId: order.id, warehouseId: warehouse.id, status: 'SHIPPED', shippedAt: at('2019-05-03T10:00:00Z') } })
    const dispatch = async (lineId: string, productId: string, cost: number) => {
      const shipmentLine = await db.shipmentLine.create({ data: { shipmentId: shipment.id, lineId, productId, qty: 1 } })
      const layer = await db.costLayer.create({ data: { productId, warehouseId: warehouse.id, receivedQty: 1, remainingQty: 0, unitCostBase: cost, receivedAt: at('2019-05-01T00:00:00Z') } })
      // One transaction: the database refuses a dispatch without its cost entries.
      await db.$transaction(async (tx) => {
        const movement = await tx.stockMovement.create({ data: { type: 'SALE_DISPATCH', productId, fromWarehouseId: warehouse.id, qty: 1, referenceType: 'SalesOrder', referenceId: order.id, shipmentLineId: shipmentLine.id, createdAt: at('2019-05-03T10:00:00Z') } })
        await tx.cogsEntry.create({ data: { costLayerId: layer.id, movementId: movement.id, qty: 1, unitCostBase: cost, totalCostBase: cost, createdAt: at('2019-05-03T10:00:00Z') } })
      })
    }
    await dispatch(kitLine.id, x.id, 30)
    await dispatch(kitLine.id, y.id, 10)
    await dispatch(kitLine.id, z.id, 0)
    await dispatch(ownLine.id, x.id, 30)

    const rowsFor = async () => {
      const report = await getCogsReport({ dateFrom: '2019-05-01', dateTo: '2019-05-31', groupBy: 'product' }, { paginate: false })
      return report.rows.filter((row) => row.productId != null && [x.id, y.id, z.id].includes(row.productId))
        .map((row) => [row.sku, (row as { bundleSku?: string | null }).bundleSku ?? null, row.revenueBase?.exactString() ?? null, Number(row.cogsBase.exactString())])
        .sort((p, q) => String(p[0]).localeCompare(String(q[0])) || String(p[1]).localeCompare(String(q[1])))
    }
    assert.deepEqual(await rowsFor(), [
      [x.sku, null, '50', 30],
      [x.sku, kit.sku, '75', 30],
      [y.sku, kit.sku, '25', 10],
      [z.sku, kit.sku, '0', 0],
    ])

    // The Gross Margin report keeps the bundle as one product; the two agree on what these products earned.
    const { getMarginAnalyticsReport } = await import('@/lib/domain/sales/sales-fulfillment-analytics')
    const marginRevenue = async () => (await getMarginAnalyticsReport({ dateFrom: '2019-05-01', dateTo: '2019-05-31' })).rows
      .filter((row) => row.productId === kit.id || row.productId === x.id)
      .reduce((sum, row) => sum + Number(row.revenueBase), 0)
    assert.equal(await marginRevenue(), 150)

    // A net refund of 20 against the bundle line comes off the components in the same proportion, and nothing off the own line.
    await db.salesOrderRefund.create({
      data: {
        orderId: order.id, totalForeign: 20, totalBase: 20, totalsBasis: 'NET', refundedAt: at('2019-05-10T10:00:00Z'), createdAt: at('2019-05-10T10:00:00Z'),
        lines: { create: [{ salesOrderLineId: kitLine.id, productId: kit.id, description: kit.name, qty: 0, unitPriceBase: 20, unitPriceForeign: 20, totalForeign: 20, totalBase: 20 }] },
      },
    })
    assert.deepEqual(await rowsFor(), [
      [x.sku, null, '50', 30],
      [x.sku, kit.sku, '60', 30],
      [y.sku, kit.sku, '20', 10],
      [z.sku, kit.sku, '0', 0],
    ])
    assert.equal(await marginRevenue(), 130)
  })
})
