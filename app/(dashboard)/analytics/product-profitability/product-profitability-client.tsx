'use client'

import { useState, useMemo, useEffect } from 'react'
import { Target, ArrowUp, ArrowDown, TrendingUp, TrendingDown, Minus, Download, Settings2, ChevronLeft, ChevronRight } from 'lucide-react'
import { useSavedColumns } from '@/lib/react/use-saved-columns'
import { SAVED_COLUMNS_KEYS, parseColumnList } from '@/lib/ui/saved-columns'
import { Button } from '@/components/ui/button'
import { StatPageHeader, StatEmptyState } from '../_components/stat-page-header'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { ProductLink } from '@/components/inventory/product-link'
import { statusSpec } from '@/lib/ui/status'
import { useBaseCurrency } from '@/components/providers/base-currency-provider'
import { formatMoney, formatMoneyDecimalString } from '@/lib/utils'
import { roundDecimalString, sumDecimalStrings } from '@/lib/domain/sales/decimal-string'
import { historicalOrdersNote } from '@/lib/analytics/historical-orders'
import { unattributedRefundNote } from '@/lib/analytics/unattributed-refund-note'
import { estimatedCostNote } from '@/lib/analytics/unshipped-cost-note'
import type { ProfitabilityFyFigures, ProfitabilityRow, ProfitabilitySummary } from '@/app/actions/product-profitability'
import { buildGuardedCsv } from '@/lib/csv-escape'
import {
  boundSuffix,
  classifyLinearFigureBound,
  linearFigureBoundWidth,
  roundBoundedAmountForDisplay,
  sumLinearFigureBounds,
  type DerivedFigureBound,
  type LinearFigureBoundInterval,
} from '@/lib/domain/sales/derived-figure-bound'
import { ProductIdentity } from '@/components/inventory/product-identity'

type Props = {
  /** This browser's saved column choice, read from its cookie by the page. */
  savedColumns?: string | null
  data: { rows: ProfitabilityRow[]; summary: ProfitabilitySummary }
}

type Band = 'all' | 'within' | 'above' | 'below' | 'no-data'
type SortDir = 'asc' | 'desc'

const lifecycleLabel = (status: string) => statusSpec('productLifecycle', status).label

const LIFECYCLE_OPTIONS = (['ACTIVE', 'DRAFT', 'EOL', 'ARCHIVED', 'COMPONENT'] as const)
  .map((value) => ({ value, label: lifecycleLabel(value) }))

const PAGE_SIZE = 50

// ---------------------------------------------------------------------------
// What a bounded figure on this page is allowed to say (o3d-la3n)
// ---------------------------------------------------------------------------

/**
 * EVERY RELATION ON THIS PAGE IS CLASSIFIED FROM A PRODUCER-ISSUED INTERVAL, AND FROM NOTHING ELSE.
 *
 * Until o3d-la3n the fourteen marked figures here — four table cells, four footers, four colour
 * rules, the summary cards and the CSV's two bound columns — each derived their own mark, twelve of
 * them from `…RefundBasisComplete` and two from a classifier over
 * `refundsGrossBasis + refundsUnknownBasis`. Both derivations print `≤` for a product credited
 * +£120 and −£120 on the gross basis: the boolean cannot say anything else, and the signed sum is
 * zero, which is not negative. The true figure in that case can sit £120 ABOVE the published one.
 *
 * Round 2 went further and removed the ingredients. `ProfitabilityRow` no longer carries a
 * completeness boolean at all, and every bounded amount arrives paired with the INTERVAL its truth
 * occupies. A filtered subtotal adds those intervals (`sumLinearFigureBounds`) and classifies the
 * result once, here, at the point of display — because the endpoints are what add, and because the
 * disclosure line under each card quotes a WIDTH that a fold over verdicts has already thrown away.
 * See `derived-figure-bound.ts`, which states both arguments and corrects the one round 2 gave.
 */
const UPPER_TITLE = 'Upper bound: some of this product\u2019s refunds in this FY are on the gross basis or have no proven basis, so they are not subtracted here'
const UPPER_TITLE_SUMMARY = 'Upper bound: refunds on the gross basis or with no proven basis are not subtracted here'
const LOWER_TITLE = 'Lower bound: the credit this product\u2019s FY figures could not subtract is NEGATIVE throughout \u2014 a reversal, not a refund \u2014 so placing it could only RAISE this figure. The published number is a floor, never a ceiling.'
const LOWER_TITLE_SUMMARY = 'Lower bound: the credit these totals could not subtract is NEGATIVE throughout, so placing it could only RAISE them. The published number is a floor, never a ceiling.'
const INDETERMINATE_TITLE = 'Direction not established: this product\u2019s unsubtracted credit runs both ways, so the true figure may be either side of this one. The figure is shown; the relation is not claimed.'
const INDETERMINATE_TITLE_SUMMARY = 'Direction not established: the credit these totals could not subtract runs both ways, so the true figure may be either side of this one. The figure is shown; the relation is not claimed.'

function boundTitle(bound: DerivedFigureBound, summary = false): string | undefined {
  if (bound === 'exact') return undefined
  if (bound === 'indeterminate') return summary ? INDETERMINATE_TITLE_SUMMARY : INDETERMINATE_TITLE
  if (bound === 'lower') return summary ? LOWER_TITLE_SUMMARY : LOWER_TITLE
  return summary ? UPPER_TITLE_SUMMARY : UPPER_TITLE
}

/** The bound colour replaces any colouring that would read as a profit/loss verdict. */
function boundTone(bound: DerivedFigureBound): string {
  return bound === 'exact' ? '' : 'text-orange-600'
}

const GROSS_BUCKET_TITLE = "Refund value recorded on the GROSS basis \u2014 not comparable with this row's ex-VAT revenue, so it is excluded from it. A SIGNED total: opposite entries cancel here, which is why the relation beside the revenue is not derived from this column."
const UNKNOWN_BUCKET_TITLE = 'Refund value whose basis was never proved \u2014 excluded from revenue rather than guessed at. A SIGNED total, like the gross-basis column beside it.'

/** Quantities are basis-independent and carry no relation; they round to the nearest hundredth. */
function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/** What this page prints where it declines to print an amount. Never a substitute for a RELATION. */
const NO_AMOUNT = '—'

type MarkedFigure = {
  bound: DerivedFigureBound
  /**
   * What the cell says: the amount rounded IN THE DIRECTION ITS RELATION ALLOWS — or whatever the
   * caller chose to print in its place — with the mark appended AFTER it, unconditionally.
   */
  text: string
  tone: string
  title: string | undefined
}

/**
 * THE ONE PLACE A NUMBER ON THIS PAGE BECOMES A CLAIM.
 *
 * Classify, then round in the direction the classification allows, then mark. Rounding last and
 * rounding directionally are both load-bearing: a filtered subtotal of raw £0.024 displayed as the
 * nearest cent is £0.02, and "at most £0.02" is false of a truth that may be £0.024 (o3d-l4zz).
 *
 * THE MARK IS A FACT ABOUT THE INTERVAL, NOT ABOUT THE AMOUNT (o3d-la3n r3). Nothing about the
 * amount's VALUE may suppress it: a row whose revenue and profit are both exactly zero — £100 of
 * sales, a £100 net-basis refund, no COGS, and a negative gross-basis reversal beside them — still
 * carries a `lower` interval, and `£0.00 ≥` and a bare `—` say opposite things to a reader. Round 2
 * composed the amount and the mark into ONE string and let the caller decide whether to print it,
 * which dropped the relation at two table cells for every non-positive amount.
 *
 * So `renderAmount` is the ONLY thing a caller may vary, and the mark is concatenated after it
 * HERE — below any branch a caller can reach. A caller that wants to hide the figure returns
 * `NO_AMOUNT` from its renderer and still gets `— ≥`; it has no way to obtain the mark separately
 * and no way to obtain the amount without it. Handing back a struct of parts for the caller to
 * reassemble would put the concatenation back on the caller's side of the branch, which is exactly
 * what regressed.
 */
/** `roundBoundedAmountForDisplay` over an exact decimal string: upper rounds UP, lower DOWN, the rest to nearest. */
function roundBoundedAmountExact(amountExact: string, bound: ReturnType<typeof classifyLinearFigureBound>): string {
  return roundDecimalString(amountExact, bound === 'upper' ? 'ceil' : bound === 'lower' ? 'floor' : 'nearest')
}

function markFigure(
  amountExact: string,
  interval: LinearFigureBoundInterval,
  renderAmount: (value: string) => string,
  summary = false,
): MarkedFigure {
  const bound = classifyLinearFigureBound(interval)
  return {
    bound,
    // o3d-0868: the amount is an EXACT decimal string end to end — summed, rounded in the bound's direction and
    // printed without ever being a Number, because above 2^53 a double cannot hold the cent being rounded to.
    text: `${renderAmount(roundBoundedAmountExact(amountExact, bound))}${boundSuffix(bound)}`,
    tone: boundTone(bound),
    title: boundTitle(bound, summary),
  }
}

// ---------------------------------------------------------------------------
// Column definitions
// ---------------------------------------------------------------------------

type ColKey = 'sku' | 'name' | 'type' | 'lifecycleStatus' | 'totalStock'
  | 'salesPrice' | 'salePrice' | 'latestCogs' | 'unitMarginPct'
  | 'currentFyRevenue' | 'currentFyRefundsGrossBasis' | 'currentFyRefundsUnknownBasis' | 'currentFyCogs' | 'currentFyProfit' | 'currentFyQtySold'
  | 'previousFyRevenue' | 'previousFyRefundsGrossBasis' | 'previousFyRefundsUnknownBasis' | 'previousFyCogs' | 'previousFyProfit' | 'previousFyQtySold'

type ColDef = { key: ColKey; label: string; shortLabel?: string; align?: 'right'; group?: string }

const ALL_COLUMNS: ColDef[] = [
  { key: 'name', label: 'Product' },
  { key: 'sku', label: 'SKU' },
  { key: 'type', label: 'Type' },
  { key: 'lifecycleStatus', label: 'Status' },
  { key: 'totalStock', label: 'Stock', align: 'right' },
  { key: 'salesPrice', label: 'List Price', align: 'right' },
  { key: 'salePrice', label: 'Sale Price', align: 'right' },
  { key: 'latestCogs', label: 'Latest COGS', align: 'right' },
  { key: 'unitMarginPct', label: 'Margin %', align: 'right' },
  { key: 'currentFyRevenue', label: 'Revenue', shortLabel: 'Revenue (Current)', align: 'right', group: 'current' },
  // o3d-iigc: refund value the ex-VAT revenue above cannot absorb. Opt-in columns, so the default
  // view stays as it was for the overwhelming majority of products that have neither.
  { key: 'currentFyRefundsGrossBasis', label: 'Refunds (gross)', shortLabel: 'Refunds gross-basis (Current)', align: 'right', group: 'current' },
  { key: 'currentFyRefundsUnknownBasis', label: 'Refunds (basis ?)', shortLabel: 'Refunds basis unknown (Current)', align: 'right', group: 'current' },
  { key: 'currentFyCogs', label: 'COGS', shortLabel: 'COGS (Current)', align: 'right', group: 'current' },
  { key: 'currentFyProfit', label: 'Profit', shortLabel: 'Profit (Current)', align: 'right', group: 'current' },
  { key: 'currentFyQtySold', label: 'Qty', shortLabel: 'Qty (Current)', align: 'right', group: 'current' },
  { key: 'previousFyRevenue', label: 'Revenue', shortLabel: 'Revenue (Previous)', align: 'right', group: 'previous' },
  { key: 'previousFyRefundsGrossBasis', label: 'Refunds (gross)', shortLabel: 'Refunds gross-basis (Previous)', align: 'right', group: 'previous' },
  { key: 'previousFyRefundsUnknownBasis', label: 'Refunds (basis ?)', shortLabel: 'Refunds basis unknown (Previous)', align: 'right', group: 'previous' },
  { key: 'previousFyCogs', label: 'COGS', shortLabel: 'COGS (Previous)', align: 'right', group: 'previous' },
  { key: 'previousFyProfit', label: 'Profit', shortLabel: 'Profit (Previous)', align: 'right', group: 'previous' },
  { key: 'previousFyQtySold', label: 'Qty', shortLabel: 'Qty (Previous)', align: 'right', group: 'previous' },
]

const DEFAULT_VISIBLE: ColKey[] = [
  'name', 'sku', 'lifecycleStatus', 'totalStock', 'unitMarginPct',
  'currentFyRevenue', 'currentFyProfit', 'currentFyQtySold',
]
const COLUMN_KEYS = ALL_COLUMNS.map((c) => c.key)
const FIXED_COLS: ColKey[] = ['sku']

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
export function ProductProfitabilityClient({ data, savedColumns = null }: Props) {
  const { rows, summary } = data
  const baseCurrency = useBaseCurrency()
  const fmtBase = (v: number) => formatMoney(v, baseCurrency.symbol, baseCurrency.symbolPosition)
  const fmtBaseExact = (v: string) => formatMoneyDecimalString(v, baseCurrency.symbol, baseCurrency.symbolPosition)

  // Profitability target
  const [targetPct, setTargetPct] = useState(30)
  const [tolerancePct, setTolerancePct] = useState(5)

  // Filters
  const [band, setBand] = useState<Band>('all')
  const [lifecycleFilter, setLifecycleFilter] = useState<Set<string>>(new Set(['ACTIVE']))
  const [hideOutOfStock, setHideOutOfStock] = useState(false)

  // Sort
  const [sortCol, setSortCol] = useState<string>('currentFyRevenue')
  const [sortDir, setSortDir] = useState<SortDir>('desc')

  // Pagination
  const [page, setPage] = useState(0)

  // Column visibility
  const [storedCols, saveCols] = useSavedColumns(SAVED_COLUMNS_KEYS.ppReport, savedColumns)
  const visibleCols = parseColumnList(storedCols, COLUMN_KEYS, DEFAULT_VISIBLE)
  const [showColPicker, setShowColPicker] = useState(false)
  const [pickerDraft, setPickerDraft] = useState<Set<ColKey>>(new Set(visibleCols))
  const colSet = new Set(visibleCols)

  function openColPicker() {
    setPickerDraft(new Set(visibleCols))
    setShowColPicker(true)
  }

  function applyColPicker() {
    const ordered = ALL_COLUMNS.map((c) => c.key).filter((k) => pickerDraft.has(k))
    saveCols(ordered)
    setShowColPicker(false)
  }

  function togglePickerCol(key: ColKey) {
    setPickerDraft((prev) => {
      const n = new Set(prev)
      if (FIXED_COLS.includes(key)) return n
      if (n.has(key)) n.delete(key); else n.add(key)
      return n
    })
  }

  function handleSort(key: string) {
    if (sortCol === key) setSortDir((d) => d === 'asc' ? 'desc' : 'asc')
    else { setSortCol(key); setSortDir('desc') }
  }

  function toggleLifecycle(value: string) {
    setLifecycleFilter((prev) => {
      const next = new Set(prev)
      if (next.has(value)) next.delete(value)
      else next.add(value)
      return next
    })
    setPage(0)
  }

  // Classify each row into a band
  function getBand(row: ProfitabilityRow): Band {
    if (row.unitMarginPct == null) return 'no-data'
    const lower = targetPct - tolerancePct
    const upper = targetPct + tolerancePct
    if (row.unitMarginPct >= lower && row.unitMarginPct <= upper) return 'within'
    if (row.unitMarginPct > upper) return 'above'
    return 'below'
  }

  // Filter + sort
  const filtered = useMemo(() => {
    let result = rows.filter((r) => {
      if (lifecycleFilter.size > 0 && !lifecycleFilter.has(r.lifecycleStatus)) return false
      if (hideOutOfStock && r.totalStock <= 0) return false
      if (band !== 'all' && getBand(r) !== band) return false
      return true
    })

    result = [...result].sort((a, b) => {
      const va = sortValue(a, sortCol)
      const vb = sortValue(b, sortCol)
      if (va == null && vb == null) return 0
      if (va == null) return 1
      if (vb == null) return -1
      const cmp = typeof va === 'number' && typeof vb === 'number'
        ? va - vb
        : String(va).localeCompare(String(vb))
      return sortDir === 'asc' ? cmp : -cmp
    })

    return result
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, band, lifecycleFilter, hideOutOfStock, sortCol, sortDir, targetPct, tolerancePct])

  // Reset page when filters change
  useEffect(() => { setPage(0) }, [band, hideOutOfStock, targetPct, tolerancePct, sortCol, sortDir])

  // Pagination
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const safePage = Math.min(page, totalPages - 1)
  const pageStart = safePage * PAGE_SIZE
  const pageEnd = Math.min(pageStart + PAGE_SIZE, filtered.length)
  const pageRows = filtered.slice(pageStart, pageEnd)

  // Band counts (always computed on lifecycle+stock-filtered set, ignoring band filter)
  const bandCounts = useMemo(() => {
    const base = rows.filter((r) => {
      if (lifecycleFilter.size > 0 && !lifecycleFilter.has(r.lifecycleStatus)) return false
      if (hideOutOfStock && r.totalStock <= 0) return false
      return true
    })
    const counts = { all: base.length, within: 0, above: 0, below: 0, 'no-data': 0 }
    for (const r of base) {
      const b = getBand(r)
      counts[b]++
    }
    return counts
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, lifecycleFilter, hideOutOfStock, targetPct, tolerancePct])

  /**
   * THE FILTERED SUBTOTAL — SUMMED UNROUNDED, WITH ITS BOUND FOLDED ENDPOINT BY ENDPOINT.
   *
   * Two things this must not do, both of which it used to (o3d-la3n).
   *
   * It must not fold VERDICTS. The endpoints add; the verdicts do not. Two `≤` rows bounded by £12
   * and £30 give a subtotal bounded by £42, and that £42 is printed under the card — a fold over
   * the two marks has thrown both magnitudes away and cannot produce it. (The stronger claim round
   * 2 made here, that `≤` beside `≥` cannot even be CLASSIFIED from the marks, was wrong; see
   * `derived-figure-bound.ts` for the correction and for the reason the interval still stands.)
   *
   * And it must not sum ROUNDED rows. Two products with raw revenue £0.014 and £0.001 of positive
   * unplaced credit each round to £0.01, sum to £0.02, and carry a `≤` over a true aggregate of at
   * least £0.026. The producer therefore publishes raw amounts and the rounding happens once, in
   * `markFigure`, in the direction the relation allows (o3d-l4zz, folded into this branch).
   */
  const filteredSummary = useMemo(() => {
    const fold = (pick: (r: ProfitabilityRow) => ProfitabilityFyFigures): ProfitabilityFyFigures => {
      const parts = filtered.map(pick)
      const sum = (get: (f: ProfitabilityFyFigures) => number) => parts.reduce((s, f) => s + get(f), 0)
      return {
        revenue: sum((f) => f.revenue),
        revenueExact: sumDecimalStrings(parts.map((f) => f.revenueExact)),
        profitExact: sumDecimalStrings(parts.map((f) => f.profitExact)),
        cogs: sum((f) => f.cogs),
        profit: sum((f) => f.profit),
        qtySold: sum((f) => f.qtySold),
        bound: sumLinearFigureBounds(parts.map((f) => f.bound)),
        profitBound: sumLinearFigureBounds(parts.map((f) => f.profitBound)),
        profitExcludedOrders: parts.length > 0 ? parts[0].profitExcludedOrders : 0,
        estimatedCostOrders: parts.length > 0 ? parts[0].estimatedCostOrders : 0,
        unknownCostOrders: parts.length > 0 ? parts[0].unknownCostOrders : 0,
        refundsGrossBasis: sum((f) => f.refundsGrossBasis),
        refundsUnknownBasis: sum((f) => f.refundsUnknownBasis),
      }
    }
    return { currentFy: fold((r) => r.currentFy), previousFy: fold((r) => r.previousFy) }
  }, [filtered])

  // CSV export (all filtered rows, not just current page)
  function handleExport() {
    // o3d-iigc round 4: this page has NO server export route — this browser-built file IS its only
    // export, and it carried the same defect the analytics route did: ONE bound column, named after
    // Revenue, standing in front of a Profit column that is equally bounded and said nothing. Each
    // bounded figure now carries its own verdict immediately to its right, in the same vocabulary
    // the server CSV uses ('exact' / 'upper' / 'lower' / 'indeterminate'), so the two files read
    // alike. `Margin %` here is unitMarginPct — list price against latest COGS — which no refund
    // touches, so it is deliberately NOT marked.
    const header = ['SKU', 'Name', 'Type', 'Status', 'Stock', 'List Price', 'Sale Price', 'Latest COGS', 'Unit Margin', 'Margin %',
      `Revenue (${summary.fyLabel})`, `Revenue bound (${summary.fyLabel})`, `Refunds gross-basis (${summary.fyLabel})`, `Refunds basis unknown (${summary.fyLabel})`, `COGS (${summary.fyLabel})`, `Profit (${summary.fyLabel})`, `Profit bound (${summary.fyLabel})`, `Qty (${summary.fyLabel})`,
      `Revenue (${summary.prevFyLabel})`, `Revenue bound (${summary.prevFyLabel})`, `Refunds gross-basis (${summary.prevFyLabel})`, `Refunds basis unknown (${summary.prevFyLabel})`, `COGS (${summary.prevFyLabel})`, `Profit (${summary.prevFyLabel})`, `Profit bound (${summary.prevFyLabel})`, `Qty (${summary.prevFyLabel})`]
    // o3d-la3n: the file's amounts are rounded the SAME way the screen rounds them — in the
    // direction the relation allows — so a reader who checks the `≤` against the number beside it
    // finds it holds. A file reader has no tooltip, which is why the verdict travels as a column.
    const csvFy = (f: ProfitabilityFyFigures) => {
      const bound = classifyLinearFigureBound(f.bound)
      const profitBound = classifyLinearFigureBound(f.profitBound)
      const money = (value: number) => roundBoundedAmountForDisplay(value, 'exact')
      return [
        roundBoundedAmountExact(f.revenueExact, bound), bound,
        money(f.refundsGrossBasis), money(f.refundsUnknownBasis), money(f.cogs),
        roundBoundedAmountExact(f.profitExact, profitBound), profitBound, round2(f.qtySold),
      ]
    }
    const csvRows = filtered.map((r) => [
      r.sku, r.name, r.type, r.lifecycleStatus, r.totalStock,
      r.salesPrice ?? '', r.salePrice ?? '', r.latestCogs ?? '', r.unitMargin ?? '', r.unitMarginPct ?? '',
      ...csvFy(r.currentFy),
      ...csvFy(r.previousFy),
    ])
    const csv = buildGuardedCsv(header, csvRows)
    const blob = new Blob([csv], { type: 'text/csv' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url; a.download = 'product-profitability.csv'; a.click()
    URL.revokeObjectURL(url)
  }

  // Build column label with FY period for grouped columns
  function colLabel(col: ColDef): string {
    if (col.group === 'current') return `${col.label} (${summary.fyLabel})`
    if (col.group === 'previous') return `${col.label} (${summary.prevFyLabel})`
    if (col.key === 'salesPrice' || col.key === 'salePrice' || col.key === 'latestCogs') return `${col.label} (${baseCurrency.code})`
    return col.label
  }

  // Column header
  function ColHeader({ colKey, label, align }: { colKey: string; label: string; align?: 'right' | 'left' }) {
    return (
      <TableHead
        className={`text-xs cursor-pointer hover:text-foreground select-none whitespace-nowrap ${align === 'right' ? 'text-right' : 'text-left'}`}
        onClick={() => handleSort(colKey)}
      >
        <span className="inline-flex items-center gap-0.5">
          {label}
          {sortCol === colKey && (sortDir === 'asc' ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />)}
        </span>
      </TableHead>
    )
  }

  function MarginBadge({ row }: { row: ProfitabilityRow }) {
    if (row.unitMarginPct == null) return <span className="text-xs text-muted-foreground">—</span>
    const b = getBand(row)
    const cls = b === 'above' ? 'bg-green-100 text-green-700'
      : b === 'below' ? 'bg-red-100 text-red-700'
      : b === 'within' ? 'bg-blue-100 text-blue-700'
      : 'bg-gray-100 text-gray-500'
    return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium tabular-nums ${cls}`}>{row.unitMarginPct}%</span>
  }

  // Render cell content for a given column key
  function renderCell(r: ProfitabilityRow, key: ColKey) {
    switch (key) {
      case 'sku': return r.productId.startsWith('deleted:') ? <span className="text-muted-foreground">—</span> : <ProductLink productId={r.productId} sku={r.sku} name="" />
      case 'name': return <ProductIdentity name={r.name} className="min-w-40" />
      case 'type': return <span className="text-xs">{r.type}</span>
      case 'lifecycleStatus': return (
        <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium ${
          r.lifecycleStatus === 'ACTIVE' ? 'bg-green-100 text-green-700'
          : r.lifecycleStatus === 'ARCHIVED' ? 'bg-gray-100 text-gray-500'
          : r.lifecycleStatus === 'COMPONENT' ? 'bg-blue-100 text-blue-700'
          : 'bg-orange-100 text-orange-700'
        }`}>{lifecycleLabel(r.lifecycleStatus)}</span>
      )
      case 'totalStock': return <span className={`tabular-nums text-xs ${r.totalStock <= 0 ? 'text-destructive' : ''}`}>{r.totalStock}</span>
      case 'salesPrice': return <span className="tabular-nums text-xs font-mono">{r.salesPrice != null ? fmtBase(r.salesPrice) : '—'}</span>
      case 'salePrice': return <span className="tabular-nums text-xs font-mono">{r.salePrice != null ? fmtBase(r.salePrice) : '—'}</span>
      case 'latestCogs': return <span className="tabular-nums text-xs font-mono text-muted-foreground">{r.latestCogs != null ? fmtBase(r.latestCogs) : '—'}</span>
      case 'unitMarginPct': return <MarginBadge row={r} />
      // o3d-iigc/o3d-la3n: where the FY refunds could not all be placed on the net basis this
      // figure is bounded. The mark, the colour and the rounding all come out of `markFigure`,
      // which classifies the PRODUCER'S interval — the cells decide nothing.
      case 'currentFyRevenue': return <BoundedMoney fy={r.currentFy} amount={r.currentFy.revenue} exact={r.currentFy.revenueExact} showAmount={r.currentFy.revenue > 0} className="font-medium" />
      case 'currentFyRefundsGrossBasis': return <DisclosedMoney amount={r.currentFy.refundsGrossBasis} title={GROSS_BUCKET_TITLE} />
      case 'currentFyRefundsUnknownBasis': return <DisclosedMoney amount={r.currentFy.refundsUnknownBasis} title={UNKNOWN_BUCKET_TITLE} />
      case 'currentFyCogs': return <span className="tabular-nums text-xs font-mono text-muted-foreground">{r.currentFy.cogs > 0 ? fmtBase(r.currentFy.cogs) : '—'}</span>
      case 'currentFyProfit': return <BoundedMoney fy={r.currentFy} amount={r.currentFy.profit} exact={r.currentFy.profitExact} bound={r.currentFy.profitBound} showAmount={r.currentFy.revenue > 0 || r.currentFy.cogs > 0} verdictTone />
      case 'currentFyQtySold': return <span className="tabular-nums text-xs">{r.currentFy.qtySold > 0 ? round2(r.currentFy.qtySold) : '—'}</span>
      case 'previousFyRevenue': return <BoundedMoney fy={r.previousFy} amount={r.previousFy.revenue} exact={r.previousFy.revenueExact} showAmount={r.previousFy.revenue > 0} />
      case 'previousFyRefundsGrossBasis': return <DisclosedMoney amount={r.previousFy.refundsGrossBasis} title={GROSS_BUCKET_TITLE} />
      case 'previousFyRefundsUnknownBasis': return <DisclosedMoney amount={r.previousFy.refundsUnknownBasis} title={UNKNOWN_BUCKET_TITLE} />
      case 'previousFyCogs': return <span className="tabular-nums text-xs font-mono text-muted-foreground">{r.previousFy.cogs > 0 ? fmtBase(r.previousFy.cogs) : '—'}</span>
      case 'previousFyProfit': return <BoundedMoney fy={r.previousFy} amount={r.previousFy.profit} exact={r.previousFy.profitExact} bound={r.previousFy.profitBound} showAmount={r.previousFy.revenue > 0 || r.previousFy.cogs > 0} verdictTone />
      case 'previousFyQtySold': return <span className="tabular-nums text-xs">{r.previousFy.qtySold > 0 ? round2(r.previousFy.qtySold) : '—'}</span>
    }
  }

  /**
   * A money cell that carries its FY's relation. `verdictTone` colours profit/loss when exact.
   *
   * o3d-la3n r3: `showAmount` decides WHICH AMOUNT is printed — the figure, or `NO_AMOUNT` in place
   * of a figure this page does not consider worth showing — and it decides NOTHING ELSE. It is
   * spent inside the renderer `markFigure` calls, underneath the point where the mark is appended,
   * so there is no value of `showAmount` that can reach the relation. The component itself has no
   * branch left around `m.text`: that is the property, and re-introducing one is the regression.
   */
  function BoundedMoney({ fy, amount, exact, bound, showAmount, verdictTone = false, className = '' }: {
    fy: ProfitabilityFyFigures
    /** The float figure: sign and tone only. */
    amount: number
    /** The exact figure every printed digit comes from (o3d-0868). */
    exact: string
    /** The interval the figure is classified from; the revenue's unless the figure is the profit, which is taken over fewer orders. */
    bound?: LinearFigureBoundInterval
    /** Whether the FIGURE is worth printing. Never whether the RELATION is. */
    showAmount: boolean
    verdictTone?: boolean
    className?: string
  }) {
    const m = markFigure(exact, bound ?? fy.bound, (value) => (showAmount ? fmtBaseExact(value) : NO_AMOUNT))
    const tone = m.bound !== 'exact'
      ? 'text-orange-600'
      : verdictTone ? (amount > 0 ? 'text-green-600' : amount < 0 ? 'text-destructive' : '') : ''
    return <span className={`tabular-nums text-xs font-mono ${tone} ${className}`} title={m.title}>{m.text}</span>
  }

  /** An unplaced-credit bucket: a SIGNED total, disclosed. It carries no relation and gets no mark. */
  function DisclosedMoney({ amount, title }: { amount: number; title: string }) {
    return <span className="tabular-nums text-xs font-mono text-orange-600" title={title}>{amount !== 0 ? fmtBase(amount) : '—'}</span>
  }

  // Footer totals mapping. Every entry reads the FILTERED subtotal's own folded interval.
  const FOOTER_COLS: Partial<Record<ColKey, (s: typeof filteredSummary) => string>> = {
    currentFyRevenue: (s) => markFigure(s.currentFy.revenueExact, s.currentFy.bound, fmtBaseExact, true).text,
    currentFyRefundsGrossBasis: (s) => fmtBase(s.currentFy.refundsGrossBasis),
    currentFyRefundsUnknownBasis: (s) => fmtBase(s.currentFy.refundsUnknownBasis),
    currentFyCogs: (s) => fmtBase(s.currentFy.cogs),
    currentFyProfit: (s) => markFigure(s.currentFy.profitExact, s.currentFy.profitBound, fmtBaseExact, true).text,
    previousFyRevenue: (s) => markFigure(s.previousFy.revenueExact, s.previousFy.bound, fmtBaseExact, true).text,
    previousFyRefundsGrossBasis: (s) => fmtBase(s.previousFy.refundsGrossBasis),
    previousFyRefundsUnknownBasis: (s) => fmtBase(s.previousFy.refundsUnknownBasis),
    previousFyCogs: (s) => fmtBase(s.previousFy.cogs),
    previousFyProfit: (s) => markFigure(s.previousFy.profitExact, s.previousFy.profitBound, fmtBaseExact, true).text,
  }

  const FOOTER_TONE: Partial<Record<ColKey, (s: typeof filteredSummary) => string>> = {
    currentFyCogs: () => 'text-muted-foreground',
    previousFyCogs: () => 'text-muted-foreground',
    currentFyRefundsGrossBasis: () => 'text-orange-600',
    currentFyRefundsUnknownBasis: () => 'text-orange-600',
    previousFyRefundsGrossBasis: () => 'text-orange-600',
    previousFyRefundsUnknownBasis: () => 'text-orange-600',
    // o3d-iigc: a bounded total is not a profit/loss verdict, so it does not get the green/red
    // treatment that would read as one.
    currentFyRevenue: (s) => boundTone(classifyLinearFigureBound(s.currentFy.bound)),
    previousFyRevenue: (s) => boundTone(classifyLinearFigureBound(s.previousFy.bound)),
    currentFyProfit: (s) => classifyLinearFigureBound(s.currentFy.profitBound) !== 'exact' ? 'text-orange-600' : s.currentFy.profit >= 0 ? 'text-green-600' : 'text-destructive',
    previousFyProfit: (s) => classifyLinearFigureBound(s.previousFy.profitBound) !== 'exact' ? 'text-orange-600' : s.previousFy.profit >= 0 ? 'text-green-600' : 'text-destructive',
  }

  /**
   * ONE CARD, SIX USES — the four bounded ones were four hand-written copies of the same three
   * ternaries off `…RefundBasisComplete`, which is exactly the shape that let o3d-7jfq fix one
   * reader of this rule and leave five behind (o3d-la3n).
   */
  function FyCard({ period, label, value, exact, bound, verdictTone = false, disclose = false }: {
    period: string
    label: string
    value: number
    /** Exact decimal string of the same figure; required wherever `bound` is given (o3d-0868). */
    exact?: string
    /** The producer's interval for this figure. Omitted where no refund can move it (COGS). */
    bound?: LinearFigureBoundInterval
    /** Colour the figure green/red as a profit verdict — dropped the moment it is not exact. */
    verdictTone?: boolean
    /** Show how far the figure could move, underneath. */
    disclose?: boolean
  }) {
    // o3d-la3n r2: THE WIDTH COMES OFF THE INTERVAL, not off the two bucket columns. Those are
    // signed sums: +£120 and −£120 of gross-basis credit have already cancelled into a £0.00 that
    // would have been printed as "nothing left unsubtracted" beside a figure that may be £120 out.
    // `linearFigureBoundWidth` returns null wherever no single direction applies.
    const m = bound && exact != null ? markFigure(exact, bound, fmtBaseExact, true) : null
    const width = bound ? linearFigureBoundWidth(bound) : null
    const marked = m != null && m.bound !== 'exact'
    return (
      <div className="rounded-md border p-3">
        <p className="text-[11px] text-muted-foreground">{period}</p>
        <p className="text-xs text-muted-foreground mt-0.5">{label}</p>
        <p
          className={`text-lg font-bold ${marked ? 'text-orange-600' : verdictTone ? (value >= 0 ? 'text-green-600' : 'text-destructive') : ''}`}
          title={m?.title}
        >{m ? m.text : fmtBase(value)}</p>
        {marked && disclose && (
          <p className="text-[11px] text-orange-600 mt-0.5" title={m.title}>
            {m.bound === 'upper' ? <>Not subtracted: up to {fmtBase(width ?? 0)} of credit</>
              : m.bound === 'lower' ? <>Not subtracted: up to {fmtBase(width ?? 0)} of NEGATIVE credit</>
              : 'Direction not established \u2014 the credit these totals could not subtract runs both ways'}
          </p>
        )}
      </div>
    )
  }

  const activeCols = ALL_COLUMNS.filter((c) => colSet.has(c.key))

  return (
    <div className="space-y-4">
      <StatPageHeader title="Product Profitability" period={`financial year ${summary.fyLabel}, compared with ${summary.prevFyLabel}`} />
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" className="h-8" onClick={openColPicker} title="Column settings">
            <Settings2 className="h-4 w-4" />
          </Button>
          <Button variant="outline" size="sm" className="h-8 text-xs" onClick={handleExport}>
            <Download className="h-3 w-3 mr-1" />Export CSV
          </Button>
        </div>
      </div>

      {/* Summary cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <FyCard
          period={summary.fyLabel} label="Revenue" value={filteredSummary.currentFy.revenue} exact={filteredSummary.currentFy.revenueExact}
          bound={filteredSummary.currentFy.bound} disclose
        />
        <FyCard period={summary.fyLabel} label="COGS" value={filteredSummary.currentFy.cogs} />
        <FyCard
          period={summary.fyLabel} label="Profit" value={filteredSummary.currentFy.profit} exact={filteredSummary.currentFy.profitExact}
          bound={filteredSummary.currentFy.profitBound} verdictTone
        />
        <FyCard
          period={summary.prevFyLabel} label="Revenue" value={filteredSummary.previousFy.revenue} exact={filteredSummary.previousFy.revenueExact}
          bound={filteredSummary.previousFy.bound} disclose
        />
        <FyCard period={summary.prevFyLabel} label="COGS" value={filteredSummary.previousFy.cogs} />
        <FyCard
          period={summary.prevFyLabel} label="Profit" value={filteredSummary.previousFy.profit} exact={filteredSummary.previousFy.profitExact}
          bound={filteredSummary.previousFy.profitBound} verdictTone
        />
      </div>

      <p className="text-xs text-muted-foreground">
        Revenue is goods sold, excluding VAT, after discounts, on orders the shop took in the financial year. Shipping is not in it.
        Duty and fees charged to customers (not sales): {formatMoney(summary.currentFyDutyAndFees, baseCurrency.symbol, baseCurrency.symbolPosition)} in {summary.fyLabel},{' '}
        {formatMoney(summary.previousFyDutyAndFees, baseCurrency.symbol, baseCurrency.symbolPosition)} in {summary.prevFyLabel}.{' '}
        Gift cards sold (not sales): {formatMoney(summary.currentFyGiftCards, baseCurrency.symbol, baseCurrency.symbolPosition)} in {summary.fyLabel},{' '}
        {formatMoney(summary.previousFyGiftCards, baseCurrency.symbol, baseCurrency.symbolPosition)} in {summary.prevFyLabel}. Deleted shop products are listed under the Archived status.
      </p>
      {(summary.currentFy.profitExcludedOrders > 0 || summary.previousFy.profitExcludedOrders > 0) && (
        <p className="text-xs text-muted-foreground" data-testid="profit-excludes-historical-note">
          {summary.currentFy.profitExcludedOrders > 0 && <>{summary.fyLabel}: {historicalOrdersNote(summary.currentFy.profitExcludedOrders)} </>}
          {summary.previousFy.profitExcludedOrders > 0 && <>{summary.prevFyLabel}: {historicalOrdersNote(summary.previousFy.profitExcludedOrders)} </>}
          Revenue and quantity include them.
        </p>
      )}

      {[{ label: summary.fyLabel, rest: summary.currentFyUnattributedRefunds }, { label: summary.prevFyLabel, rest: summary.previousFyUnattributedRefunds }].map(({ label, rest }) => {
        const money = (value: number) => (value ? formatMoney(value, baseCurrency.symbol, baseCurrency.symbolPosition) : null)
        const note = unattributedRefundNote(money(rest.net), money(rest.unconverted))
        return note && <p key={label} className="text-xs text-orange-600" data-testid="unattributed-refund-note">{label}: {note}</p>
      })}

      {[{ label: summary.fyLabel, fy: summary.currentFy }, { label: summary.prevFyLabel, fy: summary.previousFy }].map(({ label, fy }) => {
        const note = estimatedCostNote(fy.estimatedCostOrders, fy.unknownCostOrders)
        return note && <p key={label} className="text-xs text-muted-foreground" data-testid="estimated-cost-note">{label}: {note}</p>
      })}

      {/* Controls bar */}
      <div className="flex flex-wrap items-end gap-4 rounded-md border p-3 bg-muted/30">
        {/* Profitability target */}
        <div className="flex items-end gap-2">
          <div className="space-y-1">
            <Label className="text-xs flex items-center gap-1"><Target className="h-3 w-3" />Target Margin %</Label>
            <Input
              type="number" min={0} max={100} step={1}
              value={targetPct} onChange={(e) => setTargetPct(Number(e.target.value))}
              className="h-8 w-20 text-xs tabular-nums"
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs">Tolerance &plusmn;%</Label>
            <Input
              type="number" min={0} max={50} step={1}
              value={tolerancePct} onChange={(e) => setTolerancePct(Number(e.target.value))}
              className="h-8 w-20 text-xs tabular-nums"
            />
          </div>
          <span className="text-[11px] text-muted-foreground pb-1.5">
            Range: {targetPct - tolerancePct}% – {targetPct + tolerancePct}%
          </span>
        </div>

        <div className="h-8 w-px bg-border" />

        {/* Lifecycle filter */}
        <div className="space-y-1">
          <Label className="text-xs">Product Status</Label>
          <div className="flex gap-1">
            {LIFECYCLE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => toggleLifecycle(opt.value)}
                className={`px-2 py-1 rounded text-[11px] font-medium border transition-colors ${
                  lifecycleFilter.has(opt.value)
                    ? 'bg-primary text-primary-foreground border-primary'
                    : 'bg-background text-muted-foreground border-input hover:text-foreground'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="h-8 w-px bg-border" />

        {/* Out of stock toggle */}
        <label className="flex items-center gap-1.5 cursor-pointer pb-1">
          <input
            type="checkbox"
            checked={hideOutOfStock}
            onChange={(e) => { setHideOutOfStock(e.target.checked); setPage(0) }}
            className="rounded border-input"
          />
          <span className="text-xs">Hide out of stock</span>
        </label>
      </div>

      {/* Band tabs */}
      <div className="flex gap-1 border-b">
        {([
          { key: 'all' as Band, label: 'All Products', icon: null },
          { key: 'above' as Band, label: 'Above Target', icon: TrendingUp },
          { key: 'within' as Band, label: 'Within Target', icon: Minus },
          { key: 'below' as Band, label: 'Below Target', icon: TrendingDown },
          { key: 'no-data' as Band, label: 'No Data', icon: null },
        ]).map((t) => {
          const active = band === t.key
          const Icon = t.icon
          return (
            <button
              key={t.key}
              type="button"
              onClick={() => { setBand(t.key); setPage(0) }}
              className={`shrink-0 flex items-center gap-1 px-3 py-2 text-sm font-medium border-b-2 -mb-px transition-colors ${
                active ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              {Icon && <Icon className="h-3.5 w-3.5" />}
              {t.label}
              <span className={`ml-1 text-[10px] rounded-full px-1.5 py-0.5 ${active ? 'bg-primary/10' : 'bg-muted'}`}>
                {bandCounts[t.key]}
              </span>
            </button>
          )
        })}
      </div>

      {/* Data table */}
      <div className="rounded-md border">
        <div className="flex items-center justify-between px-3 py-1.5 bg-muted/30 border-b">
          <span className="text-xs text-muted-foreground">
            {filtered.length > 0
              ? `${pageStart + 1}–${pageEnd} of ${filtered.length} products`
              : `0 of ${rows.length} products`}
          </span>
          {totalPages > 1 && (
            <div className="flex items-center gap-1">
              <Button variant="ghost" size="sm" className="h-7 w-7 p-0" onClick={() => setPage((p) => Math.max(0, p - 1))} disabled={safePage === 0}>
                <ChevronLeft className="h-4 w-4" />
              </Button>
              <span className="text-xs tabular-nums text-muted-foreground px-1">
                {safePage + 1} / {totalPages}
              </span>
              <Button variant="ghost" size="sm" className="h-7 w-7 p-0" onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))} disabled={safePage >= totalPages - 1}>
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          )}
        </div>
        <Table containerClassName="max-h-[calc(100vh-20rem)]">
          <TableHeader className="bg-muted/50 [&_th]:bg-muted/95">
            <TableRow>
              {activeCols.map((col) => (
                <ColHeader key={col.key} colKey={col.key} label={colLabel(col)} align={col.align} />
              ))}
            </TableRow>
          </TableHeader>
          <TableBody className="divide-y">
            {pageRows.map((r) => (
              <TableRow key={r.productId}>
                {activeCols.map((col) => (
                  <TableCell key={col.key} className={col.align === 'right' ? 'text-right whitespace-nowrap' : ''}>
                    {renderCell(r, col.key)}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
          <tfoot className="border-t bg-muted/30 text-sm font-medium">
            <tr>
              {activeCols.map((col, i) => {
                const fn = FOOTER_COLS[col.key]
                if (i === 0) return <td key={col.key} className="px-3 py-2"><span>Totals</span></td>
                if (!fn) return <td key={col.key} />
                const tone = FOOTER_TONE[col.key]
                return (
                  <td key={col.key} className="px-3 py-2 text-right">
                    <span className={`tabular-nums font-mono ${tone ? tone(filteredSummary) : ''}`}>
                      {fn(filteredSummary)}
                    </span>
                  </td>
                )
              })}
            </tr>
          </tfoot>
        </Table>
        {filtered.length === 0 && <StatEmptyState filtered={rows.length > 0} />}
        {/* Bottom pagination */}
        {totalPages > 1 && (
          <div className="flex items-center justify-between px-3 py-1.5 bg-muted/30 border-t">
            <span className="text-xs text-muted-foreground">
              {pageStart + 1}–{pageEnd} of {filtered.length}
            </span>
            <div className="flex items-center gap-1">
              <Button variant="ghost" size="sm" className="h-7 w-7 p-0" onClick={() => setPage((p) => Math.max(0, p - 1))} disabled={safePage === 0}>
                <ChevronLeft className="h-4 w-4" />
              </Button>
              <span className="text-xs tabular-nums text-muted-foreground px-1">
                {safePage + 1} / {totalPages}
              </span>
              <Button variant="ghost" size="sm" className="h-7 w-7 p-0" onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))} disabled={safePage >= totalPages - 1}>
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Column picker dialog */}
      <Dialog open={showColPicker} onOpenChange={setShowColPicker}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Visible Columns</DialogTitle>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-1 py-2">
            {ALL_COLUMNS.map((c) => {
              const fixed = FIXED_COLS.includes(c.key)
              const checked = pickerDraft.has(c.key)
              return (
                <label key={c.key} className="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-muted cursor-pointer text-sm">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={fixed}
                    onChange={() => togglePickerCol(c.key)}
                    className="accent-primary h-3.5 w-3.5"
                  />
                  <span className={fixed ? 'text-muted-foreground' : ''}>{c.shortLabel ?? c.label}</span>
                </label>
              )
            })}
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => { setPickerDraft(new Set(DEFAULT_VISIBLE)); }}>Reset</Button>
            <Button variant="outline" size="sm" onClick={() => setShowColPicker(false)}>Cancel</Button>
            <Button size="sm" onClick={applyColPicker}>Apply</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/**
 * THE SORT KEY FOR A COLUMN.
 *
 * It used to be `row[field]`, which worked only because every column was a flat field on the row.
 * The FY figures now live behind `currentFy` / `previousFy` — the public view model that carries an
 * interval beside each bounded amount instead of the completeness boolean a consumer could rebuild
 * the old rule from (o3d-la3n r2) — so the mapping is explicit. Sorting uses the UNROUNDED amount:
 * the display rounding is directional and would order two near-equal rows by their marks.
 */
function sortValue(row: ProfitabilityRow, field: string): string | number | null {
  switch (field as ColKey) {
    case 'sku': return row.sku
    case 'name': return row.name
    case 'type': return row.type
    case 'lifecycleStatus': return row.lifecycleStatus
    case 'totalStock': return row.totalStock
    case 'salesPrice': return row.salesPrice
    case 'salePrice': return row.salePrice
    case 'latestCogs': return row.latestCogs
    case 'unitMarginPct': return row.unitMarginPct
    case 'currentFyRevenue': return row.currentFy.revenue
    case 'currentFyRefundsGrossBasis': return row.currentFy.refundsGrossBasis
    case 'currentFyRefundsUnknownBasis': return row.currentFy.refundsUnknownBasis
    case 'currentFyCogs': return row.currentFy.cogs
    case 'currentFyProfit': return row.currentFy.profit
    case 'currentFyQtySold': return row.currentFy.qtySold
    case 'previousFyRevenue': return row.previousFy.revenue
    case 'previousFyRefundsGrossBasis': return row.previousFy.refundsGrossBasis
    case 'previousFyRefundsUnknownBasis': return row.previousFy.refundsUnknownBasis
    case 'previousFyCogs': return row.previousFy.cogs
    case 'previousFyProfit': return row.previousFy.profit
    case 'previousFyQtySold': return row.previousFy.qtySold
    default: return null
  }
}
