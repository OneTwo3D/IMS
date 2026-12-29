import { effectiveLineEta } from '@/lib/domain/purchasing/line-eta'
import {
  loadPurchaseOrderLineOutstandingQty,
  purchaseOrderLineExpectedQty,
  requirePoLineOutstandingQty,
  type PoLineQty,
  type PurchaseOrderLandedQtyClient,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import { Prisma, PurchaseOrderStatus } from '@/app/generated/prisma/client'
import { INCOMING_PO_STATUSES } from '@/lib/domain/inventory/po-status-sets'
import { receiptArrivalDate } from '@/lib/domain/purchasing/arrival-date'
import { landedUnit, loadPoLineReportCosts } from '@/lib/domain/purchasing/po-line-report-costs'
import { headerDiscountFactorForPo } from '@/lib/domain/purchasing/landed-cost-allocation'
import { loadReplacementWaitOrderIds } from '@/lib/domain/purchasing/replacement-wait-orders'
import { DEFAULT_BASE_CURRENCY, getBaseCurrencyCode } from '@/lib/base-currency'
import { db } from '@/lib/db'
import { roundMoney, roundQuantity, toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { businessDateYmd } from '@/lib/business-date'
import { dateOnly, elapsedDaysDecimal, exclusiveEndOfUtcDay, startOfUtcDay } from '@/lib/domain/math/date-window'
import { londonPeriod, type LondonPeriod } from '@/lib/domain/math/london-period'
import type { PageInfo } from '@/lib/domain/inventory/stock-position-reports'
import { SourceScanTooLargeError, assertSourceLimit, sourceLimitNotice } from '@/lib/security/source-scan-error'

const DEFAULT_PAGE_SIZE = 100
const MIN_PAGE_SIZE = 50
const MAX_PAGE_SIZE = 500
const SOURCE_ROW_LIMIT = 50000
const DEFAULT_PERIOD_DAYS = 30

// The Open-POs quantity report's "outstanding" set is the same committed-incoming-supply set — source it
// from the single canonical constant so it can't drift (o3d-s8n.8).
export const OPEN_PURCHASE_ORDER_STATUSES: PurchaseOrderStatus[] = INCOMING_PO_STATUSES

const RECEIVED_PURCHASE_ORDER_STATUSES: PurchaseOrderStatus[] = [
  PurchaseOrderStatus.RECEIVED,
  PurchaseOrderStatus.CLOSED,
  PurchaseOrderStatus.INVOICED,
  PurchaseOrderStatus.PARTIALLY_RETURNED,
  PurchaseOrderStatus.RETURNED,
]

const RFQ_RESPONSE_STATUSES: PurchaseOrderStatus[] = [
  PurchaseOrderStatus.QUOTE_RECEIVED,
  PurchaseOrderStatus.PO_SENT,
  PurchaseOrderStatus.SHIPPED,
  PurchaseOrderStatus.PARTIALLY_RECEIVED,
  ...RECEIVED_PURCHASE_ORDER_STATUSES,
]

/**
 * The orders whose goods have been received: those statuses, and an order reopened only to wait for a supplier replacement,
 * so that the wait changes no figure.
 */
async function receivedPurchaseOrderWhere(client: PurchasingAnalyticsClient) {
  const waiting = await loadReplacementWaitOrderIds(client)
  return { OR: [{ status: { in: RECEIVED_PURCHASE_ORDER_STATUSES } }, { id: { in: waiting } }] }
}

type FindManyDelegate = {
  findMany(args?: unknown): Promise<unknown[]>
}

export type PurchasingAnalyticsClient = {
  /** The units the warehouse stock sync booked in against a PO line without writing its `qtyReceived`. */
  wmsAsnLineMap: PurchaseOrderLandedQtyClient['wmsAsnLineMap']
  purchaseOrder: FindManyDelegate
  purchaseOrderLine: FindManyDelegate
  purchaseReceipt: FindManyDelegate
  purchaseReturnLine: FindManyDelegate
  supplierProduct: FindManyDelegate
  /** What the received units cost in stock (po-line-report-costs.ts). */
  costLayer: FindManyDelegate
}

export type PurchasingAnalyticsDeps = {
  client?: PurchasingAnalyticsClient
  now?: () => Date
  baseCurrency?: () => Promise<string>
}

export type PurchasingAnalyticsFilters = {
  dateFrom?: string
  dateTo?: string
  page?: number
  pageSize?: number
}

export type PurchasingAnalyticsReport<Row> = {
  generatedAt: string
  dateFrom: string
  dateTo: string
  rows: Row[]
  pageInfo: PageInfo
  totals: Record<string, string>
  notices: string[]
}

export type OpenPurchaseOrderReportRow = {
  poId: string
  reference: string
  supplierId: string
  supplierName: string
  status: PurchaseOrderStatus
  poSentAt: string | null
  expectedDelivery: string | null
  overdue: boolean
  daysSinceSent: string
  outstandingQty: string
  outstandingValueBase: string
}

export type SupplierPerformanceReportRow = {
  supplierId: string
  supplierName: string
  receiptCount: number
  onTimeReceiptCount: number
  expectedReceiptCount: number
  onTimeRatePct: string
  orderedQty: string
  receivedQty: string
  qtyVariance: string
  qtyVariancePct: string
  returnedQty: string
  returnRatePct: string
  averageActualLeadTimeDays: string
  averageConfiguredLeadTimeDays: string
  averageRfqResponseDays: string
}

export type PurchasePriceVarianceReportRow = {
  supplierId: string
  supplierName: string
  productId: string
  sku: string
  productName: string
  categoryName: string | null
  poReference: string
  receivedAt: string | null
  qty: string
  actualLandedUnitCostBase: string
  referenceUnitCostBase: string
  variancePerUnitBase: string
  varianceTotalBase: string
  variancePct: string
  referencePriceSource: 'prior_po' | 'none'
}

export type SpendReportRow = {
  period: string
  supplierId: string
  supplierName: string
  categoryName: string
  poCount: number
  spendBase: string
}

export type LeadTimeReportRow = {
  supplierId: string
  supplierName: string
  productId: string
  sku: string
  productName: string
  receiptCount: number
  averageLeadTimeDays: string
  p50LeadTimeDays: string
  p95LeadTimeDays: string
  configuredLeadTimeDays: string
  latestReceiptAt: string
  /** The London business day of `latestReceiptAt` (YYYY-MM-DD). */
  latestReceiptDate: string
}

type OpenPoRow = {
  id: string
  reference: string
  status: PurchaseOrderStatus
  poSentAt: Date | null
  expectedDelivery: Date | null
  createdAt: Date
  supplierId: string
  supplier: { name: string }
  lines: Array<{
    id: string
    qty: PoLineQty
    qtyReceived: DecimalInput
    qtyReopened: PoLineQty
    qtyReplaced: PoLineQty
    qtyClosedShort: PoLineQty
    qtyClosedBilled: PoLineQty
    expectedDelivery?: Date | null
  }>
}

type ReceiptRow = {
  id: string
  receivedAt: Date
  arrivedAt?: Date | null
  po: {
    id: string
    reference: string
    supplierId: string
    expectedDelivery: Date | null
    poSentAt: Date | null
    createdAt: Date
    supplier: { name: string }
  }
  lines: Array<{
    poLineId: string
    qtyReceived: DecimalInput
    /** Of `qtyReceived`, the supplier replacements. */
    qtyReplacement?: DecimalInput
    poLine: {
      qty: DecimalInput
      qtyReceived: PoLineQty
      qtyReopened: PoLineQty
      qtyReplaced: PoLineQty
      qtyClosedShort: PoLineQty
      qtyClosedBilled: PoLineQty
      productId: string
      product: {
        sku: string
        name: string
        category: { name: string } | null
      }
    }
  }>
}

type ReturnLineRow = {
  qtyReturned: DecimalInput
  return: {
    returnedAt: Date
    po: {
      supplierId: string
      supplier: { name: string }
    }
  }
  poLine: {
    productId: string
  }
}

type SupplierProductRow = {
  supplierId: string
  productId: string
  leadTimeDays: number | null
}

type PurchaseOrderLineRow = {
  id: string
  productId: string
  qty: PoLineQty
  qtyClosedShort: PoLineQty
  po: {
    id: string
    reference: string
    supplierId: string
    poSentAt: Date | null
    receivedAt: Date | null
    createdAt: Date
    status: PurchaseOrderStatus
    supplier: { name: string }
  }
  product: {
    sku: string
    name: string
    category: { name: string } | null
  }
}

type SpendPurchaseOrderRow = {
  id: string
  reference: string
  supplierId: string
  receivedAt: Date | null
  totalBase: DecimalInput
  /** Net goods after the order-level discount; with the lines' totals it gives the discount factor (headerDiscountFactorForPo). */
  subtotalBase: DecimalInput
  supplier: { name: string }
  lines: Array<{
    qty: PoLineQty
    qtyClosedShort: PoLineQty
    totalBase: DecimalInput
    /** VAT of the line before the order-level discount, which takes the same share of it as of the net. */
    taxBase: DecimalInput
    product: { category: { name: string } | null }
  }>
}

function clientFromDeps(deps?: PurchasingAnalyticsDeps): PurchasingAnalyticsClient {
  return (deps?.client ?? db) as unknown as PurchasingAnalyticsClient
}

function nowFromDeps(deps?: PurchasingAnalyticsDeps): Date {
  return deps?.now?.() ?? new Date()
}

async function baseCurrencyFromDeps(deps?: PurchasingAnalyticsDeps): Promise<string> {
  if (deps?.baseCurrency) return deps.baseCurrency()
  return deps?.client ? DEFAULT_BASE_CURRENCY : getBaseCurrencyCode()
}

function period(filters: PurchasingAnalyticsFilters, now: Date): LondonPeriod {
  return londonPeriod(filters, now, DEFAULT_PERIOD_DAYS)
}

/** The LONDON calendar month of an instant (YYYY-MM), so a PO received at 23:30Z on 31 July (BST) is August's spend, as the London-day period filter treats it. */
function monthKey(date: Date): string {
  return businessDateYmd(date).slice(0, 7)
}

function clampPageSize(value: number | undefined): number {
  if (!Number.isFinite(value ?? NaN)) return DEFAULT_PAGE_SIZE
  return Math.min(MAX_PAGE_SIZE, Math.max(MIN_PAGE_SIZE, Math.floor(value as number)))
}

function pageInfo(totalRows: number, page: number | undefined, pageSize: number): PageInfo {
  const totalPages = Math.max(1, Math.ceil(totalRows / pageSize))
  const currentPage = Math.min(totalPages, Math.max(1, Math.floor(page ?? 1)))
  return {
    page: currentPage,
    pageSize,
    totalRows,
    totalPages,
    hasNextPage: currentPage < totalPages,
    hasPreviousPage: currentPage > 1,
  }
}

export function emptyPurchasingAnalyticsReportForSourceLimit<Row>(
  filters: PurchasingAnalyticsFilters,
  error: SourceScanTooLargeError,
  totals: Record<string, string>,
  now = new Date(),
): PurchasingAnalyticsReport<Row> {
  const window = period(filters, now)
  const pageSize = clampPageSize(filters.pageSize)
  return {
    generatedAt: now.toISOString(),
    dateFrom: dateOnly(window.fromLabel),
    dateTo: dateOnly(window.toLabel),
    rows: [],
    pageInfo: pageInfo(0, filters.page, pageSize),
    totals,
    notices: [sourceLimitNotice(error)],
  }
}

function paginate<T>(rows: T[], filters: PurchasingAnalyticsFilters, enabled: boolean): { rows: T[]; pageInfo: PageInfo } {
  const pageSize = clampPageSize(filters.pageSize)
  const info = pageInfo(rows.length, filters.page, pageSize)
  if (!enabled) return { rows, pageInfo: { ...info, page: 1, totalPages: 1, hasNextPage: false, hasPreviousPage: false } }
  const start = (info.page - 1) * pageSize
  return { rows: rows.slice(start, start + pageSize), pageInfo: info }
}

function moneyString(value: DecimalInput, currency = DEFAULT_BASE_CURRENCY): string {
  return roundMoney(value, currency).toString()
}

function qtyString(value: DecimalInput): string {
  return roundQuantity(value, 4).toString()
}

function daysString(value: DecimalInput): string {
  return roundQuantity(value, 2).toString()
}

function pctString(numerator: DecimalInput, denominator: DecimalInput): string {
  const den = toDecimal(denominator)
  if (den.lte(0)) return '0'
  return roundQuantity(toDecimal(numerator).div(den).mul(100), 2).toString()
}

function daysBetween(start: Date, end: Date): Prisma.Decimal {
  return elapsedDaysDecimal(start, end)
}

function percentile(values: Prisma.Decimal[], percentileRank: number): Prisma.Decimal {
  if (values.length === 0) return new Prisma.Decimal(0)
  const sorted = [...values].sort((a, b) => a.cmp(b))
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percentileRank / 100) * sorted.length) - 1))
  return sorted[index] ?? new Prisma.Decimal(0)
}

function generatedReport<Row>(
  rows: Row[],
  filters: PurchasingAnalyticsFilters,
  window: Pick<LondonPeriod, 'fromLabel' | 'toLabel'>,
  generatedAt: Date,
  totals: Record<string, string>,
  notices: string[],
  paginateRows: boolean,
): PurchasingAnalyticsReport<Row> {
  const paged = paginate(rows, filters, paginateRows)
  return {
    generatedAt: generatedAt.toISOString(),
    dateFrom: dateOnly(window.fromLabel),
    dateTo: dateOnly(window.toLabel),
    rows: paged.rows,
    pageInfo: paged.pageInfo,
    totals,
    notices,
  }
}

export async function getOpenPurchaseOrdersReport(
  filters: PurchasingAnalyticsFilters = {},
  options: { paginate?: boolean; deps?: PurchasingAnalyticsDeps } = {},
): Promise<PurchasingAnalyticsReport<OpenPurchaseOrderReportRow>> {
  const client = clientFromDeps(options.deps)
  const generatedAt = nowFromDeps(options.deps)
  const baseCurrency = await baseCurrencyFromDeps(options.deps)
  const window = period(filters, generatedAt)
  const orders = await client.purchaseOrder.findMany({
    where: {
      status: { in: OPEN_PURCHASE_ORDER_STATUSES },
      archived: false,
      OR: [
        { poSentAt: { gte: window.dateFrom, lt: window.dateToExclusive } },
        { poSentAt: null, createdAt: { gte: window.dateFrom, lt: window.dateToExclusive } },
      ],
    },
    select: {
      id: true,
      reference: true,
      status: true,
      poSentAt: true,
      expectedDelivery: true,
      createdAt: true,
      supplierId: true,
      supplier: { select: { name: true } },
      lines: {
        select: {
          id: true,
          qty: true,
          qtyReceived: true,
          qtyReopened: true,
          qtyReplaced: true,
          qtyClosedShort: true,
          qtyClosedBilled: true,
          expectedDelivery: true,
        },
      },
    },
    orderBy: [{ expectedDelivery: 'asc' }, { createdAt: 'asc' }],
    take: SOURCE_ROW_LIMIT + 1,
  }) as OpenPoRow[]
  assertSourceLimit(orders.length, SOURCE_ROW_LIMIT, 'Open purchase order source rows')
  const outstandingByLineId = await loadPurchaseOrderLineOutstandingQty(
    client,
    orders.flatMap((order) => order.lines.map((line) => ({ id: line.id, qty: line.qty, qtyReopened: line.qtyReopened, qtyReplaced: line.qtyReplaced, qtyClosedShort: line.qtyClosedShort, qtyClosedBilled: line.qtyClosedBilled, qtyReceived: line.qtyReceived, poStatus: order.status }))),
  )

  const costs = await loadPoLineReportCosts(client, orders.map((order) => order.id))

  const rows = orders.map<OpenPurchaseOrderReportRow>((order) => {
    let outstandingQty = new Prisma.Decimal(0)
    let outstandingValueBase = new Prisma.Decimal(0)
    // The order's date is the earliest effective date (line's own, else the header's) among lines still to come.
    let earliestEta: Date | null = null
    for (const line of order.lines) {
      // Units are a goods figure (replacements included); the value is money still to be paid (a replacement is free).
      const { total: outstanding, ordinary: outstandingToPay } = requirePoLineOutstandingQty(outstandingByLineId, line.id)
      outstandingQty = outstandingQty.add(outstanding)
      if (outstanding.gt(0)) {
        const eta = effectiveLineEta(line.expectedDelivery, order.expectedDelivery)
        if (eta && (!earliestEta || eta.getTime() < earliestEta.getTime())) earliestEta = eta
      }
      outstandingValueBase = outstandingValueBase.add(outstandingToPay.mul(costs.get(line.id)?.expectedLandedUnit ?? 0))
    }
    const sentAt = order.poSentAt ?? order.createdAt
    return {
      poId: order.id,
      reference: order.reference,
      supplierId: order.supplierId,
      supplierName: order.supplier.name,
      status: order.status,
      poSentAt: order.poSentAt ? businessDateYmd(order.poSentAt) : null,
      expectedDelivery: earliestEta ? dateOnly(earliestEta) : null,
      overdue: Boolean(earliestEta && (earliestEta as Date).getTime() < startOfUtcDay(generatedAt).getTime() && outstandingQty.gt(0)),
      daysSinceSent: daysString(daysBetween(sentAt, generatedAt)),
      outstandingQty: qtyString(outstandingQty),
      outstandingValueBase: moneyString(outstandingValueBase, baseCurrency),
    }
  }).filter((row) => toDecimal(row.outstandingQty).gt(0))

  rows.sort((a, b) => Number(b.overdue) - Number(a.overdue) || (a.expectedDelivery ?? '9999-12-31').localeCompare(b.expectedDelivery ?? '9999-12-31') || a.reference.localeCompare(b.reference))
  const totals = rows.reduce(
    (total, row) => ({
      outstandingQty: total.outstandingQty.add(row.outstandingQty),
      outstandingValueBase: total.outstandingValueBase.add(row.outstandingValueBase),
      overdue: total.overdue + (row.overdue ? 1 : 0),
    }),
    { outstandingQty: new Prisma.Decimal(0), outstandingValueBase: new Prisma.Decimal(0), overdue: 0 },
  )
  return generatedReport(rows, filters, window, generatedAt, {
    outstandingQty: qtyString(totals.outstandingQty),
    outstandingValueBase: moneyString(totals.outstandingValueBase, baseCurrency),
    overdue: String(totals.overdue),
  }, [
    'Open POs are PurchaseOrder.status in PO_SENT, PARTIALLY_RECEIVED, or SHIPPED, with poSentAt/createdAt inside the selected period; outstanding quantity is ordered less arrived per PO line (received, or booked in by the warehouse stock sync; a supplier return does not reopen it) and values open qty at the expected landed cost (goods after the order discount, plus its share of the order\'s landed costs).',
  ], options.paginate !== false)
}

async function loadReceipts(client: PurchasingAnalyticsClient, window: { dateFrom: Date; dateTo: Date; dateToExclusive: Date }): Promise<ReceiptRow[]> {
  const receipts = await client.purchaseReceipt.findMany({
    // A receipt is dated by when the goods arrived (arrival-date.ts).
    where: { OR: [{ arrivedAt: { gte: window.dateFrom, lt: window.dateToExclusive } }, { arrivedAt: null, receivedAt: { gte: window.dateFrom, lt: window.dateToExclusive } }] },
    select: {
      id: true,
      receivedAt: true,
      arrivedAt: true,
      po: {
        select: {
          id: true,
          reference: true,
          supplierId: true,
          expectedDelivery: true,
          poSentAt: true,
          createdAt: true,
          supplier: { select: { name: true } },
        },
      },
      lines: {
        select: {
          poLineId: true,
          qtyReceived: true,
          qtyReplacement: true,
          poLine: {
            select: {
              qty: true,
              qtyReceived: true,
              qtyReopened: true,
              qtyReplaced: true,
              qtyClosedShort: true,
              qtyClosedBilled: true,
              productId: true,
              product: { select: { sku: true, name: true, category: { select: { name: true } } } },
            },
          },
        },
      },
    },
    orderBy: { receivedAt: 'asc' },
    take: SOURCE_ROW_LIMIT + 1,
  }) as ReceiptRow[]
  assertSourceLimit(receipts.length, SOURCE_ROW_LIMIT, 'Purchase receipt source rows')
  // From here on `receivedAt` is the arrival instant.
  return receipts
    .map((receipt) => ({ ...receipt, receivedAt: receiptArrivalDate(receipt) }))
    .sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime())
    .flatMap(orderedUnitsOfReceipt)
}

/**
 * A receipt as the supplier figures see it: its ordered units only. A supplier replacement is not a delivery of the order, so it counts in no
 * quantity, lead time or on-time figure; a receipt that brought nothing but replacements is left out.
 */
function orderedUnitsOfReceipt(receipt: ReceiptRow): ReceiptRow[] {
  let replaced = false
  const lines = receipt.lines.flatMap((line) => {
    const replacement = toDecimal(line.qtyReplacement ?? 0)
    if (replacement.lte(0)) return [line]
    replaced = true
    const ordered = toDecimal(line.qtyReceived).sub(replacement)
    return ordered.gt(0) ? [{ ...line, qtyReceived: ordered }] : []
  })
  if (!replaced) return [receipt]
  return lines.length > 0 ? [{ ...receipt, lines }] : []
}

export async function getSupplierPerformanceReport(
  filters: PurchasingAnalyticsFilters = {},
  options: { paginate?: boolean; deps?: PurchasingAnalyticsDeps } = {},
): Promise<PurchasingAnalyticsReport<SupplierPerformanceReportRow>> {
  const client = clientFromDeps(options.deps)
  const generatedAt = nowFromDeps(options.deps)
  const window = period(filters, generatedAt)
  const [receipts, returns, configuredLeadTimes, rfqOrders] = await Promise.all([
    loadReceipts(client, window),
    client.purchaseReturnLine.findMany({
      where: { return: { returnedAt: { gte: window.dateFrom, lt: window.dateToExclusive } } },
      select: {
        qtyReturned: true,
        return: { select: { returnedAt: true, po: { select: { supplierId: true, supplier: { select: { name: true } } } } } },
        poLine: { select: { productId: true } },
      },
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<ReturnLineRow[]>,
    client.supplierProduct.findMany({
      where: { leadTimeDays: { not: null } },
      select: { supplierId: true, productId: true, leadTimeDays: true },
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<SupplierProductRow[]>,
    client.purchaseOrder.findMany({
      where: {
        rfqSentAt: { not: null },
        updatedAt: { gte: window.dateFrom, lt: window.dateToExclusive },
        status: { in: RFQ_RESPONSE_STATUSES },
      },
      select: {
        supplierId: true,
        rfqSentAt: true,
        updatedAt: true,
        supplier: { select: { name: true } },
      },
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<Array<{ supplierId: string; rfqSentAt: Date | null; updatedAt: Date; supplier: { name: string } }>>,
  ])
  assertSourceLimit(Math.max(returns.length, rfqOrders.length), SOURCE_ROW_LIMIT, 'Supplier performance source rows')

  type SupplierAccumulator = {
    supplierName: string
    receiptIds: Set<string>
    onTimeReceiptCount: number
    expectedReceiptCount: number
    orderedByLine: Map<string, Prisma.Decimal>
    receivedByLine: Map<string, Prisma.Decimal>
    returnedQty: Prisma.Decimal
    leadTimes: Prisma.Decimal[]
    configuredLeadTimes: Prisma.Decimal[]
    rfqResponseDays: Prisma.Decimal[]
  }
  const bySupplier = new Map<string, SupplierAccumulator>()
  const ensure = (supplierId: string, supplierName: string): SupplierAccumulator => {
    let accumulator = bySupplier.get(supplierId)
    if (!accumulator) {
      accumulator = {
        supplierName,
        receiptIds: new Set<string>(),
        onTimeReceiptCount: 0,
        expectedReceiptCount: 0,
        orderedByLine: new Map<string, Prisma.Decimal>(),
        receivedByLine: new Map(),
        returnedQty: new Prisma.Decimal(0),
        leadTimes: [],
        configuredLeadTimes: [],
        rfqResponseDays: [],
      }
      bySupplier.set(supplierId, accumulator)
    }
    return accumulator
  }

  for (const receipt of receipts) {
    const supplier = ensure(receipt.po.supplierId, receipt.po.supplier.name)
    if (!supplier.receiptIds.has(receipt.id)) {
      supplier.receiptIds.add(receipt.id)
      if (receipt.po.expectedDelivery) {
        supplier.expectedReceiptCount += 1
        // By business day: the expected date is a day, so goods that arrive on it are on time.
        if (businessDateYmd(receipt.receivedAt) <= businessDateYmd(receipt.po.expectedDelivery)) supplier.onTimeReceiptCount += 1
      }
      const sentAt = receipt.po.poSentAt ?? receipt.po.createdAt
      supplier.leadTimes.push(daysBetween(sentAt, receipt.receivedAt))
    }
    for (const line of receipt.lines) {
      supplier.orderedByLine.set(line.poLineId, toDecimal(line.poLine.qty))
      supplier.receivedByLine.set(line.poLineId, (supplier.receivedByLine.get(line.poLineId) ?? new Prisma.Decimal(0)).add(toDecimal(line.qtyReceived)))
    }
  }
  for (const row of returns) {
    const supplier = ensure(row.return.po.supplierId, row.return.po.supplier.name)
    supplier.returnedQty = supplier.returnedQty.add(toDecimal(row.qtyReturned))
  }
  for (const row of configuredLeadTimes) {
    const supplier = bySupplier.get(row.supplierId)
    if (supplier && row.leadTimeDays != null) supplier.configuredLeadTimes.push(new Prisma.Decimal(row.leadTimeDays))
  }
  assertSourceLimit(configuredLeadTimes.length, SOURCE_ROW_LIMIT, 'Supplier-product source rows')
  for (const order of rfqOrders) {
    if (!order.rfqSentAt) continue
    const supplier = ensure(order.supplierId, order.supplier.name)
    supplier.rfqResponseDays.push(daysBetween(order.rfqSentAt, order.updatedAt))
  }

  const rows = [...bySupplier.entries()].map<SupplierPerformanceReportRow>(([supplierId, supplier]) => {
    const orderedQty = [...supplier.orderedByLine.values()].reduce((total, qty) => total.add(qty), new Prisma.Decimal(0))
    const receivedQty = [...supplier.receivedByLine.values()].reduce((total, qty) => total.add(qty), new Prisma.Decimal(0))
    const qtyVariance = receivedQty.sub(orderedQty)
    const averageLeadTime = supplier.leadTimes.length === 0
      ? new Prisma.Decimal(0)
      : supplier.leadTimes.reduce((total, value) => total.add(value), new Prisma.Decimal(0)).div(supplier.leadTimes.length)
    const averageConfiguredLeadTime = supplier.configuredLeadTimes.length === 0
      ? new Prisma.Decimal(0)
      : supplier.configuredLeadTimes.reduce((total, value) => total.add(value), new Prisma.Decimal(0)).div(supplier.configuredLeadTimes.length)
    const averageRfqResponse = supplier.rfqResponseDays.length === 0
      ? new Prisma.Decimal(0)
      : supplier.rfqResponseDays.reduce((total, value) => total.add(value), new Prisma.Decimal(0)).div(supplier.rfqResponseDays.length)
    return {
      supplierId,
      supplierName: supplier.supplierName,
      receiptCount: supplier.receiptIds.size,
      onTimeReceiptCount: supplier.onTimeReceiptCount,
      expectedReceiptCount: supplier.expectedReceiptCount,
      onTimeRatePct: pctString(supplier.onTimeReceiptCount, supplier.expectedReceiptCount),
      orderedQty: qtyString(orderedQty),
      receivedQty: qtyString(receivedQty),
      qtyVariance: qtyString(qtyVariance),
      qtyVariancePct: pctString(qtyVariance, orderedQty),
      returnedQty: qtyString(supplier.returnedQty),
      returnRatePct: pctString(supplier.returnedQty, receivedQty),
      averageActualLeadTimeDays: daysString(averageLeadTime),
      averageConfiguredLeadTimeDays: daysString(averageConfiguredLeadTime),
      averageRfqResponseDays: daysString(averageRfqResponse),
    }
  })
  rows.sort((a, b) => a.supplierName.localeCompare(b.supplierName))
  return generatedReport(rows, filters, window, generatedAt, {
    supplierCount: String(rows.length),
    receipts: String(rows.reduce((total, row) => total + row.receiptCount, 0)),
  }, [
    'On time means the goods arrived on or before the expected delivery day, for receipts that have an expected date. Supplier replacements are not counted.',
    'Actual lead time is measured from the order date to the day the goods arrived. A receipt entered in IMS counts as arriving when it was entered. Supplier replacements are not counted.',
    'RFQ response days use updatedAt for RFQs that reached QUOTE_RECEIVED or later because the schema does not store a dedicated quoteReceivedAt timestamp.',
  ], options.paginate !== false)
}

export async function getPurchasePriceVarianceReport(
  filters: PurchasingAnalyticsFilters = {},
  options: { paginate?: boolean; deps?: PurchasingAnalyticsDeps } = {},
): Promise<PurchasingAnalyticsReport<PurchasePriceVarianceReportRow>> {
  const client = clientFromDeps(options.deps)
  const generatedAt = nowFromDeps(options.deps)
  const baseCurrency = await baseCurrencyFromDeps(options.deps)
  const window = period(filters, generatedAt)
  const lines = await client.purchaseOrderLine.findMany({
    where: {
      po: { ...await receivedPurchaseOrderWhere(client), receivedAt: { lt: window.dateToExclusive } },
    },
    select: {
      id: true,
      productId: true,
      qty: true,
      qtyClosedShort: true,
      po: {
        select: {
          id: true,
          reference: true,
          supplierId: true,
          poSentAt: true,
          receivedAt: true,
          createdAt: true,
          status: true,
          supplier: { select: { name: true } },
        },
      },
      product: { select: { sku: true, name: true, category: { select: { name: true } } } },
    },
    orderBy: [{ po: { receivedAt: 'asc' } }, { po: { createdAt: 'asc' } }],
    take: SOURCE_ROW_LIMIT + 1,
  }) as PurchaseOrderLineRow[]
  assertSourceLimit(lines.length, SOURCE_ROW_LIMIT, 'PPV source rows')

  const costs = await loadPoLineReportCosts(client, [...new Set(lines.map((line) => line.po.id))])
  const priorBySupplierProduct = new Map<string, Prisma.Decimal>()
  const rows: PurchasePriceVarianceReportRow[] = []
  for (const line of lines) {
    // Units closed as never arriving were not bought. A line with nothing left is no purchase: no row, and no reference price.
    const quantity = purchaseOrderLineExpectedQty(line)
    if (quantity.lte(0) && toDecimal(line.qtyClosedShort).gt(0)) continue
    const receivedAt = line.po.receivedAt ?? line.po.createdAt
    const actual = landedUnit(costs.get(line.id))
    const key = `${line.po.supplierId}:${line.productId}`
    const prior = priorBySupplierProduct.get(key)
    if (receivedAt.getTime() >= window.dateFrom.getTime() && receivedAt.getTime() < window.dateToExclusive.getTime()) {
      const variancePerUnit = prior ? actual.sub(prior) : new Prisma.Decimal(0)
      rows.push({
        supplierId: line.po.supplierId,
        supplierName: line.po.supplier.name,
        productId: line.productId,
        sku: line.product.sku,
        productName: line.product.name,
        categoryName: line.product.category?.name ?? null,
        poReference: line.po.reference,
        receivedAt: line.po.receivedAt ? businessDateYmd(line.po.receivedAt) : null,
        qty: qtyString(quantity),
        actualLandedUnitCostBase: moneyString(actual, baseCurrency),
        referenceUnitCostBase: prior ? moneyString(prior, baseCurrency) : '0',
        variancePerUnitBase: moneyString(variancePerUnit, baseCurrency),
        varianceTotalBase: moneyString(variancePerUnit.mul(quantity), baseCurrency),
        variancePct: prior ? pctString(variancePerUnit, prior) : '0',
        referencePriceSource: prior ? 'prior_po' : 'none',
      })
    }
    priorBySupplierProduct.set(key, actual)
  }
  rows.sort((a, b) => toDecimal(b.varianceTotalBase).abs().cmp(toDecimal(a.varianceTotalBase).abs()) || a.sku.localeCompare(b.sku))
  const totalVariance = rows.reduce((total, row) => total.add(row.varianceTotalBase), new Prisma.Decimal(0))
  return generatedReport(rows, filters, window, generatedAt, {
    varianceTotalBase: moneyString(totalVariance, baseCurrency),
    rowCount: String(rows.length),
  }, [
    'Landed unit cost is what the received units cost in stock (their cost layers), with any units still to come at the expected landed cost.',
    'PPV reference price source is the previous received PO line for the same supplier and SKU in base currency; supplier_products.lastUnitCost is stored in supplier currency and is not used as a base-currency standard.',
  ], options.paginate !== false)
}

export async function getSpendReport(
  filters: PurchasingAnalyticsFilters = {},
  options: { paginate?: boolean; deps?: PurchasingAnalyticsDeps } = {},
): Promise<PurchasingAnalyticsReport<SpendReportRow>> {
  const client = clientFromDeps(options.deps)
  const generatedAt = nowFromDeps(options.deps)
  const baseCurrency = await baseCurrencyFromDeps(options.deps)
  const window = period(filters, generatedAt)
  const orders = await client.purchaseOrder.findMany({
    where: {
      ...await receivedPurchaseOrderWhere(client),
      receivedAt: { gte: window.dateFrom, lt: window.dateToExclusive },
      archived: false,
    },
    select: {
      id: true,
      reference: true,
      supplierId: true,
      receivedAt: true,
      totalBase: true,
      subtotalBase: true,
      supplier: { select: { name: true } },
      lines: { select: { qty: true, qtyClosedShort: true, totalBase: true, taxBase: true, product: { select: { category: { select: { name: true } } } } } },
    },
    orderBy: { receivedAt: 'asc' },
    take: SOURCE_ROW_LIMIT + 1,
  }) as SpendPurchaseOrderRow[]
  assertSourceLimit(orders.length, SOURCE_ROW_LIMIT, 'Spend source rows')

  type SpendAccumulator = { poIds: Set<string>; spendBase: Prisma.Decimal }
  const byKey = new Map<string, SpendAccumulator & { period: string; supplierId: string; supplierName: string; categoryName: string }>()
  // Units closed as never arriving were not spent, whether the supplier credits them or they are written off: their goods value
  // with its VAT (after the order-level discount) comes off the order's total and off their own line's share. Freight stays.
  let closedValueBase = new Prisma.Decimal(0)
  for (const order of orders) {
    const receivedAt = order.receivedAt ?? generatedAt
    const periodKey = monthKey(receivedAt)
    // Each line's value with its VAT: the closed value below is taken off the same figure, so no category can go below zero.
    const gross = (line: SpendPurchaseOrderRow['lines'][number]): Prisma.Decimal => toDecimal(line.totalBase).add(toDecimal(line.taxBase ?? 0))
    const grossTotal = order.lines.reduce((total, line) => total.add(gross(line)), new Prisma.Decimal(0))
    const discountFactor = headerDiscountFactorForPo(order as Parameters<typeof headerDiscountFactorForPo>[0])
    const closedValue = (line: SpendPurchaseOrderRow['lines'][number]): Prisma.Decimal => {
      const closed = toDecimal(line.qtyClosedShort)
      const ordered = toDecimal(line.qty)
      if (closed.lte(0) || ordered.lte(0)) return new Prisma.Decimal(0)
      return gross(line).mul(discountFactor).mul(closed).div(ordered)
    }
    closedValueBase = order.lines.reduce((total, line) => total.add(closedValue(line)), closedValueBase)
    const allocationRows = order.lines.length === 0
      ? [{ categoryName: 'Uncategorised', amount: toDecimal(order.totalBase) }]
      : order.lines.map((line) => {
        const share = grossTotal.gt(0)
          ? gross(line).div(grossTotal)
          : new Prisma.Decimal(1).div(order.lines.length)
        return {
          categoryName: line.product.category?.name ?? 'Uncategorised',
          amount: toDecimal(order.totalBase).mul(share).sub(closedValue(line)),
        }
      })
    for (const allocation of allocationRows) {
      const key = `${periodKey}:${order.supplierId}:${allocation.categoryName}`
      let row = byKey.get(key)
      if (!row) {
        row = { period: periodKey, supplierId: order.supplierId, supplierName: order.supplier.name, categoryName: allocation.categoryName, poIds: new Set(), spendBase: new Prisma.Decimal(0) }
        byKey.set(key, row)
      }
      row.poIds.add(order.id)
      row.spendBase = row.spendBase.add(allocation.amount)
    }
  }
  const rows = [...byKey.values()].map<SpendReportRow>((row) => ({
    period: row.period,
    supplierId: row.supplierId,
    supplierName: row.supplierName,
    categoryName: row.categoryName,
    poCount: row.poIds.size,
    spendBase: moneyString(row.spendBase, baseCurrency),
  }))
  rows.sort((a, b) => a.period.localeCompare(b.period) || a.supplierName.localeCompare(b.supplierName) || a.categoryName.localeCompare(b.categoryName))
  const spendBase = orders.reduce((total, order) => total.add(toDecimal(order.totalBase)), new Prisma.Decimal(0)).sub(closedValueBase)
  return generatedReport(rows, filters, window, generatedAt, {
    spendBase: moneyString(spendBase, baseCurrency),
    poCount: String(orders.length),
  }, [
    'Spend totals are reconciled to SUM(PurchaseOrder.totalBase) for POs with receivedAt in the period and a received terminal status, or received in full and now waiting only for a supplier replacement; category rows allocate each PO total across line categories by each line\'s share of the value including VAT.',
    ...(closedValueBase.gt(0) ? ['Less the goods value, with its VAT, of units closed as never arriving.'] : []),
  ], options.paginate !== false)
}

export async function getLeadTimeReport(
  filters: PurchasingAnalyticsFilters = {},
  options: { paginate?: boolean; deps?: PurchasingAnalyticsDeps } = {},
): Promise<PurchasingAnalyticsReport<LeadTimeReportRow>> {
  const client = clientFromDeps(options.deps)
  const generatedAt = nowFromDeps(options.deps)
  const window = period(filters, generatedAt)
  const receipts = await loadReceipts(client, window)
  const supplierProducts = await client.supplierProduct.findMany({
    where: { leadTimeDays: { not: null } },
    select: { supplierId: true, productId: true, leadTimeDays: true },
    take: SOURCE_ROW_LIMIT + 1,
  }) as SupplierProductRow[]
  assertSourceLimit(supplierProducts.length, SOURCE_ROW_LIMIT, 'Supplier-product source rows')
  const configuredByKey = new Map(supplierProducts.map((row) => [`${row.supplierId}:${row.productId}`, row.leadTimeDays]))

  type LeadAccumulator = {
    supplierId: string
    supplierName: string
    productId: string
    sku: string
    productName: string
    leadTimes: Prisma.Decimal[]
    latestReceiptAt: Date
  }
  const byKey = new Map<string, LeadAccumulator>()
  for (const receipt of receipts) {
    const sentAt = receipt.po.poSentAt ?? receipt.po.createdAt
    for (const line of receipt.lines) {
      const product = line.poLine.product
      const key = `${receipt.po.supplierId}:${line.poLine.productId}`
      let row = byKey.get(key)
      if (!row) {
        row = {
          supplierId: receipt.po.supplierId,
          supplierName: receipt.po.supplier.name,
          productId: line.poLine.productId,
          sku: product.sku,
          productName: product.name,
          leadTimes: [],
          latestReceiptAt: receipt.receivedAt,
        }
        byKey.set(key, row)
      }
      row.leadTimes.push(daysBetween(sentAt, receipt.receivedAt))
      if (receipt.receivedAt.getTime() > row.latestReceiptAt.getTime()) row.latestReceiptAt = receipt.receivedAt
    }
  }
  const rows = [...byKey.values()].map<LeadTimeReportRow>((row) => {
    const average = row.leadTimes.reduce((total, value) => total.add(value), new Prisma.Decimal(0)).div(row.leadTimes.length)
    return {
      supplierId: row.supplierId,
      supplierName: row.supplierName,
      productId: row.productId,
      sku: row.sku,
      productName: row.productName,
      receiptCount: row.leadTimes.length,
      averageLeadTimeDays: daysString(average),
      p50LeadTimeDays: daysString(percentile(row.leadTimes, 50)),
      p95LeadTimeDays: daysString(percentile(row.leadTimes, 95)),
      configuredLeadTimeDays: configuredByKey.get(`${row.supplierId}:${row.productId}`)?.toString() ?? '',
      latestReceiptAt: row.latestReceiptAt.toISOString(),
      latestReceiptDate: businessDateYmd(row.latestReceiptAt),
    }
  })
  rows.sort((a, b) => toDecimal(b.p95LeadTimeDays).cmp(a.p95LeadTimeDays) || a.supplierName.localeCompare(b.supplierName) || a.sku.localeCompare(b.sku))
  return generatedReport(rows, filters, window, generatedAt, {
    supplierSkuPairs: String(rows.length),
    maxP95LeadTimeDays: rows[0]?.p95LeadTimeDays ?? '0',
  }, [
    'Lead time is from the order date to the day the goods arrived. A receipt entered in IMS counts as arriving when it was entered. Supplier replacements are not counted.',
    'The Reorder Planning report uses observed P95 lead time for a supplier/product when SupplierProduct.leadTimeDays is not configured.',
  ], options.paginate !== false)
}


/**
 * Observed P95 lead time per PRODUCT (aggregated across all suppliers), from real
 * PO receipts in the trailing 365 days. Lead time = receivedAt − (poSentAt ?? createdAt).
 * Returns Map<productId, P95 days>. Used to maintain Product.observedLeadTimeDays.
 */
export async function getObservedLeadTimeP95ByProduct(
  options: { client?: Pick<PurchasingAnalyticsClient, 'purchaseReceipt'>; now?: () => Date; dateFrom?: Date; dateTo?: Date } = {},
): Promise<Map<string, number>> {
  const client = (options.client ?? db) as unknown as Pick<PurchasingAnalyticsClient, 'purchaseReceipt'>
  const generatedAt = options.now?.() ?? new Date()
  // Trailing 365 London days by default (the window the other purchasing reports use); explicit instants are honoured as given.
  const defaultWindow = londonPeriod({}, generatedAt, 366)
  const receiptWindow = {
    dateFrom: options.dateFrom ?? defaultWindow.dateFrom,
    dateTo: options.dateTo ?? defaultWindow.dateTo,
    dateToExclusive: options.dateTo ? exclusiveEndOfUtcDay(options.dateTo) : defaultWindow.dateToExclusive,
  }
  const receipts = await loadReceipts(client as PurchasingAnalyticsClient, receiptWindow)
  const byProduct = new Map<string, Prisma.Decimal[]>()
  for (const receipt of receipts) {
    const sentAt = receipt.po.poSentAt ?? receipt.po.createdAt
    for (const line of receipt.lines) {
      const productId = line.poLine.productId
      if (!productId) continue
      const values = byProduct.get(productId) ?? []
      values.push(daysBetween(sentAt, receipt.receivedAt))
      byProduct.set(productId, values)
    }
  }
  return new Map([...byProduct.entries()].map(([productId, values]) => [productId, Number(daysString(percentile(values, 95)))]))
}
