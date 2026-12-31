import { parseDiscountTaxSplit } from '@/lib/domain/sales/discount-tax-split'
import { businessDateYmd } from '@/lib/business-date'
import { Prisma, SalesOrderStatus } from '@/app/generated/prisma/client'
import { computeRealisedFx, describeFxRefusal, settlementAsOfFromStored, type FxSettlementSide } from '@/lib/accounting-fx'
import { getAccountingSettings } from '@/lib/accounting'
import { DEFAULT_BASE_CURRENCY, getBaseCurrencyCode } from '@/lib/base-currency'
import { db } from '@/lib/db'
import { isMissingFxRateError, selectFxRateFromRows } from '@/lib/currencies/fx-lookup'
import { getFxSourceRegime, type FxSourceRegime } from '@/lib/currencies/fx-source-regime'
import { billNetPayableBase, billNetPayableForeign, type NetPayableLine } from '@/lib/domain/purchasing/bill-net-payable'
import { currencyMinorUnit, multiplyMoney, roundMoney, roundQuantity, toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { dateOnly, utcCalendarDayDelta } from '@/lib/domain/math/date-window'
import { londonPeriod, type LondonPeriod } from '@/lib/domain/math/london-period'
import type { PageInfo } from '@/lib/domain/inventory/stock-position-reports'
import { REFUND_TURNOVER_SELECT, weakestTurnoverBound, type TurnoverBound, type TurnoverRefund } from '@/lib/domain/sales/customer-turnover'
import { receivableBalance } from '@/lib/domain/sales/receivable-balance'
import { roundScaledForBound } from '@/lib/domain/sales/derived-figure-bound'
import { salesInvoiceDocumentDateWhere } from '@/lib/domain/accounting/document-date'
import { invoicedInPeriodWhere, invoicedPeriodDate, invoicedPeriodDateIsApproximate } from '@/lib/domain/sales/invoiced-revenue-basis'
import { PAID_EVENTS_SELECT } from '@/lib/domain/sales/paid-history'
import type { PaidEventRow } from '@/lib/domain/sales/paid-state'
import { arAgingCandidateOrderIds, type RawQueryClient } from '@/lib/domain/finance/ar-aging-candidates'
import { SourceScanTooLargeError, assertSourceLimit, sourceLimitNotice } from '@/lib/security/source-scan-error'

const DEFAULT_PAGE_SIZE = 100
const MIN_PAGE_SIZE = 50
const MAX_PAGE_SIZE = 500
const SOURCE_ROW_LIMIT = 50000
/** Orders read per page by the AR aging scan, which keeps only the ones still owing. */
const AR_SCAN_PAGE_SIZE = 2000
const DEFAULT_PERIOD_DAYS = 30

type FindManyDelegate = {
  findMany(args?: unknown): Promise<unknown[]>
}

export type FinanceAnalyticsClient = {
  salesOrder: FindManyDelegate
  salesOrderLine: FindManyDelegate
  payment: FindManyDelegate
  purchaseInvoice: FindManyDelegate
  fxRate: FindManyDelegate
  /** Read for the FX source regime (lib/currencies/fx-source-regime.ts); a real client always has it. */
  setting?: FindManyDelegate
  /** The GR/IR report's sources (a real client always has them). */
  grirSubledgerMovement?: FindManyDelegate & { groupBy(args: unknown): Promise<unknown[]> }
  purchaseOrder?: FindManyDelegate
  /** The VAT report's credit-note sources (a real client always has them; a stand-in without them reads no credit notes). */
  salesOrderRefundLine?: FindManyDelegate
  /** Read for the rate a per-rate discount reversal belongs to (a real client always has it; a stand-in without it nets such a line on the "No tax rate" row, as before). */
  taxRate?: FindManyDelegate
  supplierCreditNote?: FindManyDelegate
  /** Lets the AR aging scan leave provably settled orders unread (a real client always has it; a stand-in without it reads every order). */
  $queryRaw?: RawQueryClient['$queryRaw']
}

export type FinanceAnalyticsDeps = {
  client?: FinanceAnalyticsClient
  now?: () => Date
  accountingSettings?: () => Promise<{ accountsReceivableAccount: string; accountsPayableAccount: string; realisedFxGainLossAccount: string }>
  baseCurrency?: () => Promise<string>
  /** Test seam: the AR aging row limit and scan page size, and reading every order (no database narrowing). */
  arScan?: { rowLimit?: number; pageSize?: number; readEveryOrder?: boolean }
}

export type FinanceAnalyticsFilters = {
  dateFrom?: string
  dateTo?: string
  page?: number
  pageSize?: number
  bucket1Days?: number
  bucket2Days?: number
  bucket3Days?: number
  vatReportingCategory?: string
}

export type FinanceAnalyticsReport<Row, Totals extends Record<string, string> = Record<string, string>> = {
  generatedAt: string
  dateFrom: string
  dateTo: string
  rows: Row[]
  pageInfo: PageInfo
  totals: Totals
  notices: string[]
}

export type VatReportTotals = {
  taxableBase: string
  salesTaxBase: string
  purchaseTaxBase: string
  taxBase: string
}

export type ArAgingReportTotals = {
  outstandingBase: string
  /** `exact`, `upper` (≤) or `indeterminate` (≈): the weakest bound of any order on the rows `outstandingBase` sums. */
  outstandingBound: string
  creditBalanceBase: string
  bucket1Days: string
  bucket2Days: string
  bucket3Days: string
}

export type ApAgingReportTotals = {
  outstandingBase: string
  bucket1Days: string
  bucket2Days: string
  bucket3Days: string
}

export type CurrencySummaryReportTotals = {
  salesBase: string
  arOutstandingBase: string
  purchasesBase: string
  apOutstandingBase: string
  /** `exact`, `upper` (≤) or `indeterminate` (≈): the weakest bound of any receivable included in `arOutstandingBase`. */
  arOutstandingBound: string
}

export type FxGainLossReportTotals = {
  gainLossBase: string
  gainsBase: string
  lossesBase: string
  rowCount: string
  /** Settlements with NO usable settlement rate: listed, with the reason, and excluded from the three totals above. */
  unconvertedCount: string
}

export type GrirReportTotals = {
  receivedNotBilledBase: string
  billedNotReceivedBase: string
  creditNotesBase: string
  netBase: string
  priceVarianceBase: string
  /** Per-event FX: the bills' FX difference against the receipt-date valuation (BILL_FX_VARIANCE); informational, outside the balance. */
  fxVarianceBase: string
  orderCount: string
}

export const FINANCE_ANALYTICS_EMPTY_TOTALS = {
  grir: { receivedNotBilledBase: '0', billedNotReceivedBase: '0', creditNotesBase: '0', netBase: '0', priceVarianceBase: '0', fxVarianceBase: '0', orderCount: '0' } satisfies GrirReportTotals,
  vat: { taxableBase: '0', salesTaxBase: '0', purchaseTaxBase: '0', taxBase: '0' } satisfies VatReportTotals,
  arAging: { outstandingBase: '0', outstandingBound: 'exact', creditBalanceBase: '0', bucket1Days: '30', bucket2Days: '60', bucket3Days: '90' } satisfies ArAgingReportTotals,
  apAging: { outstandingBase: '0', bucket1Days: '30', bucket2Days: '60', bucket3Days: '90' } satisfies ApAgingReportTotals,
  currencySummary: { salesBase: '0', arOutstandingBase: '0', purchasesBase: '0', apOutstandingBase: '0', arOutstandingBound: 'exact' } satisfies CurrencySummaryReportTotals,
  fxGainLoss: { gainLossBase: '0', gainsBase: '0', lossesBase: '0', rowCount: '0', unconvertedCount: '0' } satisfies FxGainLossReportTotals,
} as const

export type VatReportRow = {
  side: 'sales' | 'purchases'
  taxRateId: string | null
  taxRateName: string
  accountingTaxType: string | null
  reportingCategory: string | null
  jurisdiction: string
  ratePct: string
  lineCount: number
  taxableBase: string
  taxBase: string
}

export type AgingReportRow = {
  partyId: string | null
  partyName: string
  contact: string | null
  documentCount: number
  /** AR only: orders on this row whose balance nets to zero but is indeterminate (an unplaceable credit), so something may still be owed. */
  uncertainDocumentCount?: number
  current: string
  bucket1: string
  bucket2: string
  bucket3: string
  bucket4: string
  outstandingBase: string
  lastPaymentDate: string | null
  /** AR only: the bound on each money figure above, from exactly the orders that figure sums. */
  currentBound?: TurnoverBound
  bucket1Bound?: TurnoverBound
  bucket2Bound?: TurnoverBound
  bucket3Bound?: TurnoverBound
  bucket4Bound?: TurnoverBound
  outstandingBound?: TurnoverBound
}

/** One purchase order's open GR/IR (goods received, not invoiced) balance. Amounts are base currency; `netBase` is credit-positive (an accrual owed). */
export type GrirReportRow = {
  supplierId: string
  supplierName: string
  poId: string
  poReference: string
  poStatus: string
  /** Goods received that no bill covers yet, summed over the order lines that are net received-not-billed. */
  receivedNotBilledBase: string
  receivedNotBilledQty: string
  /** Goods billed ahead of receipt (a prepaid supplier) or billed and then returned and not yet credited, as a positive figure. */
  billedNotReceivedBase: string
  billedNotReceivedQty: string
  /** Return-generated supplier credit notes posted against the order, at the order valuation (already inside the lines they clear; informational). */
  creditNotesBase: string
  /** received not billed - billed not received (credits already inside the lines). */
  netBase: string
  /** Bills' price difference against the PO valuation (billed - ordered value); informational, outside the balance. */
  priceVarianceBase: string
  /** Per-event FX: the bills' FX difference (bill-date rate against receipt-date rate) of the billed goods; informational, outside the balance. */
  fxVarianceBase: string
  /** The date of the oldest event on a line (or credit) that still has a balance, and the whole days from it to the as-of date. */
  oldestOpenDate: string | null
  ageDays: number
}

export type FxGainLossReportRow = {
  side: FxSettlementSide
  settlementId: string
  documentId: string
  reference: string
  partyName: string
  currency: string
  paidAt: string
  /** The London business day of `paidAt` (YYYY-MM-DD): the day the Xero payment and the period filter use. */
  paidDate: string
  amountForeign: string
  bookedRateToBase: string
  settlementRateToBase: string
  bookedBase: string
  settlementBase: string
  gainLossBase: string
  /** `not_computable`: no usable settlement rate. Rate, base and gain/loss are then empty (never a value at 1), and `notComputableReason` says why. */
  outcome: 'gain' | 'loss' | 'none' | 'not_computable'
  notComputableReason: string | null
  controlAccount: string
  fxGainLossAccount: string
}

export type CurrencySummaryReportRow = {
  currency: string
  salesDocumentCount: number
  salesForeign: string
  salesBase: string
  arOutstandingForeign: string
  arOutstandingBase: string
  /** `exact`, `upper` (≤) or `indeterminate` (≈): the weakest bound of any receivable in the two AR figures. */
  arOutstandingBound: TurnoverBound
  purchaseDocumentCount: number
  purchasesForeign: string
  purchasesBase: string
  apOutstandingForeign: string
  apOutstandingBase: string
}

type SalesOrderLineTaxRow = {
  taxRateId: string | null
  orderId?: string
  taxForeign: DecimalInput
  taxBase: DecimalInput
  totalBase: DecimalInput
  order: {
    shippingAddress: unknown
    pricesIncludeVat: boolean
    /** The order discount's tax by line rate (SalesOrder.discountTaxSplit), on an order priced with the apportionment on; null otherwise. */
    discountTaxSplit?: unknown
  }
  taxRate: {
    name: string
    rate: DecimalInput
    accountingTaxType: string | null
    countryCode: string | null
    reportingCategory: string | null
  } | null
}

type RefundLineTaxRow = {
  /** On a discount reversal of an apportioned order: the rate whose share of the discount it reverses ('' = a line with no rate id). */
  discountTaxRateId?: string | null
  totalBase: DecimalInput
  postedTaxRate: DecimalInput | null
  lineKind?: string | null
  productId?: string | null
  refund: { order: { shippingAddress: unknown } }
  salesOrderLine: {
    taxRateId: string | null
    taxRate: { name: string; rate: DecimalInput; accountingTaxType: string | null; countryCode: string | null; reportingCategory: string | null } | null
  } | null
}

type ShippingOrderTaxRow = {
  shippingBase: DecimalInput
  taxBase: DecimalInput
  shippingAddress: unknown
  /** The discount's tax by line rate, when the order apportioned it: its VAT is on the rate rows, not in the order-level residual. */
  discountTaxSplit?: unknown
  lines: Array<{ taxBase: DecimalInput }>
}

type SupplierCreditTaxRow = {
  amountBase: DecimalInput
  purchaseInvoiceId: string | null
  purchaseInvoice: { totalBase: DecimalInput; lines: PurchaseInvoiceTaxRow['lines'] } | null
  po: { supplier: { country: string | null } | null }
}

type PurchaseInvoiceTaxRow = {
  invoiceDate: Date
  lines: Array<{
    qtyBilled: DecimalInput
    totalBase: DecimalInput
    poLine: {
      qty: DecimalInput
      taxRateId: string | null
      taxBase: DecimalInput
      taxRate: {
        name: string
        rate: DecimalInput
        accountingTaxType: string | null
        countryCode: string | null
        reportingCategory: string | null
      } | null
    } | null
  }>
  po: {
    supplier: {
      country: string | null
    } | null
  }
}

type SalesOrderAgingRow = {
  id: string
  customerId: string | null
  customerName: string | null
  customerEmail: string | null
  createdAt: Date
  externalCreatedAt: Date | null
  invoicedAt: Date | null
  paymentDueAt: Date | null
  paidAt: Date | null
  paymentRemovals?: Array<{ kind: string; amountForeign: DecimalInput; createdAt: Date }>
  paidEvents?: PaidEventRow[]
  totalBase: DecimalInput
  totalForeign?: DecimalInput
  currency?: string | null
  payments: Array<{ amount: DecimalInput; currency?: string | null; paidAt: Date; refundId: string | null; settlementRateToBase?: DecimalInput | null }>
  /** Credits raised before the as-of date, with their lines, so they can be read as the customer pages read them. */
  refunds?: Array<TurnoverRefund & { refundedAt?: Date | null }>
}

type SalesOrderCurrencyRow = {
  id: string
  currency: string
  totalForeign: DecimalInput
  totalBase: DecimalInput
  paidAt: Date | null
  paymentRemovals?: Array<{ kind: string; amountForeign: DecimalInput; createdAt: Date }>
  payments: Array<{ amount: DecimalInput; currency: string; paidAt: Date; refundId: string | null; settlementRateToBase?: DecimalInput | null }>
  refunds?: Array<TurnoverRefund & { refundedAt?: Date | null }>
}

type PurchaseInvoiceAgingRow = {
  id: string
  invoiceNumber: string | null
  invoiceDate: Date
  dueDate: Date | null
  paidAt: Date | null
  totalForeign: DecimalInput
  totalBase: DecimalInput
  /** The reverse-charge lines: what is owed to the supplier is the NET PAYABLE, not the stored total that includes self-accounted VAT. */
  lines: ReadonlyArray<NetPayableLine>
  po: {
    supplierId: string
    currency: string
    supplier: { name: string; email: string | null }
  }
}

type PurchaseInvoiceCurrencyRow = {
  id: string
  paidAt: Date | null
  totalForeign: DecimalInput
  totalBase: DecimalInput
  po: { currency: string }
}

type SalesPaymentFxRow = {
  id: string
  amount: DecimalInput
  currency: string
  paidAt: Date
  paidAtExplicitInstant?: Date | null
  refundId: string | null
  order: {
    id: string
    orderNumber: string | null
    invoiceNumber: string | null
    currency: string
    fxRateToBase: DecimalInput
    totalForeign: DecimalInput
    totalBase: DecimalInput
    customerName: string | null
    customerEmail: string | null
  }
}

type PurchaseInvoiceFxRow = {
  id: string
  invoiceNumber: string | null
  invoiceDate: Date
  paidAt: Date | null
  paidAtExplicitInstant?: Date | null
  totalForeign: DecimalInput
  totalBase: DecimalInput
  fxRateToBase: DecimalInput
  lines: ReadonlyArray<NetPayableLine>
  po: {
    reference: string
    currency: string
    supplier: { name: string }
  }
}

type FxRateRow = {
  fromCurrency: string
  toCurrency: string
  rate: DecimalInput
  fetchedAt: Date
  source?: string
  manualOverride?: boolean
  seq?: bigint | number | null
}

function clientFromDeps(deps?: FinanceAnalyticsDeps): FinanceAnalyticsClient {
  return (deps?.client ?? db) as unknown as FinanceAnalyticsClient
}

function nowFromDeps(deps?: FinanceAnalyticsDeps): Date {
  return deps?.now?.() ?? new Date()
}

async function baseCurrencyFromDeps(deps?: FinanceAnalyticsDeps): Promise<string> {
  if (deps?.baseCurrency) return deps.baseCurrency()
  return deps?.client ? DEFAULT_BASE_CURRENCY : getBaseCurrencyCode()
}

function period(filters: FinanceAnalyticsFilters, now: Date): LondonPeriod {
  return londonPeriod(filters, now, DEFAULT_PERIOD_DAYS)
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

export function emptyFinanceAnalyticsReportForSourceLimit<Row, Totals extends Record<string, string>>(
  filters: FinanceAnalyticsFilters,
  error: SourceScanTooLargeError,
  totals: Totals,
  now = new Date(),
): FinanceAnalyticsReport<Row, Totals> {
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

function paginate<T>(rows: T[], filters: FinanceAnalyticsFilters, enabled: boolean): { rows: T[]; pageInfo: PageInfo } {
  const pageSize = clampPageSize(filters.pageSize)
  const info = pageInfo(rows.length, filters.page, pageSize)
  if (!enabled) return { rows, pageInfo: { ...info, page: 1, totalPages: 1, hasNextPage: false, hasPreviousPage: false } }
  const start = (info.page - 1) * pageSize
  return { rows: rows.slice(start, start + pageSize), pageInfo: info }
}

function report<Row, Totals extends Record<string, string>>(
  rows: Row[],
  filters: FinanceAnalyticsFilters,
  window: Pick<LondonPeriod, 'fromLabel' | 'toLabel'>,
  generatedAt: Date,
  totals: Totals,
  notices: string[],
  paginateRows: boolean,
): FinanceAnalyticsReport<Row, Totals> {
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

function moneyString(value: DecimalInput, currency = DEFAULT_BASE_CURRENCY): string {
  return roundMoney(value, currency).toString()
}

function qtyString(value: DecimalInput): string {
  return roundQuantity(value, 4).toString()
}

function pctString(value: DecimalInput): string {
  return roundQuantity(toDecimal(value).mul(100), 2).toString()
}

function countryFromShippingAddress(value: unknown): string {
  if (!value || typeof value !== 'object') return 'Unknown'
  const record = value as Record<string, unknown>
  const country = record.country ?? record.countryCode ?? record.shippingCountry
  if (typeof country !== 'string' || !country.trim()) return 'Unknown'
  const normalized = country.trim().toUpperCase()
  const aliases: Record<string, string> = {
    UK: 'GB',
    GBR: 'GB',
    GREAT_BRITAIN: 'GB',
    'GREAT BRITAIN': 'GB',
    UNITED_KINGDOM: 'GB',
    'UNITED KINGDOM': 'GB',
  }
  return aliases[normalized] ?? normalized
}

function bucketConfig(filters: FinanceAnalyticsFilters): { buckets: [number, number, number]; notices: string[] } {
  const notices: string[] = []
  const b1 = Number.isInteger(filters.bucket1Days) && (filters.bucket1Days ?? 0) > 0 ? filters.bucket1Days as number : 30
  if (filters.bucket1Days != null && b1 !== filters.bucket1Days) notices.push('Invalid bucket1Days was ignored; bucket 1 must be a positive integer.')
  const b2 = Number.isInteger(filters.bucket2Days) && (filters.bucket2Days ?? 0) > b1 ? filters.bucket2Days as number : 60
  if (filters.bucket2Days != null && b2 !== filters.bucket2Days) notices.push('Invalid bucket2Days was ignored; bucket 2 must be greater than bucket 1.')
  const b3 = Number.isInteger(filters.bucket3Days) && (filters.bucket3Days ?? 0) > b2 ? filters.bucket3Days as number : 90
  if (filters.bucket3Days != null && b3 !== filters.bucket3Days) notices.push('Invalid bucket3Days was ignored; bucket 3 must be greater than bucket 2.')
  return { buckets: [b1, b2, b3], notices }
}

function ageDays(asOf: Date, dueDate: Date): number {
  return utcCalendarDayDelta(dueDate, asOf)
}

type AgingBucket = 'current' | 'bucket1' | 'bucket2' | 'bucket3' | 'bucket4'

function agingBucket(age: number, buckets: [number, number, number]): AgingBucket {
  if (age <= 0) return 'current'
  if (age <= buckets[0]) return 'bucket1'
  if (age <= buckets[1]) return 'bucket2'
  if (age <= buckets[2]) return 'bucket3'
  return 'bucket4'
}

/** A receivable sum's unrounded value and the weakest bound of the orders in it. */
type ReceivableMark = { raw: Prisma.Decimal; bound: TurnoverBound }

function emptyMark(): ReceivableMark {
  return { raw: new Prisma.Decimal(0), bound: 'exact' }
}

function addToMark(mark: ReceivableMark, raw: DecimalInput, bound: TurnoverBound): void {
  mark.raw = mark.raw.add(toDecimal(raw))
  mark.bound = weakestTurnoverBound([mark.bound, bound])
}

/**
 * A receivable sum as printed beside its mark. Under `upper` (≤) the unrounded sum is rounded UP, once, to
 * the currency's minor unit. Otherwise it is the sum of the per-order balances, rounded to nearest.
 */
function markedMoneyString(nearest: DecimalInput, mark: ReceivableMark, currency: string): string {
  if (mark.bound !== 'upper') return moneyString(nearest, currency)
  const scale = 10 ** currencyMinorUnit(currency).decimalPlaces()
  return moneyString(roundScaledForBound(mark.raw.mul(scale).toNumber(), scale, mark.bound), currency)
}

function bucketAmount(age: number, amount: Prisma.Decimal, buckets: [number, number, number]) {
  if (age <= 0) return { current: amount, bucket1: new Prisma.Decimal(0), bucket2: new Prisma.Decimal(0), bucket3: new Prisma.Decimal(0), bucket4: new Prisma.Decimal(0) }
  if (age <= buckets[0]) return { current: new Prisma.Decimal(0), bucket1: amount, bucket2: new Prisma.Decimal(0), bucket3: new Prisma.Decimal(0), bucket4: new Prisma.Decimal(0) }
  if (age <= buckets[1]) return { current: new Prisma.Decimal(0), bucket1: new Prisma.Decimal(0), bucket2: amount, bucket3: new Prisma.Decimal(0), bucket4: new Prisma.Decimal(0) }
  if (age <= buckets[2]) return { current: new Prisma.Decimal(0), bucket1: new Prisma.Decimal(0), bucket2: new Prisma.Decimal(0), bucket3: amount, bucket4: new Prisma.Decimal(0) }
  return { current: new Prisma.Decimal(0), bucket1: new Prisma.Decimal(0), bucket2: new Prisma.Decimal(0), bucket3: new Prisma.Decimal(0), bucket4: amount }
}

/**
 * The settlement rate for one document: the central rule (lib/currencies/fx-lookup.ts `selectFxRateFromRows`) over the
 * rows `loadFxRates` pre-read, because each payment/invoice has its own `asOf` (a batch at one instant does not fit).
 *
 * EVERY `MissingFxRateError` reason (no rate, invalid currency, a zero/negative/non-finite latest rate, an ambiguous tie,
 * no rate from the selected source) is reported as `{ rate: null, reason }` so that one row says it is not computable and
 * the report continues; it is never replaced by the document's booked rate or by 1. Only a non-FX error aborts. `asOf` is the stored settlement date
 * read the way the payment read it (`settlementAsOfFromStored`).
 */
function settlementRateToBase(
  rates: FxRateRow[],
  baseCurrency: string,
  currency: string,
  paidAt: Date,
  regime: FxSourceRegime,
  explicitInstant?: Date | null,
): { rate: Prisma.Decimal; reason: null } | { rate: null; reason: string } {
  if (currency === baseCurrency) return { rate: new Prisma.Decimal(1), reason: null }
  try {
    return { rate: selectFxRateFromRows(rates, { baseCurrency, currency, asOf: settlementAsOfFromStored(paidAt, explicitInstant), regime }).rate, reason: null }
  } catch (error) {
    if (!isMissingFxRateError(error)) throw error
    return { rate: null, reason: describeFxRefusal(error) }
  }
}

/** Orders read per page of the shipping query. */
/** A refund line's kind: the stored one, else the codebase's legacy rule (a product means a sale, a negative total a discount, otherwise shipping). */
function refundLineKind(line: { lineKind?: string | null; productId?: string | null; totalBase: DecimalInput }): string {
  if (line.lineKind) return line.lineKind
  return line.productId ? 'sale' : toDecimal(line.totalBase).lt(0) ? 'discount' : 'shipping'
}

/** The label of the shipping row, which is its own row (never the "No tax rate" row). */
export const SHIPPING_ROW_NAME = 'Shipping and order-level tax'
const SHIPPING_PAGE_SIZE = 2000
/** An order whose order-level VAT residual is below this (in base currency) is not "negative" for the notice: it is rounding. */
const SHIPPING_NEGATIVE_TOLERANCE = new Prisma.Decimal('0.01')

type ShippingTaxSums = {
  byJurisdiction: Map<string, { orders: number; shipping: Prisma.Decimal; tax: Prisma.Decimal }>
  /** Orders whose order-level VAT came out negative beyond rounding, and the sum of those negatives. */
  negativeOrders: number
  negativeTax: Prisma.Decimal
}

function emptyShippingTax(): ShippingTaxSums {
  return { byJurisdiction: new Map(), negativeOrders: 0, negativeTax: new Prisma.Decimal(0) }
}

/** Folds one order into the shipping sums. Pure, so the arithmetic is tested without a database. */
export function addShippingOrder(sums: ShippingTaxSums, order: ShippingOrderTaxRow): void {
  const lineTax = order.lines.reduce((sum, l) => sum.add(toDecimal(l.taxBase)), new Prisma.Decimal(0))
  // An order whose discount tax was apportioned across its line rates has that VAT taken off the rate rows (see getVatReport), so it is added back here: the residual is then the shipping VAT alone.
  const split = parseDiscountTaxSplit(order.discountTaxSplit)
  const discountTax = split ? split.reduce((sum, entry) => sum.add(toDecimal(entry.taxBase)), new Prisma.Decimal(0)) : new Prisma.Decimal(0)
  const orderLevelTax = toDecimal(order.taxBase).sub(lineTax).add(discountTax)
  const shipping = toDecimal(order.shippingBase)
  if (orderLevelTax.isZero() && shipping.isZero()) return
  const jurisdiction = countryFromShippingAddress(order.shippingAddress)
  const entry = sums.byJurisdiction.get(jurisdiction) ?? { orders: 0, shipping: new Prisma.Decimal(0), tax: new Prisma.Decimal(0) }
  entry.orders += 1
  entry.shipping = entry.shipping.add(shipping)
  entry.tax = entry.tax.add(orderLevelTax)
  sums.byJurisdiction.set(jurisdiction, entry)
  if (orderLevelTax.lt(SHIPPING_NEGATIVE_TOLERANCE.neg())) {
    sums.negativeOrders += 1
    sums.negativeTax = sums.negativeTax.add(orderLevelTax)
  }
}

async function collectShippingTax(client: FinanceAnalyticsClient, window: { dateFrom: Date; dateToExclusive: Date }): Promise<ShippingTaxSums> {
  const sums = emptyShippingTax()
  let cursor: string | undefined
  for (;;) {
    const page = await client.salesOrder.findMany({
      where: {
        ...salesInvoiceDocumentDateWhere({ gte: window.dateFrom, lt: window.dateToExclusive }),
        status: { not: SalesOrderStatus.CANCELLED },
      },
      select: { id: true, shippingBase: true, taxBase: true, shippingAddress: true, discountTaxSplit: true, lines: { select: { taxBase: true } } },
      orderBy: { id: 'asc' },
      take: SHIPPING_PAGE_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }) as Array<ShippingOrderTaxRow & { id?: string }>
    for (const order of page) addShippingOrder(sums, order)
    const last = page[page.length - 1]
    if (page.length < SHIPPING_PAGE_SIZE || !last?.id) return sums
    cursor = last.id
  }
}

export async function getVatReport(
  filters: FinanceAnalyticsFilters = {},
  options: { paginate?: boolean; deps?: FinanceAnalyticsDeps } = {},
): Promise<FinanceAnalyticsReport<VatReportRow, VatReportTotals>> {
  const client = clientFromDeps(options.deps)
  const generatedAt = nowFromDeps(options.deps)
  const baseCurrency = await baseCurrencyFromDeps(options.deps)
  const window = period(filters, generatedAt)
  const reportingCategoryFilter = filters.vatReportingCategory?.trim() || undefined
  const [salesLines, purchaseInvoices, refundLines, supplierCredits, shippingTax] = await Promise.all([
    client.salesOrderLine.findMany({
      where: {
        order: {
          // The period is the DOCUMENT date Xero holds (the London day the order was created), not the instant the invoice was posted (see document-date.ts).
          ...salesInvoiceDocumentDateWhere({ gte: window.dateFrom, lt: window.dateToExclusive }),
          status: { not: SalesOrderStatus.CANCELLED },
          // No `archived` condition: retention archives old orders for list display only; their invoices stand, so a
          // statutory period figure must not drop once the order is archived (see INVOICED_ORDER_WHERE).
        },
        ...(reportingCategoryFilter && {
          taxRate: { reportingCategory: { equals: reportingCategoryFilter } },
        }),
      },
      select: {
        taxRateId: true,
        orderId: true,
        taxForeign: true,
        taxBase: true,
        totalBase: true,
        order: { select: { shippingAddress: true, pricesIncludeVat: true, discountTaxSplit: true } },
        taxRate: { select: { name: true, rate: true, accountingTaxType: true, countryCode: true, reportingCategory: true } },
      },
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<SalesOrderLineTaxRow[]>,
    client.purchaseInvoice.findMany({
      where: {
        invoiceDate: { gte: window.dateFrom, lt: window.dateToExclusive },
        ...(reportingCategoryFilter && {
          lines: { some: { poLine: { taxRate: { reportingCategory: { equals: reportingCategoryFilter } } } } },
        }),
      },
      select: {
        invoiceDate: true,
        lines: {
          select: {
            qtyBilled: true,
            totalBase: true,
            poLine: {
              select: {
                qty: true,
                taxRateId: true,
                taxBase: true,
                taxRate: { select: { name: true, rate: true, accountingTaxType: true, countryCode: true, reportingCategory: true } },
              },
            },
          },
        },
        po: { select: { supplier: { select: { country: true } } } },
      },
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<PurchaseInvoiceTaxRow[]>,
    // SALES CREDIT NOTES: dated by the credit note date sent to Xero (the London day of the refund hand-off, document-date.ts), and only those Xero holds.
    (client.salesOrderRefundLine?.findMany({
      where: {
        refund: {
          createdAt: { gte: window.dateFrom, lt: window.dateToExclusive },
          accountingCreditNoteId: { not: null },
          // A deleted refund's credit note is voided in the ledger.
          deletedAt: null,
          order: { status: { not: SalesOrderStatus.CANCELLED } },
        },
        ...(reportingCategoryFilter && {
          salesOrderLine: { taxRate: { reportingCategory: { equals: reportingCategoryFilter } } },
        }),
      },
      select: {
        totalBase: true,
        postedTaxRate: true,
        discountTaxRateId: true,
        lineKind: true,
        productId: true,
        refund: { select: { order: { select: { shippingAddress: true } } } },
        salesOrderLine: {
          select: {
            taxRateId: true,
            taxRate: { select: { name: true, rate: true, accountingTaxType: true, countryCode: true, reportingCategory: true } },
          },
        },
      },
      take: SOURCE_ROW_LIMIT + 1,
    }) ?? Promise.resolve([])) as Promise<RefundLineTaxRow[]>,
    // SUPPLIER CREDIT NOTES: dated by the day posted (the date sent to Xero), and only those Xero holds.
    (client.supplierCreditNote?.findMany({
      where: {
        status: 'POSTED',
        postedAt: { gte: window.dateFrom, lt: window.dateToExclusive },
        accountingCreditNoteId: { not: null },
      },
      select: {
        amountBase: true,
        purchaseInvoiceId: true,
        purchaseInvoice: {
          select: {
            totalBase: true,
            lines: {
              select: {
                qtyBilled: true,
                totalBase: true,
                poLine: {
                  select: {
                    qty: true,
                    taxRateId: true,
                    taxBase: true,
                    taxRate: { select: { name: true, rate: true, accountingTaxType: true, countryCode: true, reportingCategory: true } },
                  },
                },
              },
            },
          },
        },
        po: { select: { supplier: { select: { country: true } } } },
      },
      take: SOURCE_ROW_LIMIT + 1,
    }) ?? Promise.resolve([])) as Promise<SupplierCreditTaxRow[]>,
    // SHIPPING AND OTHER ORDER-LEVEL TAX: shipping is stored on the order, not on a line, so its VAT is the order's tax less its lines' tax. Read so the sales side carries the
    // shipping VAT a shipping refund (a credit line with no order line) takes off. Skipped under a reporting-category filter: the category of an order-level amount is not recorded.
    // Read in pages and folded into per-jurisdiction sums as it goes, so a busy quarter never holds every order and its lines at once (and does not count toward SOURCE_ROW_LIMIT).
    reportingCategoryFilter ? Promise.resolve(emptyShippingTax()) : collectShippingTax(client, window),
  ])
  const purchaseLineCount = purchaseInvoices.reduce((sum, invoice) => sum + invoice.lines.length, 0)
  assertSourceLimit(salesLines.length + purchaseLineCount + refundLines.length + supplierCredits.length, SOURCE_ROW_LIMIT, 'VAT report source rows')

  type Accumulator = {
    side: 'sales' | 'purchases'
    taxRateId: string | null
    taxRateName: string
    accountingTaxType: string | null
    reportingCategory: string | null
    jurisdiction: string
    ratePct: string
    lineCount: number
    taxableBase: Prisma.Decimal
    taxBase: Prisma.Decimal
  }
  const byKey = new Map<string, Accumulator>()

  const getOrCreateRow = (params: {
    side: 'sales' | 'purchases'
    taxRateId: string | null
    taxRateName: string
    accountingTaxType: string | null
    reportingCategory: string | null
    jurisdiction: string
    ratePct: string
    /** A row that is not a tax rate (shipping): keyed on its own, so it can never merge into the "No tax rate" row (a null tax rate id). */
    rowKind?: 'shipping'
  }) => {
    const { rowKind, ...rowFields } = params
    const key = `${params.side}:${rowKind ? `~${rowKind}` : params.taxRateId ?? 'none'}:${params.jurisdiction}:${params.reportingCategory ?? 'none'}`
    let row = byKey.get(key)
    if (!row) {
      row = {
        ...rowFields,
        lineCount: 0,
        taxableBase: new Prisma.Decimal(0),
        taxBase: new Prisma.Decimal(0),
      }
      byKey.set(key, row)
    }
    return row
  }

  const discountSeen = new Set<string>()
  for (const line of salesLines) {
    const jurisdiction = line.taxRate?.countryCode ?? countryFromShippingAddress(line.order.shippingAddress)
    const ratePct = pctString(line.taxRate?.rate ?? 0)
    const row = getOrCreateRow({
      side: 'sales',
      taxRateId: line.taxRateId,
      taxRateName: line.taxRate?.name ?? 'No tax rate',
      accountingTaxType: line.taxRate?.accountingTaxType ?? null,
      reportingCategory: line.taxRate?.reportingCategory ?? null,
      jurisdiction,
      ratePct,
    })
    row.lineCount += 1
    const taxableBase = line.order.pricesIncludeVat
      ? Prisma.Decimal.max(new Prisma.Decimal(0), toDecimal(line.totalBase).sub(toDecimal(line.taxBase)))
      : toDecimal(line.totalBase)
    row.taxableBase = row.taxableBase.add(taxableBase)
    row.taxBase = row.taxBase.add(toDecimal(line.taxBase))
    // An order whose discount tax was apportioned across its line rates: that rate's share of the discount (net and VAT) comes off this rate's row, once per order and rate, so each row is the
    // base and VAT the invoice posted at the rate. An order priced the header-rate way has no split and keeps the discount VAT in the order-level residual.
    const discountSplit = parseDiscountTaxSplit(line.order.discountTaxSplit)
    if (discountSplit && line.orderId) {
      const seenKey = `${line.orderId}:${line.taxRateId ?? ''}`
      const entry = discountSplit.find((e) => e.taxRateId === line.taxRateId)
      if (entry && !discountSeen.has(seenKey)) {
        discountSeen.add(seenKey)
        row.taxableBase = row.taxableBase.sub(toDecimal(entry.netBase))
        row.taxBase = row.taxBase.sub(toDecimal(entry.taxBase))
      }
    }
  }

  for (const invoice of purchaseInvoices) {
    for (const line of invoice.lines) {
      const taxRate = line.poLine?.taxRate ?? null
      if (reportingCategoryFilter && taxRate?.reportingCategory !== reportingCategoryFilter) continue
      const poLineQty = toDecimal(line.poLine?.qty)
      const ratio = poLineQty.gt(0) ? toDecimal(line.qtyBilled).div(poLineQty) : new Prisma.Decimal(0)
      const taxBase = line.poLine ? toDecimal(line.poLine.taxBase).mul(ratio) : new Prisma.Decimal(0)
      const jurisdiction = taxRate?.countryCode ?? invoice.po.supplier?.country?.trim().toUpperCase() ?? 'Unknown'
      const row = getOrCreateRow({
        side: 'purchases',
        taxRateId: line.poLine?.taxRateId ?? null,
        taxRateName: taxRate?.name ?? 'No tax rate',
        accountingTaxType: taxRate?.accountingTaxType ?? null,
        reportingCategory: taxRate?.reportingCategory ?? null,
        jurisdiction,
        ratePct: pctString(taxRate?.rate ?? 0),
      })
      row.lineCount += 1
      row.taxableBase = row.taxableBase.add(toDecimal(line.totalBase))
      row.taxBase = row.taxBase.add(taxBase)
    }
  }

  for (const [jurisdiction, entry] of shippingTax.byJurisdiction) {
    const row = getOrCreateRow({
      side: 'sales',
      taxRateId: null,
      taxRateName: SHIPPING_ROW_NAME,
      accountingTaxType: null,
      reportingCategory: null,
      jurisdiction,
      ratePct: '0',
      rowKind: 'shipping',
    })
    row.lineCount += entry.orders
    row.taxableBase = row.taxableBase.add(entry.shipping)
    row.taxBase = row.taxBase.add(entry.tax)
  }
  // CREDIT NOTES reduce the side they credit, exactly as Xero's return nets them by credit-note date.
  // The reversal of one rate's share of an apportioned order discount (a discount line with the rate it reverses) nets against THAT rate's row, whichever period the order's own lines fall in, so the rate is read by id.
  const discountRateIds = [...new Set(refundLines.map((l) => l.discountTaxRateId).filter((id): id is string => typeof id === 'string' && id !== ''))]
  const discountRates = new Map<string, NonNullable<RefundLineTaxRow['salesOrderLine']>['taxRate']>()
  if (discountRateIds.length > 0 && client.taxRate) {
    const found = await client.taxRate.findMany({ where: { id: { in: discountRateIds } }, select: { id: true, name: true, rate: true, accountingTaxType: true, countryCode: true, reportingCategory: true } }) as Array<{ id: string } & NonNullable<NonNullable<RefundLineTaxRow['salesOrderLine']>['taxRate']>>
    for (const r of found) discountRates.set(r.id, r)
  }
  for (const line of refundLines) {
    const discountRateId = refundLineKind(line) === 'discount' && line.discountTaxRateId ? line.discountTaxRateId : null
    const taxRate = line.salesOrderLine?.taxRate ?? (discountRateId ? discountRates.get(discountRateId) ?? null : null)
    const rate = line.postedTaxRate != null ? toDecimal(line.postedTaxRate) : toDecimal(taxRate?.rate ?? 0)
    const net = toDecimal(line.totalBase)
    // A shipping refund (a credit line with no order line, of kind shipping, or a legacy line with no kind) nets against the shipping row it was counted on, not the "No tax rate" row.
    const isShippingRefund = line.salesOrderLine === null && refundLineKind(line) === 'shipping'
    const row = getOrCreateRow({
      side: 'sales',
      taxRateId: line.salesOrderLine?.taxRateId ?? (discountRateId && discountRates.has(discountRateId) ? discountRateId : null),
      taxRateName: isShippingRefund ? SHIPPING_ROW_NAME : taxRate?.name ?? 'No tax rate',
      accountingTaxType: taxRate?.accountingTaxType ?? null,
      reportingCategory: taxRate?.reportingCategory ?? null,
      jurisdiction: taxRate?.countryCode ?? countryFromShippingAddress(line.refund.order.shippingAddress),
      ratePct: isShippingRefund ? '0' : pctString(taxRate?.rate ?? 0),
      ...(isShippingRefund ? { rowKind: 'shipping' as const } : {}),
    })
    row.lineCount += 1
    row.taxableBase = row.taxableBase.sub(net)
    row.taxBase = row.taxBase.sub(net.mul(rate))
  }
  let untiedSupplierCredits = 0
  for (const credit of supplierCredits) {
    const bill = credit.purchaseInvoice
    const billTotal = bill ? toDecimal(bill.totalBase) : new Prisma.Decimal(0)
    if (!bill || billTotal.lte(0)) {
      untiedSupplierCredits += 1
      continue
    }
    // The credit mirrors the bill's booked treatment: each bill line's net and tax, scaled by the share of the bill the credit takes.
    const share = Prisma.Decimal.min(new Prisma.Decimal(1), toDecimal(credit.amountBase).div(billTotal))
    for (const line of bill.lines) {
      const taxRate = line.poLine?.taxRate ?? null
      if (reportingCategoryFilter && taxRate?.reportingCategory !== reportingCategoryFilter) continue
      const poLineQty = toDecimal(line.poLine?.qty)
      const ratio = poLineQty.gt(0) ? toDecimal(line.qtyBilled).div(poLineQty) : new Prisma.Decimal(0)
      const lineTax = line.poLine ? toDecimal(line.poLine.taxBase).mul(ratio) : new Prisma.Decimal(0)
      const row = getOrCreateRow({
        side: 'purchases',
        taxRateId: line.poLine?.taxRateId ?? null,
        taxRateName: taxRate?.name ?? 'No tax rate',
        accountingTaxType: taxRate?.accountingTaxType ?? null,
        reportingCategory: taxRate?.reportingCategory ?? null,
        jurisdiction: taxRate?.countryCode ?? credit.po.supplier?.country?.trim().toUpperCase() ?? 'Unknown',
        ratePct: pctString(taxRate?.rate ?? 0),
      })
      row.lineCount += 1
      row.taxableBase = row.taxableBase.sub(toDecimal(line.totalBase).mul(share))
      row.taxBase = row.taxBase.sub(lineTax.mul(share))
    }
  }

  const rows = [...byKey.values()].map<VatReportRow>((row) => ({
    side: row.side,
    taxRateId: row.taxRateId,
    taxRateName: row.taxRateName,
    accountingTaxType: row.accountingTaxType,
    reportingCategory: row.reportingCategory,
    jurisdiction: row.jurisdiction,
    ratePct: row.ratePct,
    lineCount: row.lineCount,
    taxableBase: moneyString(row.taxableBase, baseCurrency),
    taxBase: moneyString(row.taxBase, baseCurrency),
  }))
  rows.sort((a, b) =>
    a.side.localeCompare(b.side)
    || (a.reportingCategory ?? '').localeCompare(b.reportingCategory ?? '')
    || a.jurisdiction.localeCompare(b.jurisdiction)
    || a.taxRateName.localeCompare(b.taxRateName)
  )
  const totals = rows.reduce((total, row) => ({
    taxableBase: total.taxableBase.add(row.taxableBase),
    salesTaxBase: row.side === 'sales' ? total.salesTaxBase.add(row.taxBase) : total.salesTaxBase,
    purchaseTaxBase: row.side === 'purchases' ? total.purchaseTaxBase.add(row.taxBase) : total.purchaseTaxBase,
  }), { taxableBase: new Prisma.Decimal(0), salesTaxBase: new Prisma.Decimal(0), purchaseTaxBase: new Prisma.Decimal(0) })
  const netTaxBase = totals.salesTaxBase.sub(totals.purchaseTaxBase)
  return report(rows, filters, window, generatedAt, {
    taxableBase: moneyString(totals.taxableBase, baseCurrency),
    salesTaxBase: moneyString(totals.salesTaxBase, baseCurrency),
    purchaseTaxBase: moneyString(totals.purchaseTaxBase, baseCurrency),
    taxBase: moneyString(netTaxBase, baseCurrency),
  }, [
    'VAT totals use SalesOrderLine.taxBase for invoiced sales and proportional PurchaseOrderLine.taxBase for purchase invoice lines in the period; taxable base subtracts tax for tax-inclusive sales orders. Cancelled sales orders are excluded; archived orders are included (archiving only hides an order from operational lists, while the invoice stands in the ledger).',
    'Each document is placed in the period by the date it carries in the ledger, not by the moment it was posted: a sales invoice by the London day the order was created, a purchase bill by its bill date, a sales credit note by the London day it was raised, a supplier credit note by the London day it was posted. An order with no storefront creation date falls back to the stored invoice stamp.',
    'Shipping and other order-level tax is included on the sales side, on its own row ("'+SHIPPING_ROW_NAME+'", never the "No tax rate" row), so a shipping refund nets against shipping VAT that was counted; it is left out when a reporting-category filter is set. The figure on that row is a RESIDUAL: the order tax less the tax on its lines, so it is the shipping VAT plus any VAT the order carries that no line does (the VAT of a header discount, which takes it down, and a rounding penny); its taxable base is the shipping net alone. Sales credit notes and supplier credit notes that Xero holds are netted off their side (shown as negative amounts on the matching rate row), so a period with refunds can be compared with the Xero VAT return. A supplier credit note shares the booked tax lines of the bill it offsets in proportion to its amount; a reverse-charge credit (booked net) is approximated by that share.',
    ...(untiedSupplierCredits > 0 ? [`${untiedSupplierCredits} supplier credit note${untiedSupplierCredits === 1 ? '' : 's'} in the period ${untiedSupplierCredits === 1 ? 'is' : 'are'} not tied to a bill, so no tax treatment is recorded for ${untiedSupplierCredits === 1 ? 'it' : 'them'}: not included. Tie it to a bill to include it.`] : []),
    ...(shippingTax.negativeOrders > 0 ? [`${shippingTax.negativeOrders} order${shippingTax.negativeOrders === 1 ? '' : 's'} in the period carr${shippingTax.negativeOrders === 1 ? 'ies' : 'y'} less VAT on the order than on ${shippingTax.negativeOrders === 1 ? 'its' : 'their'} lines (${moneyString(shippingTax.negativeTax, baseCurrency)} in total on the shipping row): typically the VAT of an order-level discount, which comes off the shipping row's tax. Not clamped, so the report still adds up to the VAT the orders carry.`] : []),
    'Orders invoiced by Xeroom (an invoice number but no IMS posting date, `invoicedAt` empty) are not included, and a manual order whose invoice number IMS minted but which Xeroom posts is reported on the day the number was minted: the document date Xeroom used cannot be read from IMS, so such an order can sit in a different period from the one on the Xero return.',
    'Jurisdiction uses TaxRate.countryCode when configured, otherwise the sales shipping country or supplier country.',
  ], options.paginate !== false)
}

function agingRowsFromAccumulators(
  accumulators: Map<string, {
    partyId: string | null
    partyName: string
    contact: string | null
    documentIds: Set<string>
    uncertainDocumentIds?: Set<string>
    current: Prisma.Decimal
    bucket1: Prisma.Decimal
    bucket2: Prisma.Decimal
    bucket3: Prisma.Decimal
    bucket4: Prisma.Decimal
    outstandingBase: Prisma.Decimal
    lastPaymentDate: Date | null
    /** AR only. Absent (AP) means unmarked figures, rounded to nearest. */
    marks?: Record<AgingBucket | 'outstandingBase', ReceivableMark>
  }>,
  baseCurrency: string,
): AgingReportRow[] {
  return [...accumulators.values()].map((row) => {
    const money = (key: AgingBucket | 'outstandingBase') => row.marks
      ? markedMoneyString(row[key], row.marks[key], baseCurrency)
      : moneyString(row[key], baseCurrency)
    return {
      partyId: row.partyId,
      partyName: row.partyName,
      contact: row.contact,
      documentCount: row.documentIds.size,
      ...(row.uncertainDocumentIds ? { uncertainDocumentCount: row.uncertainDocumentIds.size } : {}),
      current: money('current'),
      bucket1: money('bucket1'),
      bucket2: money('bucket2'),
      bucket3: money('bucket3'),
      bucket4: money('bucket4'),
      outstandingBase: money('outstandingBase'),
      lastPaymentDate: row.lastPaymentDate ? dateOnly(row.lastPaymentDate) : null,
      ...(row.marks ? {
        currentBound: row.marks.current.bound,
        bucket1Bound: row.marks.bucket1.bound,
        bucket2Bound: row.marks.bucket2.bound,
        bucket3Bound: row.marks.bucket3.bound,
        bucket4Bound: row.marks.bucket4.bound,
        outstandingBound: row.marks.outstandingBase.bound,
      } : {}),
    }
  }).sort((a, b) => toDecimal(b.outstandingBase).cmp(toDecimal(a.outstandingBase)) || a.partyName.localeCompare(b.partyName))
}

export async function getArAgingReport(
  filters: FinanceAnalyticsFilters = {},
  options: { paginate?: boolean; deps?: FinanceAnalyticsDeps } = {},
): Promise<FinanceAnalyticsReport<AgingReportRow, ArAgingReportTotals>> {
  const client = clientFromDeps(options.deps)
  const generatedAt = nowFromDeps(options.deps)
  const baseCurrency = await baseCurrencyFromDeps(options.deps)
  const window = period(filters, generatedAt)
  const bucketResult = bucketConfig(filters)
  const buckets = bucketResult.buckets
  const asOf = window.dateTo
  const asOfExclusive = window.dateToExclusive
  const query = {
    where: {
      // No `archived` condition: archiving only hides orders from operational lists (see INVOICED_ORDER_WHERE).
      // Invoiced basis (shared with the revenue reports), dated by the same invoice date as the period
      // reports (invoicedAt, else paidAt, else the order date): an order is in AR at the cutoff only if
      // that date is on or before it.
      // Paid orders are NOT excluded: receivableBalance decides, and a paid-and-credited order is a customer credit balance.
      AND: [invoicedInPeriodWhere({ lt: asOfExclusive })],
    },
    select: {
      id: true,
      customerId: true,
      customerName: true,
      customerEmail: true,
      createdAt: true,
      externalCreatedAt: true,
      invoicedAt: true,
      paymentDueAt: true,
      paidAt: true,
      paymentRemovals: { select: { kind: true, amountForeign: true, createdAt: true } },
      paidEvents: PAID_EVENTS_SELECT,
      totalBase: true,
      totalForeign: true,
      currency: true,
      payments: { select: { amount: true, currency: true, paidAt: true, refundId: true, settlementRateToBase: true } },
      refunds: { where: { deletedAt: null, refundedAt: { lt: asOfExclusive } }, select: { ...REFUND_TURNOVER_SELECT.select, refundedAt: true } },
    },
    orderBy: { id: 'asc' as const },
    take: options.deps?.arScan?.pageSize ?? AR_SCAN_PAGE_SIZE,
  }
  const rowLimit = options.deps?.arScan?.rowLimit ?? SOURCE_ROW_LIMIT

  const byCustomer = new Map<string, {
    partyId: string | null
    partyName: string
    contact: string | null
    documentIds: Set<string>
    uncertainDocumentIds?: Set<string>
    current: Prisma.Decimal
    bucket1: Prisma.Decimal
    bucket2: Prisma.Decimal
    bucket3: Prisma.Decimal
    bucket4: Prisma.Decimal
    outstandingBase: Prisma.Decimal
    lastPaymentDate: Date | null
    marks: Record<AgingBucket | 'outstandingBase', ReceivableMark>
  }>()
  // Over every listed order: the total's figure and mark come from exactly the orders the rows sum.
  const totalMark = emptyMark()
  let unplacedCreditOrders = 0
  let uncertainSettledOrders = 0
  let approximateDateOrders = 0
  let listedOrders = 0
  let creditBalanceBase = new Prisma.Decimal(0)
  const asOfInclusive = new Date(asOfExclusive.getTime() - 1)
  // Read in pages so settled history does not count toward the row limit. Settled is receivableBalance's decision: the database only leaves
  // out the orders it can prove settled (see arAgingCandidateOrderIds), and every other order is read and judged here.
  const addOrder = (order: SalesOrderAgingRow) => {
    // ONE arithmetic for every receivables screen: see receivable-balance.ts.
    const result = receivableBalance(order, asOfInclusive)
    if (invoicedPeriodDateIsApproximate(order)) approximateDateOrders += 1
    if (result.bound !== 'exact') unplacedCreditOrders += 1
    if (result.status === 'credit') creditBalanceBase = creditBalanceBase.add(toDecimal(result.balance).abs())
    // A zero balance with an indeterminate bound is NOT settled: an unplaceable credit was valued at 0, so something may still be owed.
    // Keep it as an explicitly uncertain row (and count it in the notice) instead of dropping it.
    const uncertainSettled = result.status === 'settled' && result.bound === 'indeterminate'
    if (result.status !== 'outstanding' && !uncertainSettled) return
    listedOrders += 1
    assertSourceLimit(listedOrders, rowLimit, 'AR aging source rows')
    if (uncertainSettled) uncertainSettledOrders += 1
    const outstanding = toDecimal(uncertainSettled ? 0 : result.balance)
    const key = order.customerId ?? order.customerEmail ?? order.customerName ?? 'unknown'
    let row = byCustomer.get(key)
    if (!row) {
      row = {
        partyId: order.customerId,
        partyName: order.customerName ?? order.customerEmail ?? 'Unknown customer',
        contact: order.customerEmail,
        documentIds: new Set(),
        uncertainDocumentIds: new Set(),
        current: new Prisma.Decimal(0),
        bucket1: new Prisma.Decimal(0),
        bucket2: new Prisma.Decimal(0),
        bucket3: new Prisma.Decimal(0),
        bucket4: new Prisma.Decimal(0),
        outstandingBase: new Prisma.Decimal(0),
        lastPaymentDate: null,
        marks: { current: emptyMark(), bucket1: emptyMark(), bucket2: emptyMark(), bucket3: emptyMark(), bucket4: emptyMark(), outstandingBase: emptyMark() },
      }
      byCustomer.set(key, row)
    }
    // An uncertain document adds no amount, but what is owed on this row is then only approximate.
    const raw = uncertainSettled ? 0 : result.rawBalance
    addToMark(row.marks.outstandingBase, raw, result.bound)
    addToMark(totalMark, raw, result.bound)
    if (uncertainSettled) {
      row.documentIds.add(order.id)
      row.uncertainDocumentIds!.add(order.id)
      return
    }
    const dueDate = order.paymentDueAt ?? invoicedPeriodDate(order)
    const bucket = bucketAmount(ageDays(asOf, dueDate), outstanding, buckets)
    row.current = row.current.add(bucket.current)
    row.bucket1 = row.bucket1.add(bucket.bucket1)
    row.bucket2 = row.bucket2.add(bucket.bucket2)
    row.bucket3 = row.bucket3.add(bucket.bucket3)
    row.bucket4 = row.bucket4.add(bucket.bucket4)
    row.outstandingBase = row.outstandingBase.add(outstanding)
    addToMark(row.marks[agingBucket(ageDays(asOf, dueDate), buckets)], raw, result.bound)
    row.documentIds.add(order.id)
    const lastPayment = order.payments.filter((payment) => payment.refundId == null && payment.paidAt.getTime() < asOfExclusive.getTime()).sort((a, b) => b.paidAt.getTime() - a.paidAt.getTime())[0]
    if (lastPayment && (!row.lastPaymentDate || lastPayment.paidAt.getTime() > row.lastPaymentDate.getTime())) row.lastPaymentDate = lastPayment.paidAt
  }
  // By id value, not by a row cursor: a cursor on an order deleted meanwhile returns an empty page and would end the scan early.
  const raw = options.deps?.arScan?.readEveryOrder || !client.$queryRaw ? null : client as RawQueryClient
  let lastId: string | undefined
  for (;;) {
    const ids = raw ? await arAgingCandidateOrderIds(raw, { asOf: asOfInclusive, afterId: lastId ?? '', take: query.take }) : null
    if (ids && ids.length === 0) break
    const narrowed = ids ? { id: { in: ids } } : lastId ? { id: { gt: lastId } } : null
    const where = narrowed ? { AND: [query.where, narrowed] } : query.where
    const page = await client.salesOrder.findMany({ ...query, where }) as SalesOrderAgingRow[]
    for (const order of page) addOrder(order)
    // A narrowed page is as long as its id page allows: the cohort condition can shorten it, so the ids say whether there is more.
    if ((ids ?? page).length < query.take) break
    lastId = ids ? ids[ids.length - 1]! : page[page.length - 1]!.id
  }
  const rows = agingRowsFromAccumulators(byCustomer, baseCurrency)
  const outstandingBase = rows.reduce((total, row) => total.add(row.outstandingBase), new Prisma.Decimal(0))
  return report(rows, filters, window, generatedAt, {
    outstandingBase: markedMoneyString(outstandingBase, totalMark, baseCurrency),
    outstandingBound: totalMark.bound,
    creditBalanceBase: moneyString(creditBalanceBase, baseCurrency),
    bucket1Days: String(buckets[0]),
    bucket2Days: String(buckets[1]),
    bucket3Days: String(buckets[2]),
  }, [
    `AR aging is as of ${dateOnly(asOf)}. Outstanding balance is SalesOrder.totalBase minus non-refund payments and refund payments paid on or before that date and credits raised by it, all in base currency by one shared arithmetic (invoice less credits less receipts, an order held as paid counting as settled); due date is paymentDueAt, falling back to the invoice date: invoicedAt, else paidAt, else createdAt (shown as approximate).`,
    'Customer credit balances are excluded from aging buckets and surfaced in totals.creditBalanceBase.',
    `Bucket boundaries are configurable through bucket1Days/bucket2Days/bucket3Days and currently use ${buckets[0]}/${buckets[1]}/${buckets[2]} days.`,
    ...bucketResult.notices,
    ...approximateDateNoticeForCount(approximateDateOrders),
    ...(uncertainSettledOrders > 0 ? [`${uncertainSettledOrders} order${uncertainSettledOrders === 1 ? ' nets' : 's net'} to a zero balance only because a credit could not be placed (its value counted as 0), so something may still be owed; ${uncertainSettledOrders === 1 ? 'it is' : 'they are'} listed as uncertain documents with no aged amount rather than treated as settled.`] : []),
    ...(unplacedCreditOrders > 0 ? [`${unplacedCreditOrders} order${unplacedCreditOrders === 1 ? ' carries a credit' : 's carry credits'} whose basis or amount could not be established exactly; ${unplacedCreditOrders === 1 ? 'its' : 'their'} outstanding balance is an upper bound or only approximate. The figures including ${unplacedCreditOrders === 1 ? 'it are' : 'them are'} marked ≤ (at most) or ≈ (approximate).`] : []),
  ], options.paginate !== false)
}

export async function getApAgingReport(
  filters: FinanceAnalyticsFilters = {},
  options: { paginate?: boolean; deps?: FinanceAnalyticsDeps } = {},
): Promise<FinanceAnalyticsReport<AgingReportRow, ApAgingReportTotals>> {
  const client = clientFromDeps(options.deps)
  const generatedAt = nowFromDeps(options.deps)
  const baseCurrency = await baseCurrencyFromDeps(options.deps)
  const window = period(filters, generatedAt)
  const bucketResult = bucketConfig(filters)
  const buckets = bucketResult.buckets
  const asOf = window.dateTo
  const asOfExclusive = window.dateToExclusive
  const invoices = await client.purchaseInvoice.findMany({
    where: {
      invoiceDate: { lt: asOfExclusive },
      OR: [{ paidAt: null }, { paidAt: { gte: asOfExclusive } }],
    },
    select: {
      id: true,
      invoiceNumber: true,
      invoiceDate: true,
      dueDate: true,
      paidAt: true,
      totalForeign: true,
      totalBase: true,
      lines: { select: { totalForeign: true, taxRateValue: true, taxReverseCharge: true } },
      po: { select: { supplierId: true, currency: true, supplier: { select: { name: true, email: true } } } },
    },
    take: SOURCE_ROW_LIMIT + 1,
  }) as PurchaseInvoiceAgingRow[]
  assertSourceLimit(invoices.length, SOURCE_ROW_LIMIT, 'AP aging source rows')
  const bySupplier = new Map<string, {
    partyId: string | null
    partyName: string
    contact: string | null
    documentIds: Set<string>
    uncertainDocumentIds?: Set<string>
    current: Prisma.Decimal
    bucket1: Prisma.Decimal
    bucket2: Prisma.Decimal
    bucket3: Prisma.Decimal
    bucket4: Prisma.Decimal
    outstandingBase: Prisma.Decimal
    lastPaymentDate: Date | null
  }>()
  for (const invoice of invoices) {
    // What is owed to the supplier: the stored total less the VAT the bill accounts for itself on reverse-charge lines (o3d-hqvrp.399).
    const outstanding = invoice.lines?.length ? billNetPayableBase(invoice, invoice.po.currency) : toDecimal(invoice.totalBase)
    if (outstanding.lte(0)) continue
    const key = invoice.po.supplierId
    let row = bySupplier.get(key)
    if (!row) {
      row = {
        partyId: invoice.po.supplierId,
        partyName: invoice.po.supplier.name,
        contact: invoice.po.supplier.email,
        documentIds: new Set(),
        current: new Prisma.Decimal(0),
        bucket1: new Prisma.Decimal(0),
        bucket2: new Prisma.Decimal(0),
        bucket3: new Prisma.Decimal(0),
        bucket4: new Prisma.Decimal(0),
        outstandingBase: new Prisma.Decimal(0),
        lastPaymentDate: null,
      }
      bySupplier.set(key, row)
    }
    const dueDate = invoice.dueDate ?? invoice.invoiceDate
    const bucket = bucketAmount(ageDays(asOf, dueDate), outstanding, buckets)
    row.current = row.current.add(bucket.current)
    row.bucket1 = row.bucket1.add(bucket.bucket1)
    row.bucket2 = row.bucket2.add(bucket.bucket2)
    row.bucket3 = row.bucket3.add(bucket.bucket3)
    row.bucket4 = row.bucket4.add(bucket.bucket4)
    row.outstandingBase = row.outstandingBase.add(outstanding)
    row.documentIds.add(invoice.id)
  }
  const rows = agingRowsFromAccumulators(bySupplier, baseCurrency)
  const outstandingBase = rows.reduce((total, row) => total.add(row.outstandingBase), new Prisma.Decimal(0))
  return report(rows, filters, window, generatedAt, {
    outstandingBase: moneyString(outstandingBase, baseCurrency),
    bucket1Days: String(buckets[0]),
    bucket2Days: String(buckets[1]),
    bucket3Days: String(buckets[2]),
  }, [
    `AP aging is as of ${dateOnly(asOf)} and treats the bill's net payable (PurchaseInvoice.totalBase less the VAT a reverse-charge line accounts for itself) as fully outstanding until PurchaseInvoice.paidAt is set because the schema does not store partial supplier payments.`,
    `Bucket boundaries are configurable through bucket1Days/bucket2Days/bucket3Days and currently use ${buckets[0]}/${buckets[1]}/${buckets[2]} days.`,
    ...bucketResult.notices,
  ], options.paginate !== false)
}

type GrirGroupRow = {
  poId: string
  poLineId: string | null
  sourceType: string
  _sum: { baseDelta: DecimalInput | null; qtyDelta: DecimalInput | null }
  _min: { occurredAt: Date | null }
}

/**
 * THE OPEN GR/IR BALANCE BY SUPPLIER AND PURCHASE ORDER, from the GR/IR sub-ledger (lib/domain/accounting/grir-subledger-movement.ts), as of `dateTo`.
 *
 * Per order line the balance is the sum of its receipt, bill, bill-edit and return movements (credit-positive). A line with a positive balance is
 * RECEIVED NOT BILLED; a negative one is BILLED NOT RECEIVED. The two are summed separately across the lines (never netted against each other: a line
 * received and not billed does not cancel another line billed and not received), and the order's return-generated credit notes, which belong to no
 * line, sit in their own column. The price difference between bills and the order is shown beside the balance and is not part of it. The age is the
 * days from the oldest source event of any line or credit that still has a balance to the as-of date. `dateFrom` plays no part: a balance is cumulative.
 * Orders whose every figure is zero are not listed.
 */
/**
 * The GR/IR sub-ledger source types this report knows: the ones it sums into the balance, and the two variances it shows beside it. Literals (this module
 * does not import the sub-ledger writer); tests/accounting/purchase-event-fx-census.test.ts holds them equal to GRIR_BALANCE_SOURCE_TYPES and
 * GRIR_VARIANCE_SOURCE_TYPES in lib/domain/accounting/grir-subledger-movement.ts, so a new source type cannot be added without this report learning it.
 */
export const GRIR_REPORT_BALANCE_SOURCE_TYPES: readonly string[] = ['RECEIPT', 'BILL', 'BILL_UPDATE', 'SUPPLIER_RETURN', 'SUPPLIER_CREDIT_NOTE', 'OPENING_BALANCE', 'SHORT_WRITE_OFF', 'SHORT_REFUND_CREDIT']
export const GRIR_REPORT_VARIANCE_SOURCE_TYPES: readonly string[] = ['BILL_PRICE_VARIANCE', 'BILL_FX_VARIANCE']
const GRIR_REPORT_BALANCE_SET: ReadonlySet<string> = new Set(GRIR_REPORT_BALANCE_SOURCE_TYPES)

export async function getGrirReport(
  filters: FinanceAnalyticsFilters = {},
  options: { paginate?: boolean; deps?: FinanceAnalyticsDeps } = {},
): Promise<FinanceAnalyticsReport<GrirReportRow, GrirReportTotals>> {
  const client = clientFromDeps(options.deps)
  const generatedAt = nowFromDeps(options.deps)
  const baseCurrency = await baseCurrencyFromDeps(options.deps)
  const window = period(filters, generatedAt)
  const asOf = window.dateTo
  const movements = client.grirSubledgerMovement
  const orders = client.purchaseOrder
  if (!movements || !orders) throw new Error('GR/IR report: the client carries no GR/IR sub-ledger')
  const groups = await movements.groupBy({
    by: ['poId', 'poLineId', 'sourceType'],
    where: { journalDate: { lt: window.dateToExclusive } },
    _sum: { baseDelta: true, qtyDelta: true },
    _min: { occurredAt: true },
    orderBy: [{ poId: 'asc' }, { poLineId: 'asc' }, { sourceType: 'asc' }],
    take: SOURCE_ROW_LIMIT + 1,
  }) as GrirGroupRow[]
  assertSourceLimit(groups.length, SOURCE_ROW_LIMIT, 'GR/IR sub-ledger groups')

  type PoAccumulator = {
    lines: Map<string, { net: Prisma.Decimal; qty: Prisma.Decimal; oldest: Date | null }>
    credits: Prisma.Decimal
    /** Return-generated credit notes in total (informational: the per-line ones are already inside their line). */
    creditsShown: Prisma.Decimal
    creditOldest: Date | null
    variance: Prisma.Decimal
    fxVariance: Prisma.Decimal
  }
  const byPo = new Map<string, PoAccumulator>()
  const older = (a: Date | null, b: Date | null): Date | null => (a === null ? b : b === null ? a : (b.getTime() < a.getTime() ? b : a))
  for (const group of groups) {
    let po = byPo.get(group.poId)
    if (!po) {
      po = { lines: new Map(), credits: new Prisma.Decimal(0), creditsShown: new Prisma.Decimal(0), creditOldest: null, variance: new Prisma.Decimal(0), fxVariance: new Prisma.Decimal(0) }
      byPo.set(group.poId, po)
    }
    const base = toDecimal(group._sum.baseDelta)
    // EXHAUSTIVE over the sub-ledger's source types (GRIR_REPORT_*_SOURCE_TYPES above): the two variances are
    // outside the balance, every other known type is a balance movement, and a type this report does not know is refused rather than summed.
    if (group.sourceType === 'BILL_PRICE_VARIANCE') {
      po.variance = po.variance.add(base)
      continue
    }
    if (group.sourceType === 'BILL_FX_VARIANCE') {
      po.fxVariance = po.fxVariance.add(base)
      continue
    }
    if (!GRIR_REPORT_BALANCE_SET.has(group.sourceType)) {
      throw new Error(`GR/IR report: the sub-ledger holds a movement of source type ${JSON.stringify(group.sourceType)}, which this report does not know; nothing is reported rather than a wrong balance`)
    }
    if (group.sourceType === 'SUPPLIER_CREDIT_NOTE' || group.sourceType === 'SHORT_REFUND_CREDIT') po.creditsShown = po.creditsShown.add(base)
    if (group.poLineId === null) {
      po.credits = po.credits.add(base)
      po.creditOldest = older(po.creditOldest, group._min.occurredAt)
      continue
    }
    const line = po.lines.get(group.poLineId) ?? { net: new Prisma.Decimal(0), qty: new Prisma.Decimal(0), oldest: null }
    line.net = line.net.add(base)
    line.qty = line.qty.add(toDecimal(group._sum.qtyDelta))
    line.oldest = older(line.oldest, group._min.occurredAt)
    po.lines.set(group.poLineId, line)
  }

  const poIds = [...byPo.keys()]
  const poRows = poIds.length === 0 ? [] : await orders.findMany({
    where: { id: { in: poIds } },
    select: { id: true, reference: true, status: true, supplierId: true, supplier: { select: { name: true } } },
  }) as Array<{ id: string; reference: string; status: string; supplierId: string; supplier: { name: string } }>
  const poById = new Map(poRows.map((row) => [row.id, row]))

  const zero = new Prisma.Decimal(0)
  const rows: GrirReportRow[] = []
  for (const [poId, acc] of byPo) {
    let receivedNotBilled = zero
    let receivedNotBilledQty = zero
    let billedNotReceived = zero
    let billedNotReceivedQty = zero
    let oldest: Date | null = null
    for (const line of acc.lines.values()) {
      if (line.net.gt(0)) { receivedNotBilled = receivedNotBilled.add(line.net); receivedNotBilledQty = receivedNotBilledQty.add(line.qty) }
      else if (line.net.lt(0)) { billedNotReceived = billedNotReceived.add(line.net.neg()); billedNotReceivedQty = billedNotReceivedQty.add(line.qty.neg()) }
      if (!line.net.isZero()) oldest = older(oldest, line.oldest)
    }
    if (!acc.credits.isZero()) oldest = older(oldest, acc.creditOldest)
    const net = receivedNotBilled.sub(billedNotReceived).add(acc.credits)
    if (receivedNotBilled.isZero() && billedNotReceived.isZero() && acc.credits.isZero()) continue
    const po = poById.get(poId)
    rows.push({
      supplierId: po?.supplierId ?? '',
      supplierName: po?.supplier.name ?? '(order not found)',
      poId,
      poReference: po?.reference ?? poId,
      poStatus: po?.status ?? '',
      receivedNotBilledBase: moneyString(receivedNotBilled, baseCurrency),
      receivedNotBilledQty: qtyString(receivedNotBilledQty),
      billedNotReceivedBase: moneyString(billedNotReceived, baseCurrency),
      billedNotReceivedQty: qtyString(billedNotReceivedQty),
      creditNotesBase: moneyString(acc.creditsShown, baseCurrency),
      netBase: moneyString(net, baseCurrency),
      priceVarianceBase: moneyString(acc.variance, baseCurrency),
      fxVarianceBase: moneyString(acc.fxVariance, baseCurrency),
      oldestOpenDate: oldest ? dateOnly(oldest) : null,
      ageDays: oldest ? Math.max(0, ageDays(asOf, oldest)) : 0,
    })
  }
  rows.sort((a, b) => a.supplierName.localeCompare(b.supplierName) || a.poReference.localeCompare(b.poReference))
  const sum = (pick: (row: GrirReportRow) => string) => rows.reduce((total, row) => total.add(pick(row)), zero)
  return report(rows, filters, window, generatedAt, {
    receivedNotBilledBase: moneyString(sum((row) => row.receivedNotBilledBase), baseCurrency),
    billedNotReceivedBase: moneyString(sum((row) => row.billedNotReceivedBase), baseCurrency),
    creditNotesBase: moneyString(sum((row) => row.creditNotesBase), baseCurrency),
    netBase: moneyString(sum((row) => row.netBase), baseCurrency),
    priceVarianceBase: moneyString(sum((row) => row.priceVarianceBase), baseCurrency),
    fxVarianceBase: moneyString(sum((row) => row.fxVarianceBase), baseCurrency),
    orderCount: String(rows.length),
  }, [
    `The GR/IR balance is as of ${dateOnly(asOf)} (cumulative: the start date plays no part). It holds the GOODS value at the purchase-order valuation; freight and landed cost stay on the Stock in Transit path and are not in it.`,
    'Received not billed and billed not received are summed per order line and never netted against each other. The credit notes column is the return-generated supplier credits at the order valuation; they are already inside the lines they clear and are shown for information.',
    'The price difference column is the bills\' charge less the order valuation of the billed goods. It stays on Stock in Transit as before and is not part of the GR/IR balance.',
    'The age is the days from the oldest source event on a line (or credit) that still has a balance.',
  ], options.paginate !== false)
}

export async function getCurrencySummaryReport(
  filters: FinanceAnalyticsFilters = {},
  options: { paginate?: boolean; deps?: FinanceAnalyticsDeps } = {},
): Promise<FinanceAnalyticsReport<CurrencySummaryReportRow, CurrencySummaryReportTotals>> {
  const client = clientFromDeps(options.deps)
  const generatedAt = nowFromDeps(options.deps)
  const baseCurrency = await baseCurrencyFromDeps(options.deps)
  const window = period(filters, generatedAt)
  const [salesOrders, purchaseInvoices] = await Promise.all([
    client.salesOrder.findMany({
      where: {
        // Dated by invoicedPeriodDate: invoicedAt, else the order date for Xeroom-era orders.
        // No `archived` condition: archiving only hides orders from operational lists (see INVOICED_ORDER_WHERE).
        ...invoicedInPeriodWhere({ gte: window.dateFrom, lt: window.dateToExclusive }),
      },
      select: {
        id: true,
        currency: true,
        totalForeign: true,
        totalBase: true,
        invoicedAt: true,
        paidAt: true,
        paymentRemovals: { select: { kind: true, amountForeign: true, createdAt: true } },
        paidEvents: PAID_EVENTS_SELECT,
        payments: { select: { amount: true, currency: true, paidAt: true, refundId: true, settlementRateToBase: true } },
        refunds: { where: { deletedAt: null, refundedAt: { lt: window.dateToExclusive } }, select: { ...REFUND_TURNOVER_SELECT.select, refundedAt: true } },
      },
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<SalesOrderCurrencyRow[]>,
    client.purchaseInvoice.findMany({
      where: {
        invoiceDate: { gte: window.dateFrom, lt: window.dateToExclusive },
      },
      select: {
        id: true,
        paidAt: true,
        totalForeign: true,
        totalBase: true,
        po: { select: { currency: true } },
      },
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<PurchaseInvoiceCurrencyRow[]>,
  ])
  assertSourceLimit(Math.max(salesOrders.length, purchaseInvoices.length), SOURCE_ROW_LIMIT, 'Currency summary source rows')

  const rowsByCurrency = new Map<string, {
    currency: string
    salesDocumentIds: Set<string>
    salesForeign: Prisma.Decimal
    salesBase: Prisma.Decimal
    arOutstandingForeign: Prisma.Decimal
    arOutstandingBase: Prisma.Decimal
    arForeignMark: ReceivableMark
    arBaseMark: ReceivableMark
    purchaseDocumentIds: Set<string>
    purchasesForeign: Prisma.Decimal
    purchasesBase: Prisma.Decimal
    apOutstandingForeign: Prisma.Decimal
    apOutstandingBase: Prisma.Decimal
  }>()

  const getRow = (currency: string) => {
    const normalized = currency.trim().toUpperCase() || baseCurrency
    let row = rowsByCurrency.get(normalized)
    if (!row) {
      row = {
        currency: normalized,
        salesDocumentIds: new Set(),
        salesForeign: new Prisma.Decimal(0),
        salesBase: new Prisma.Decimal(0),
        arOutstandingForeign: new Prisma.Decimal(0),
        arOutstandingBase: new Prisma.Decimal(0),
        arForeignMark: emptyMark(),
        arBaseMark: emptyMark(),
        purchaseDocumentIds: new Set(),
        purchasesForeign: new Prisma.Decimal(0),
        purchasesBase: new Prisma.Decimal(0),
        apOutstandingForeign: new Prisma.Decimal(0),
        apOutstandingBase: new Prisma.Decimal(0),
      }
      rowsByCurrency.set(normalized, row)
    }
    return row
  }

  let boundedOrders = 0
  for (const order of salesOrders) {
    const row = getRow(order.currency)
    row.salesDocumentIds.add(order.id)
    const totalForeign = toDecimal(order.totalForeign)
    const totalBase = toDecimal(order.totalBase)
    row.salesForeign = row.salesForeign.add(totalForeign)
    row.salesBase = row.salesBase.add(totalBase)
    // Receivable at the end of the window, by the ONE arithmetic every receivables screen uses (receivable-balance.ts).
    // The base figure is that balance. The foreign figure is derived from it with one stated rule: the base
    // balance times the order's booked foreign/base ratio (totalForeign / totalBase).
    const result = receivableBalance(order, new Date(window.dateToExclusive.getTime() - 1))
    if (result.status === 'outstanding') {
      const balance = toDecimal(result.balance)
      row.arOutstandingBase = row.arOutstandingBase.add(balance)
      if (result.bound !== 'exact') boundedOrders += 1
      const toForeign = (base: Prisma.Decimal) => totalBase.gt(0) ? base.mul(totalForeign).div(totalBase) : new Prisma.Decimal(0)
      row.arOutstandingForeign = row.arOutstandingForeign.add(toForeign(balance))
      addToMark(row.arBaseMark, result.rawBalance, result.bound)
      addToMark(row.arForeignMark, toForeign(toDecimal(result.rawBalance)), result.bound)
    }
  }

  for (const invoice of purchaseInvoices) {
    const row = getRow(invoice.po.currency)
    row.purchaseDocumentIds.add(invoice.id)
    const totalForeign = toDecimal(invoice.totalForeign)
    const totalBase = toDecimal(invoice.totalBase)
    row.purchasesForeign = row.purchasesForeign.add(totalForeign)
    row.purchasesBase = row.purchasesBase.add(totalBase)
    if (!invoice.paidAt) {
      row.apOutstandingForeign = row.apOutstandingForeign.add(totalForeign)
      row.apOutstandingBase = row.apOutstandingBase.add(totalBase)
    }
  }

  const rows = [...rowsByCurrency.values()].map<CurrencySummaryReportRow>((row) => ({
    currency: row.currency,
    salesDocumentCount: row.salesDocumentIds.size,
    salesForeign: moneyString(row.salesForeign, row.currency),
    salesBase: moneyString(row.salesBase, baseCurrency),
    arOutstandingForeign: markedMoneyString(row.arOutstandingForeign, row.arForeignMark, row.currency),
    arOutstandingBase: markedMoneyString(row.arOutstandingBase, row.arBaseMark, baseCurrency),
    arOutstandingBound: row.arBaseMark.bound,
    purchaseDocumentCount: row.purchaseDocumentIds.size,
    purchasesForeign: moneyString(row.purchasesForeign, row.currency),
    purchasesBase: moneyString(row.purchasesBase, baseCurrency),
    apOutstandingForeign: moneyString(row.apOutstandingForeign, row.currency),
    apOutstandingBase: moneyString(row.apOutstandingBase, baseCurrency),
  })).sort((a, b) => a.currency.localeCompare(b.currency))

  const totals = rows.reduce((total, row) => ({
    salesBase: total.salesBase.add(row.salesBase),
    arOutstandingBase: total.arOutstandingBase.add(row.arOutstandingBase),
    purchasesBase: total.purchasesBase.add(row.purchasesBase),
    apOutstandingBase: total.apOutstandingBase.add(row.apOutstandingBase),
  }), {
    salesBase: new Prisma.Decimal(0),
    arOutstandingBase: new Prisma.Decimal(0),
    purchasesBase: new Prisma.Decimal(0),
    apOutstandingBase: new Prisma.Decimal(0),
  })

  const arTotalMark = emptyMark()
  for (const row of rowsByCurrency.values()) addToMark(arTotalMark, row.arBaseMark.raw, row.arBaseMark.bound)

  return report(rows, filters, window, generatedAt, {
    salesBase: moneyString(totals.salesBase, baseCurrency),
    arOutstandingBase: markedMoneyString(totals.arOutstandingBase, arTotalMark, baseCurrency),
    purchasesBase: moneyString(totals.purchasesBase, baseCurrency),
    apOutstandingBase: moneyString(totals.apOutstandingBase, baseCurrency),
    arOutstandingBound: arTotalMark.bound,
  }, [
    'Currency summary groups invoiced sales orders and purchase invoices by their document currency, preserving foreign-currency totals alongside base equivalents.',
    'AR outstanding is estimated per sales order from same-currency non-refund payments; AP outstanding is full invoice value until PurchaseInvoice.paidAt because supplier partial payments are not modelled.',
    ...approximateDateNotice(salesOrders as Array<{ invoicedAt?: Date | null; paidAt?: Date | null }>),
    ...(boundedOrders > 0 ? [`${boundedOrders} receivable${boundedOrders === 1 ? '' : 's'} in AR carr${boundedOrders === 1 ? 'ies a credit' : 'y credits'} that could not be placed exactly or a payment that could not be converted; the AR figures including ${boundedOrders === 1 ? 'it are' : 'them are'} marked ≤ (at most) or ≈ (approximate).`] : []),
  ], options.paginate !== false)
}

/** A notice when some invoiced orders are dated by their order date because no invoice or paid date is stored. */
function approximateDateNotice(orders: Array<{ invoicedAt?: Date | null; paidAt?: Date | null }>): string[] {
  return approximateDateNoticeForCount(orders.filter(invoicedPeriodDateIsApproximate).length)
}

function approximateDateNoticeForCount(count: number): string[] {
  return count === 0 ? [] : [`${count} invoiced order${count === 1 ? ' is' : 's are'} dated by the order date because no invoice date or paid date is stored for ${count === 1 ? 'it' : 'them'}; the period they fall in is approximate.`]
}

async function loadFxRegime(client: FinanceAnalyticsClient): Promise<FxSourceRegime> {
  // Same rule as every other lookup (fx-lookup.ts): under the Aelia source only Aelia rows and manual overrides are eligible at or after the cutover.
  return client.setting ? getFxSourceRegime({ setting: client.setting as never }) : null
}

async function loadFxRates(client: FinanceAnalyticsClient, baseCurrency: string, window: { dateToExclusive: Date }): Promise<FxRateRow[]> {
  return client.fxRate.findMany({
    // Strictly before the window's exclusive end: every lookup below is `asOf` a payment/invoice instant inside the
    // window, so a row at or after that end can never be the latest on or before one. Over the cap is a refusal
    // (assertSourceLimit), never a silently truncated history.
    where: { fromCurrency: baseCurrency, fetchedAt: { lt: window.dateToExclusive } },
    select: { fromCurrency: true, toCurrency: true, rate: true, fetchedAt: true, source: true, manualOverride: true, seq: true },
    orderBy: [{ fetchedAt: 'desc' }, { seq: 'desc' }],
    take: SOURCE_ROW_LIMIT + 1,
  }) as Promise<FxRateRow[]>
}

export async function getFxGainLossReport(
  filters: FinanceAnalyticsFilters = {},
  options: { paginate?: boolean; deps?: FinanceAnalyticsDeps } = {},
): Promise<FinanceAnalyticsReport<FxGainLossReportRow, FxGainLossReportTotals>> {
  const client = clientFromDeps(options.deps)
  const generatedAt = nowFromDeps(options.deps)
  const window = period(filters, generatedAt)
  const baseCurrency = await baseCurrencyFromDeps(options.deps)
  const settings = options.deps?.accountingSettings ? await options.deps.accountingSettings() : await getAccountingSettings()
  const [payments, purchaseInvoices, fxRates, fxRegime] = await Promise.all([
    client.payment.findMany({
      where: {
        refundId: null,
        currency: { not: baseCurrency },
        paidAt: { gte: window.dateFrom, lt: window.dateToExclusive },
      },
      select: {
        id: true,
        amount: true,
        currency: true,
        paidAt: true,
        paidAtExplicitInstant: true,
        refundId: true,
        order: {
          select: {
            id: true,
            orderNumber: true,
            invoiceNumber: true,
            currency: true,
            fxRateToBase: true,
            totalForeign: true,
            totalBase: true,
            customerName: true,
            customerEmail: true,
          },
        },
      },
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<SalesPaymentFxRow[]>,
    client.purchaseInvoice.findMany({
      where: {
        paidAt: { gte: window.dateFrom, lt: window.dateToExclusive },
        po: { currency: { not: baseCurrency } },
      },
      select: {
        id: true,
        invoiceNumber: true,
        invoiceDate: true,
        paidAt: true,
        paidAtExplicitInstant: true,
        totalForeign: true,
        totalBase: true,
        fxRateToBase: true,
        lines: { select: { totalForeign: true, taxRateValue: true, taxReverseCharge: true } },
        po: { select: { reference: true, currency: true, supplier: { select: { name: true } } } },
      },
      take: SOURCE_ROW_LIMIT + 1,
    }) as Promise<PurchaseInvoiceFxRow[]>,
    loadFxRates(client, baseCurrency, window),
    loadFxRegime(client),
  ])
  assertSourceLimit(Math.max(payments.length, purchaseInvoices.length, fxRates.length), SOURCE_ROW_LIMIT, 'FX gain/loss source rows')

  const rows: FxGainLossReportRow[] = []
  for (const payment of payments) {
    const settlement = settlementRateToBase(fxRates, baseCurrency, payment.currency, payment.paidAt, fxRegime, payment.paidAtExplicitInstant)
    const paymentForeign = toDecimal(payment.amount).abs()
    const orderTotalForeign = toDecimal(payment.order.totalForeign)
    if (settlement.rate === null) {
      rows.push({
        side: 'receivable',
        settlementId: payment.id,
        documentId: payment.order.id,
        reference: payment.order.invoiceNumber ?? payment.order.orderNumber ?? payment.order.id,
        partyName: payment.order.customerName ?? payment.order.customerEmail ?? 'Unknown customer',
        currency: payment.currency,
        paidAt: payment.paidAt.toISOString(),
        paidDate: businessDateYmd(payment.paidAt),
        amountForeign: qtyString(paymentForeign),
        bookedRateToBase: qtyString(payment.order.fxRateToBase),
        settlementRateToBase: '',
        bookedBase: '',
        settlementBase: '',
        gainLossBase: '',
        outcome: 'not_computable',
        notComputableReason: settlement.reason,
        controlAccount: settings.accountsReceivableAccount,
        fxGainLossAccount: settings.realisedFxGainLossAccount,
      })
      continue
    }
    const settlementRate = settlement.rate
    const result = computeRealisedFx({
      side: 'receivable',
      amountForeign: paymentForeign.toNumber(),
      bookedRateToBase: toDecimal(payment.order.fxRateToBase).toNumber(),
      settlementRateToBase: settlementRate.toNumber(),
      // Booked base for this payment = the order's stored base prorated by this
      // payment's share of the order's foreign total (cogs-audit scjz.55).
      bookedBase: orderTotalForeign.gt(0)
        ? multiplyMoney(payment.order.totalBase, paymentForeign).div(orderTotalForeign).toNumber()
        : undefined,
    })
    rows.push({
      side: 'receivable',
      settlementId: payment.id,
      documentId: payment.order.id,
      reference: payment.order.invoiceNumber ?? payment.order.orderNumber ?? payment.order.id,
      partyName: payment.order.customerName ?? payment.order.customerEmail ?? 'Unknown customer',
      currency: payment.currency,
      paidAt: payment.paidAt.toISOString(),
      paidDate: businessDateYmd(payment.paidAt),
      amountForeign: qtyString(toDecimal(payment.amount).abs()),
      bookedRateToBase: qtyString(payment.order.fxRateToBase),
      settlementRateToBase: qtyString(settlementRate),
      bookedBase: moneyString(result.bookedBase, baseCurrency),
      settlementBase: moneyString(result.settlementBase, baseCurrency),
      gainLossBase: moneyString(result.gainLossBase, baseCurrency),
      outcome: result.outcome,
      notComputableReason: null,
      controlAccount: settings.accountsReceivableAccount,
      fxGainLossAccount: settings.realisedFxGainLossAccount,
    })
  }
  for (const invoice of purchaseInvoices) {
    if (!invoice.paidAt) continue
    // The payment IMS registers is the NET payable, so the realised FX is measured on it, not on the stored total that includes self-accounted reverse-charge VAT (o3d-hqvrp.399).
    const netForeign = invoice.lines?.length ? billNetPayableForeign(invoice, invoice.po.currency) : toDecimal(invoice.totalForeign)
    const netBase = invoice.lines?.length ? billNetPayableBase(invoice, invoice.po.currency) : toDecimal(invoice.totalBase)
    const settlement = settlementRateToBase(fxRates, baseCurrency, invoice.po.currency, invoice.paidAt, fxRegime, invoice.paidAtExplicitInstant)
    if (settlement.rate === null) {
      rows.push({
        side: 'payable',
        settlementId: invoice.id,
        documentId: invoice.id,
        reference: invoice.invoiceNumber ?? invoice.po.reference,
        partyName: invoice.po.supplier.name,
        currency: invoice.po.currency,
        paidAt: invoice.paidAt.toISOString(),
        paidDate: businessDateYmd(invoice.paidAt),
        amountForeign: qtyString(netForeign.abs()),
        bookedRateToBase: qtyString(invoice.fxRateToBase),
        settlementRateToBase: '',
        bookedBase: '',
        settlementBase: '',
        gainLossBase: '',
        outcome: 'not_computable',
        notComputableReason: settlement.reason,
        controlAccount: settings.accountsPayableAccount,
        fxGainLossAccount: settings.realisedFxGainLossAccount,
      })
      continue
    }
    const settlementRate = settlement.rate
    const result = computeRealisedFx({
      side: 'payable',
      amountForeign: netForeign.abs().toNumber(),
      bookedRateToBase: toDecimal(invoice.fxRateToBase).toNumber(),
      settlementRateToBase: settlementRate.toNumber(),
      // The whole bill settles here, so the booked base is the stored totalBase
      // (cogs-audit scjz.55).
      bookedBase: netBase.toNumber(),
    })
    rows.push({
      side: 'payable',
      settlementId: invoice.id,
      documentId: invoice.id,
      reference: invoice.invoiceNumber ?? invoice.po.reference,
      partyName: invoice.po.supplier.name,
      currency: invoice.po.currency,
      paidAt: invoice.paidAt.toISOString(),
      paidDate: businessDateYmd(invoice.paidAt),
      amountForeign: qtyString(netForeign.abs()),
      bookedRateToBase: qtyString(invoice.fxRateToBase),
      settlementRateToBase: qtyString(settlementRate),
      bookedBase: moneyString(result.bookedBase, baseCurrency),
      settlementBase: moneyString(result.settlementBase, baseCurrency),
      gainLossBase: moneyString(result.gainLossBase, baseCurrency),
      outcome: result.outcome,
      notComputableReason: null,
      controlAccount: settings.accountsPayableAccount,
      fxGainLossAccount: settings.realisedFxGainLossAccount,
    })
  }
  rows.sort((a, b) => a.paidAt.localeCompare(b.paidAt) || a.reference.localeCompare(b.reference))
  const totals = rows.reduce((total, row) => {
    if (row.outcome === 'not_computable') return total
    const value = toDecimal(row.gainLossBase)
    return {
      gainLossBase: total.gainLossBase.add(value),
      gainsBase: total.gainsBase.add(value.gt(0) ? value : 0),
      lossesBase: total.lossesBase.add(value.lt(0) ? value.abs() : 0),
    }
  }, { gainLossBase: new Prisma.Decimal(0), gainsBase: new Prisma.Decimal(0), lossesBase: new Prisma.Decimal(0) })
  return report(rows, filters, window, generatedAt, {
    gainLossBase: moneyString(totals.gainLossBase, baseCurrency),
    gainsBase: moneyString(totals.gainsBase, baseCurrency),
    lossesBase: moneyString(totals.lossesBase, baseCurrency),
    rowCount: String(rows.length),
    unconvertedCount: String(rows.filter((row) => row.outcome === 'not_computable').length),
  }, [
    `FX gain/loss uses IMS FxRate semantics where rate means 1 ${baseCurrency} = foreign currency; base value is foreign amount divided by the rate, the same arithmetic as computeRealisedFx. This report is information only: IMS posts no FX journal, and Xero books realised currency gains itself at the settlement rate IMS sends on each payment, and revalues open foreign balances in its own reports.`,
    'Receivable FX rows are one row per Payment.id so partial settlements keep their own paidAt settlement rate; purchase-invoice rows remain one row per paid invoice because supplier partial payments are not modelled.',
    'Base-currency settlements are excluded from FX rows because they have no FX exposure; rowCount is therefore foreign-currency settlement count, not total settlement count.',
    'Settlement rate is the latest FxRate row on or before the end of the paidAt day (an instant when paidAt carries a time). When no settlement rate exists the row is listed as NOT COMPUTABLE with the reason, shows no rate or gain/loss, and is excluded from the totals: it is never valued at the document booking rate or at 1. Add the rate in Settings -> Currencies to include it.',
    `Rows surface the configured realised FX account (${settings.realisedFxGainLossAccount || 'not configured'}) plus the AR/AP control account, for reference only (no journal is posted to either).`,
  ], options.paginate !== false)
}
