/**
 * BEFORE AND AFTER for the supplier performance, landed cost analysis and COGS reports, side by side. Read-only: one REPEATABLE READ READ ONLY
 * transaction, rolled back at the end. It asks no other system for anything and prints supplier names, order references, SKUs and figures.
 *
 *   npx tsx scripts/compare-purchase-and-cogs-reports.ts [--from=YYYY-MM-DD] [--to=YYYY-MM-DD]
 *
 * "Old" is what the reports showed before this change, "new" what they show now. It also works on a database that does not yet have the arrival-time
 * column: the arrival times are then read from the copy's own record of the receipts, as the migration would fill them.
 */
import { config } from 'dotenv'

import { Prisma } from '@/app/generated/prisma/client'
import { createSnapshotClient } from '@/lib/reconciliation-pack/invariant-snapshot'

/* eslint-disable @typescript-eslint/no-explicit-any -- the transaction client is handed to report readers as they are */

config({ path: '.env.local', quiet: true })
config({ quiet: true })

const argument = (name: string) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
const dateFrom = argument('from') ?? '2025-01-01'
const dateTo = argument('to') ?? new Date().toISOString().slice(0, 10)

class Rollback extends Error {}

const money = (value: unknown) => Number(value ?? 0).toFixed(2)
const days = (values: number[]) => values.length === 0 ? '-' : (values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(1)

function table(title: string, header: string[], rows: string[][]) {
  console.log(`\n== ${title}`)
  const widths = header.map((name, i) => Math.max(name.length, ...rows.map((row) => row[i]!.length)))
  for (const row of [header, ...rows]) console.log(row.map((cell, i) => cell.padEnd(widths[i]!)).join('  ').trimEnd())
  if (rows.length === 0) console.log('(nothing)')
}

async function compare(tx: any) {
  // Imported only now, so that the application's `db` is this transaction.
  const { db } = await import('@/lib/db')
  if ((db as unknown) !== tx) throw new Error('the report code is not bound to the read-only transaction')
  const { londonPeriod } = await import('@/lib/domain/math/london-period')
  const { businessDateYmd } = await import('@/lib/business-date')
  const { orderArrivalDate } = await import('@/lib/domain/purchasing/arrival-date')
  const { getSupplierPerformanceReport } = await import('@/lib/domain/purchasing/purchasing-analytics')
  const { getLandedCostReport, getCogsReport } = await import('@/lib/domain/inventory/inventory-costing-reports')
  const period = londonPeriod({ dateFrom, dateTo }, new Date(), 30)
  console.log(`Period ${dateFrom} to ${dateTo} (London days).`)

  const [{ present }] = await tx.$queryRawUnsafe(`SELECT count(*)::int > 0 AS present FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'purchase_receipts' AND column_name = 'arrived_at'`)
  const arrivals = new Map<string, Date>()
  if (!present) {
    const copied: Array<{ id: string; at: Date }> = await tx.$queryRawUnsafe(`
      SELECT r."id", (a."source_revision"::timestamptz AT TIME ZONE 'UTC') AS at
      FROM "qoblex_delta_applied" a JOIN "purchase_receipts" r ON r."externalKey" = 'manual-receipt:qoblex-grn-' || a."source_id"
      WHERE a."source_kind" = 'goods-receipt' AND a."line_key" = '' AND a."source_revision" ~ '^\\d{4}-\\d{2}-\\d{2}T'`)
    for (const row of copied) arrivals.set(row.id, row.at)
    console.log(`The arrival-time column is not there yet: ${arrivals.size} arrival times read from the copy's record.`)
  }
  /** The receipt reader, answering as if the arrival-time column existed. */
  const receiptsWithArrival = {
    findMany: async (args: any) => {
      if (present) return tx.purchaseReceipt.findMany(args)
      const select = { ...args.select, id: true }
      delete select.arrivedAt
      const found = await tx.purchaseReceipt.findMany({ ...args, where: undefined, select })
      return found
        .map((receipt: any) => ({ ...receipt, arrivedAt: arrivals.get(receipt.id) ?? null }))
        .filter((receipt: any) => {
          const at = receipt.arrivedAt ?? receipt.receivedAt
          return at >= period.dateFrom && at < period.dateToExclusive
        })
    },
  }

  // ---- Supplier performance ----
  const performance = await getSupplierPerformanceReport({ dateFrom, dateTo }, {
    paginate: false,
    deps: { client: { purchaseReceipt: receiptsWithArrival, purchaseReturnLine: tx.purchaseReturnLine, supplierProduct: tx.supplierProduct, purchaseOrder: tx.purchaseOrder, purchaseOrderLine: tx.purchaseOrderLine, costLayer: tx.costLayer } as any },
  })
  const oldReceipts = await tx.purchaseReceipt.findMany({
    where: { receivedAt: { gte: period.dateFrom, lt: period.dateToExclusive } },
    select: { receivedAt: true, po: { select: { supplierId: true, createdAt: true, poSentAt: true, expectedDelivery: true, supplier: { select: { name: true } } } }, lines: { select: { qtyReceived: true, qtyReplacement: true } } },
  })
  type OldSupplier = { name: string; receipts: number; onTime: number; expected: number; lead: number[] }
  const old = new Map<string, OldSupplier>()
  for (const receipt of oldReceipts) {
    if (receipt.lines.length > 0 && !receipt.lines.some((line: any) => Number(line.qtyReceived) > Number(line.qtyReplacement))) continue
    const row: OldSupplier = old.get(receipt.po.supplierId) ?? { name: receipt.po.supplier.name, receipts: 0, onTime: 0, expected: 0, lead: [] }
    row.receipts += 1
    if (receipt.po.expectedDelivery) {
      row.expected += 1
      if (receipt.receivedAt <= receipt.po.expectedDelivery) row.onTime += 1
    }
    row.lead.push((receipt.receivedAt.getTime() - (receipt.po.poSentAt ?? receipt.po.createdAt).getTime()) / 86400000)
    old.set(receipt.po.supplierId, row)
  }
  const ids = [...new Set([...old.keys(), ...performance.rows.map((row) => row.supplierId)])]
  table('Supplier performance', ['Supplier', 'receipts old', 'new', 'on time old', 'new', 'lead days old', 'new'], ids.map((id) => {
    const before = old.get(id)
    const after = performance.rows.find((row) => row.supplierId === id)
    return [before?.name ?? after!.supplierName, String(before?.receipts ?? 0), String(after?.receiptCount ?? 0),
      before ? `${before.onTime}/${before.expected}` : '-', after ? `${after.onTimeReceiptCount}/${after.expectedReceiptCount}` : '-',
      before ? days(before.lead) : '-', after ? Number(after.averageActualLeadTimeDays).toFixed(1) : '-']
  }))

  // Average delivery days on the supplier page and in the reorder forecast, over every order (not the period).
  const orders = await tx.purchaseOrder.findMany({
    where: { OR: [{ receivedAt: { not: null } }, { status: 'CLOSED', receipts: { some: {} } }] },
    select: { status: true, createdAt: true, poSentAt: true, receivedAt: true, supplier: { select: { name: true } }, receipts: { select: { id: true, receivedAt: true, ...(present ? { arrivedAt: true } : {}), lines: { select: { qtyReceived: true, qtyReplacement: true } } } } },
  })
  const delivery = new Map<string, { old: number[]; now: number[] }>()
  for (const order of orders) {
    const row = delivery.get(order.supplier.name) ?? { old: [], now: [] }
    const start = (order.poSentAt ?? order.createdAt).getTime()
    if (order.receivedAt) row.old.push((order.receivedAt.getTime() - start) / 86400000)
    const arrived = orderArrivalDate({ ...order, receipts: order.receipts.map((receipt: any) => ({ ...receipt, arrivedAt: receipt.arrivedAt ?? arrivals.get(receipt.id) ?? null })) })
    if (arrived) row.now.push((arrived.getTime() - start) / 86400000)
    delivery.set(order.supplier.name, row)
  }
  table('Average delivery days per supplier (all orders)', ['Supplier', 'orders old', 'new', 'days old', 'new'],
    [...delivery].map(([name, row]) => [name, String(row.old.length), String(row.now.length), days(row.old), days(row.now)]))

  // ---- Landed cost analysis ----
  const oldLines = await tx.purchaseOrderLine.findMany({
    where: { po: { createdAt: { gte: period.dateFrom, lt: period.dateToExclusive } } },
    select: { qty: true, unitCostBase: true, landedUnitCostBase: true, po: { select: { reference: true, createdAt: true } } },
  })
  const landed = await getLandedCostReport({ dateFrom, dateTo }, { paginate: false })
  const sums = new Map<string, { oldDate: string; newDate: string; oldGoods: number; oldLanded: number; goods: number; landed: number; expected: number }>()
  const sumFor = (reference: string) => {
    const found = sums.get(reference) ?? { oldDate: '-', newDate: '-', oldGoods: 0, oldLanded: 0, goods: 0, landed: 0, expected: 0 }
    sums.set(reference, found)
    return found
  }
  for (const line of oldLines) {
    const row = sumFor(line.po.reference)
    row.oldDate = businessDateYmd(line.po.createdAt)
    row.oldGoods += Number(line.qty) * Number(line.unitCostBase)
    row.oldLanded += Number(line.qty) * Number(line.landedUnitCostBase)
  }
  for (const line of landed.rows) {
    const row = sumFor(line.poReference)
    row.newDate = line.orderDate
    row.goods += Number(line.goodsValueBase)
    row.landed += Number(line.landedValueBase)
    if (line.basis === 'expected') row.expected += Number(line.landedValueBase)
  }
  table('Landed cost analysis (base currency, per order)', ['Order', 'date old', 'new', 'goods old', 'new', 'landed old', 'new', 'of which expected'],
    [...sums].sort(([a], [b]) => a.localeCompare(b)).map(([reference, row]) => [reference, row.oldDate, row.newDate, money(row.oldGoods), money(row.goods), money(row.oldLanded), money(row.landed), money(row.expected)]))

  // ---- COGS ----
  const filters = { dateFrom, dateTo, groupBy: 'product' as const }
  const before = await getCogsReport(filters, { paginate: false, bundleSplit: false, glComparison: false })
  const after = await getCogsReport(filters, { paginate: false, glComparison: false })
  const figure = (value: { exactString(): string } | null) => value == null ? 'Unmatched' : money(value.exactString())
  table('COGS report totals', ['Total', 'old', 'new'], [
    ['COGS', figure(before.totals.cogsBase), figure(after.totals.cogsBase)],
    ['Revenue', figure(before.totals.revenueBase), figure(after.totals.revenueBase)],
    ['Gross margin', figure(before.totals.grossMarginBase), figure(after.totals.grossMarginBase)],
  ])
  const bundleSkus = new Set(after.rows.filter((row) => row.bundleSku).map((row) => row.sku))
  const rowsOf = (report: typeof after, sku: string | null) => report.rows.filter((row) => row.sku === sku)
  table('COGS report rows of products sold inside a bundle', ['SKU', 'in bundle', 'COGS', 'revenue', 'margin'], [...bundleSkus].flatMap((sku) => [
    ...rowsOf(before, sku).map((row) => [sku ?? '-', 'old row', figure(row.cogsBase), figure(row.revenueBase), figure(row.grossMarginBase)]),
    ...rowsOf(after, sku).map((row) => [sku ?? '-', row.bundleSku ?? 'sold alone', figure(row.cogsBase), figure(row.revenueBase), figure(row.grossMarginBase)]),
  ]))
}

async function main() {
  const holder = globalThis as unknown as { prisma?: unknown }
  if (holder.prisma !== undefined) throw new Error('the application database client already exists')
  const client = createSnapshotClient()
  try {
    await client.$transaction(async (tx: any) => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY')
      holder.prisma = tx
      await compare(tx)
      throw new Rollback()
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 10 * 60_000, maxWait: 10_000 })
  } catch (error) {
    if (!(error instanceof Rollback)) throw error
    console.log('\nRead-only transaction rolled back; nothing was changed.')
  } finally {
    await client.$disconnect()
  }
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
