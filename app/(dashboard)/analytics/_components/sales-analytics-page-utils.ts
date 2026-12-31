import {
  emptySalesAnalyticsReportForSourceLimit,
  getCustomerAnalyticsReport,
  getFulfillmentAnalyticsReport,
  getMarginAnalyticsReport,
  getReturnsAnalyticsReport,
  getSalesAnalyticsReport,
  getThroughputAnalyticsReport,
  type SalesAnalyticsFilters,
  type SalesAnalyticsGroupBy,
  type SalesAnalyticsReport,
  type SalesCurrencyMode,
} from '@/lib/domain/sales/sales-fulfillment-analytics'
import { isSourceScanTooLargeError } from '@/lib/security/source-scan-error'
import type { SalesAnalyticsFilterValues } from './sales-analytics-report'

export type SalesAnalyticsSearchParams = Record<string, string | string[] | undefined>

function one(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

function positiveInteger(value: string | undefined): number | undefined {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

function groupBy(value: string | undefined): SalesAnalyticsGroupBy | undefined {
  return value === 'product' || value === 'category' || value === 'customer' || value === 'channel' ? value : undefined
}

function currencyMode(value: string | undefined): SalesCurrencyMode | undefined {
  return value === 'foreign' ? 'foreign' : value === 'base' ? 'base' : undefined
}

export function salesAnalyticsFiltersFromSearch(searchParams: SalesAnalyticsSearchParams): SalesAnalyticsFilters {
  return {
    dateFrom: one(searchParams.dateFrom),
    dateTo: one(searchParams.dateTo),
    groupBy: groupBy(one(searchParams.groupBy)),
    currencyMode: currencyMode(one(searchParams.currencyMode)),
    page: Number(one(searchParams.page) ?? 1),
    pageSize: positiveInteger(one(searchParams.pageSize)) ?? 100,
  }
}

export function salesAnalyticsFiltersForUi(filters: SalesAnalyticsFilters): SalesAnalyticsFilterValues {
  return {
    dateFrom: filters.dateFrom,
    dateTo: filters.dateTo,
    groupBy: filters.groupBy,
    currencyMode: filters.currencyMode,
    pageSize: String(filters.pageSize ?? 100),
  }
}

export const salesAnalyticsEmptyTotals = {
  // o3d-kyey: the bound fields default to 'exact' and NOT to a blank. A refused source scan
  // publishes zeroes, and a zero with no bound beside it is the honest reading of "nothing was
  // scanned" — the refusal itself is what the page states, in the notice the error carries.
  sales: { revenue: '0', giftCards: '0', netRevenue: '0', netRevenueBound: 'exact', tax: '0', shipping: '0', dutyAndFees: '0', orderTotal: '0', shippingAndFeesRefunded: '0', discount: '0', refundsGrossBasis: '0', refundsNetBasis: '0', refundsUnknownBasis: '0' },
  customers: { revenueBase: '0', giftCards: '0', netRevenueBase: '0', netRevenueBaseBound: 'exact', netRevenueExVatBase: '0', netRevenueExVatBaseBound: 'exact', grossProfitBase: '0', grossProfitBaseBound: 'exact', costCapturedRows: '0', dutyAndFees: '0', shipping: '0', costInconsistentRows: '0', profitExcludedOrders: '0', arExposureBase: '0', arExposureBaseBound: 'exact', refundsNetBasis: '0', refundsGrossBasis: '0', refundsUnknownBasis: '0' },
  margin: { revenueBase: '0', revenueBaseBound: 'exact', cogsBase: '0', dutyAndFees: '0', grossProfitBase: '0', grossProfitBaseBound: 'exact', marginPct: '0', marginPctBound: 'exact', refundsNetBasis: '0', refundsGrossBasis: '0', refundsUnknownBasis: '0', refundsUnattributedNetBasis: '0', refundsUnattributedGrossBasis: '0', refundsUnattributedUnknownBasis: '0', refundsOutsideReportNetBasis: '0', refundsOutsideReportGrossBasis: '0', refundsOutsideReportUnknownBasis: '0' },
  returns: { refundValueBase: '0', refundValueBasis: 'NONE', refundValueNetBasis: '0', refundValueGrossBasis: '0', refundValueUnknownBasis: '0', refundedQty: '0', returnedQty: '0', shippedQty: '0', returnRatePct: '—', returnRateExcludingExchangesPct: '—', shippingAndFeesRefunded: '0', giftCardsRefunded: '0', unlinedRefunded: '0', refundedTotal: '0', refundedTotalNetBasis: '0', refundedTotalGrossBasis: '0', refundedTotalUnknownBasis: '0', exchangedQty: '0', replacementQty: '0', exchangedRefundValueBase: '0', lostRefundValueBase: '0' },
  fulfillment: { shippedOrders: '0', shippedQty: '0' },
  throughput: { orders: '0', shipments: '0', lines: '0', queueDepth: '0' },
} as const satisfies Record<string, Record<string, string>>

async function loadSalesAnalyticsReportForPage<Row>(
  filters: SalesAnalyticsFilters,
  load: (filters: SalesAnalyticsFilters) => Promise<SalesAnalyticsReport<Row>>,
  emptyTotals: Record<string, string>,
): Promise<SalesAnalyticsReport<Row>> {
  try {
    return await load(filters)
  } catch (error) {
    if (isSourceScanTooLargeError(error)) return emptySalesAnalyticsReportForSourceLimit<Row>(filters, error, emptyTotals)
    throw error
  }
}

export function loadSalesReportForPage(filters: SalesAnalyticsFilters, load = getSalesAnalyticsReport) {
  return loadSalesAnalyticsReportForPage(filters, load, salesAnalyticsEmptyTotals.sales)
}

export function loadCustomerAnalyticsReportForPage(filters: SalesAnalyticsFilters, load = getCustomerAnalyticsReport) {
  return loadSalesAnalyticsReportForPage(filters, load, salesAnalyticsEmptyTotals.customers)
}

export function loadMarginAnalyticsReportForPage(filters: SalesAnalyticsFilters, load = getMarginAnalyticsReport) {
  return loadSalesAnalyticsReportForPage(filters, load, salesAnalyticsEmptyTotals.margin)
}

export function loadReturnsAnalyticsReportForPage(filters: SalesAnalyticsFilters, load = getReturnsAnalyticsReport) {
  return loadSalesAnalyticsReportForPage(filters, load, salesAnalyticsEmptyTotals.returns)
}

export function loadFulfillmentAnalyticsReportForPage(filters: SalesAnalyticsFilters, load = getFulfillmentAnalyticsReport) {
  return loadSalesAnalyticsReportForPage(filters, load, salesAnalyticsEmptyTotals.fulfillment)
}

export function loadThroughputAnalyticsReportForPage(filters: SalesAnalyticsFilters, load = getThroughputAnalyticsReport) {
  return loadSalesAnalyticsReportForPage(filters, load, salesAnalyticsEmptyTotals.throughput)
}
