'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { Filter, X, Plus, ArrowUp, ArrowDown, Settings2, Save, Loader2, Download } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ExportLink } from '@/components/export/export-link'
import { StatPageHeader, StatEmptyState } from '../_components/stat-page-header'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { ProductLink } from '@/components/inventory/product-link'
import { statusSpec } from '@/lib/ui/status'
import { saveView, type SalesStatRow, type SalesStatSummary, type ShipmentRow, type DetailRow, type InvoiceRow, type RefundRow, type CustomerAgingRow, type SavedView } from '@/app/actions/sales-stats'
import { useBaseCurrency } from '@/components/providers/base-currency-provider'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { formatMoney } from '@/lib/utils'
import { filterAndSortRows, presentColumns, presentColumnKeys, sanitiseSavedView, resolveSavedViewTab, ownedSavedViews, foreignSavedViewNotice } from '@/lib/analytics/table-filter-sort'
import { boundSuffix, boundDisclosureSentence, receivableBoundPrefix, type DerivedFigureBound } from '@/lib/domain/sales/derived-figure-bound'
import { historicalOrdersNote } from '@/lib/analytics/historical-orders'
import { unattributedRefundNote } from '@/lib/analytics/unattributed-refund-note'
import { estimatedCostNote } from '@/lib/analytics/unshipped-cost-note'
import { ProductIdentity } from '@/components/inventory/product-identity'

type Tab = 'products' | 'shipments' | 'details' | 'invoices' | 'refunds' | 'aging'
type FilterRule = { id: string; field: string; operator: string; value: string }
type SortDir = 'asc' | 'desc'
const lifecycleLabel = (status: string) => statusSpec('productLifecycle', status).label

type FieldDef = { key: string; label: string; type: 'text' | 'number' | 'select'; options?: string[]; optionLabel?: (option: string) => string }

type Props = {
  productStats: { rows: SalesStatRow[]; summary: SalesStatSummary }
  shipments: ShipmentRow[]
  details: DetailRow[]
  invoices: InvoiceRow[]
  refunds: RefundRow[]
  aging: CustomerAgingRow[]
  savedViews: SavedView[]
}

const TABS: { key: Tab; label: string }[] = [
  { key: 'products', label: 'Products' },
  { key: 'shipments', label: 'Shipments' },
  { key: 'details', label: 'Invoiced sales details' },
  { key: 'invoices', label: 'Invoices' },
  { key: 'refunds', label: 'Refunds' },
  { key: 'aging', label: 'Customer Aging' },
]

function makeId() { return Math.random().toString(36).slice(2, 8) }

// ---------------------------------------------------------------------------
// Field definitions per tab
// ---------------------------------------------------------------------------
const PRODUCT_FIELDS: FieldDef[] = [
  { key: 'sku', label: 'SKU', type: 'text' },
  { key: 'name', label: 'Product Name', type: 'text' },
  { key: 'type', label: 'Product Type', type: 'select', options: ['SIMPLE', 'VARIANT', 'KIT', 'BOM'] },
  { key: 'stockUnit', label: 'Stock Unit', type: 'text' },
  { key: 'barcode', label: 'Barcode', type: 'text' },
  { key: 'mpn', label: 'MPN', type: 'text' },
  { key: 'lifecycleStatus', label: 'Status', type: 'select', options: ['DRAFT', 'ACTIVE', 'EOL', 'ARCHIVED', 'COMPONENT'], optionLabel: lifecycleLabel },
  { key: 'qtySold', label: 'Qty Sold', type: 'number' },
  { key: 'qtyRefunded', label: 'Qty Refunded', type: 'number' },
  { key: 'netQty', label: 'Net Qty', type: 'number' },
  { key: 'grossRevenue', label: 'Gross Revenue', type: 'number' },
  { key: 'discounts', label: 'Discounts', type: 'number' },
  { key: 'refunds', label: 'Refunds', type: 'number' },
  // o3d-iigc: refund value the ex-VAT revenue cannot absorb. Opt-in, so the default view is
  // unchanged for the overwhelming majority of products that have neither.
  { key: 'refundsGrossBasis', label: 'Refunds (gross)', type: 'number' },
  { key: 'refundsUnknownBasis', label: 'Refunds (basis ?)', type: 'number' },
  { key: 'netRevenue', label: 'Net Revenue', type: 'number' },
  { key: 'cogs', label: 'COGS', type: 'number' },
  { key: 'grossProfit', label: 'Gross Profit', type: 'number' },
  { key: 'marginPct', label: 'Margin %', type: 'number' },
  { key: 'orderCount', label: 'Order Count', type: 'number' },
  { key: 'avgOrderValue', label: 'Avg Order Value', type: 'number' },
  { key: 'salesPrice', label: 'Sales Price', type: 'number' },
  { key: 'weight', label: 'Weight (kg)', type: 'number' },
  { key: 'currentStock', label: 'Qty on Hand', type: 'number' },
  { key: 'reservedQty', label: 'Qty Allocated', type: 'number' },
  { key: 'availableStock', label: 'Qty Available', type: 'number' },
]

const SHIPMENT_FIELDS: FieldDef[] = [
  { key: 'productName', label: 'Product', type: 'text' },
  { key: 'orderNumber', label: 'Order', type: 'text' },
  { key: 'trackingNumber', label: 'Tracking', type: 'text' },
  { key: 'sku', label: 'SKU', type: 'text' },
  { key: 'barcode', label: 'Barcode', type: 'text' },
  { key: 'mpn', label: 'MPN', type: 'text' },
  { key: 'customerName', label: 'Customer', type: 'text' },
  { key: 'salesRep', label: 'Sales Rep', type: 'text' },
  { key: 'qty', label: 'Qty', type: 'number' },
  { key: 'shippingService', label: 'Service', type: 'text' },
  { key: 'shippedAt', label: 'Date', type: 'text' },
  { key: 'warehouse', label: 'Warehouse', type: 'text' },
  { key: 'totalBase', label: 'Total', type: 'number' },
]

const DETAIL_FIELDS: FieldDef[] = [
  { key: 'productName', label: 'Product', type: 'text' },
  { key: 'sku', label: 'SKU', type: 'text' },
  { key: 'barcode', label: 'Barcode', type: 'text' },
  { key: 'mpn', label: 'MPN', type: 'text' },
  { key: 'customerName', label: 'Customer', type: 'text' },
  { key: 'salesRep', label: 'Sales Rep', type: 'text' },
  { key: 'status', label: 'Status', type: 'select', options: ['DRAFT', 'PENDING_PAYMENT', 'ON_HOLD', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING', 'SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED'] },
  { key: 'qty', label: 'Qty', type: 'number' },
  { key: 'totalBase', label: 'Total', type: 'number' },
  { key: 'createdAt', label: 'Created', type: 'text' },
  { key: 'orderNumber', label: 'Order', type: 'text' },
  { key: 'type', label: 'Product Type', type: 'text' },
  { key: 'customerEmail', label: 'Email', type: 'text' },
]

const INVOICE_FIELDS: FieldDef[] = [
  { key: 'productName', label: 'Product', type: 'text' },
  { key: 'orderNumber', label: 'Order', type: 'text' },
  { key: 'invoiceNumber', label: 'Invoice #', type: 'text' },
  { key: 'invoicedAt', label: 'Date', type: 'text' },
  { key: 'sku', label: 'SKU', type: 'text' },
  { key: 'customerName', label: 'Customer', type: 'text' },
  { key: 'salesRep', label: 'Sales Rep', type: 'text' },
  { key: 'status', label: 'Status', type: 'select', options: ['Paid', 'Unpaid'] },
  { key: 'qty', label: 'Qty', type: 'number' },
  { key: 'totalBase', label: 'Total', type: 'number' },
  { key: 'balance', label: 'Balance', type: 'number' },
]

const REFUND_FIELDS: FieldDef[] = [
  { key: 'productName', label: 'Product', type: 'text' },
  { key: 'orderNumber', label: 'Order', type: 'text' },
  { key: 'creditNoteNumber', label: 'Credit Note', type: 'text' },
  { key: 'refundedAt', label: 'Date', type: 'text' },
  { key: 'salesRep', label: 'Sales Rep', type: 'text' },
  { key: 'qty', label: 'Qty', type: 'number' },
  { key: 'totalBase', label: 'Total', type: 'number' },
  { key: 'totalsBasis', label: 'Basis', type: 'select', options: ['NET', 'GROSS', 'UNKNOWN'] },
  { key: 'pctOfSale', label: '% of Sale', type: 'number' },
  { key: 'reason', label: 'Reason', type: 'text' },
  { key: 'customerName', label: 'Customer', type: 'text' },
]

const AGING_FIELDS: FieldDef[] = [
  { key: 'orderNumber', label: 'Order', type: 'text' },
  { key: 'customerName', label: 'Customer', type: 'text' },
  { key: 'salesRep', label: 'Sales Rep', type: 'text' },
  { key: 'warehouse', label: 'Warehouse', type: 'text' },
  { key: 'createdAt', label: 'Date', type: 'text' },
  { key: 'salesTotal', label: 'Sales', type: 'number' },
  { key: 'refundsTotal', label: 'Refunds', type: 'number' },
  // o3d-lvk offered this same fact as `refundsBasis`; o3d-iigc's `netTotalBasis` below is the one
  // the row actually carries, and it names the figure the basis qualifies.
  { key: 'netTotal', label: 'Net Total', type: 'number' },
  // o3d-iigc: which total Net Total IS. Opt-in — every order without credits reads NONE.
  { key: 'netTotalBasis', label: 'Net Total Basis', type: 'select', options: ['NONE', 'NET', 'GROSS', 'UNKNOWN'] },
  { key: 'dueAmount', label: 'Due', type: 'number' },
  { key: 'avgDso', label: 'Avg DSO', type: 'number' },
  { key: 'overdue0_30', label: '0-30d', type: 'number' },
  { key: 'overdue31_60', label: '31-60d', type: 'number' },
  { key: 'overdue61_90', label: '61-90d', type: 'number' },
  { key: 'overdue91plus', label: '91d+', type: 'number' },
]

/**
 * o3d-iigc: what an upper-bounded figure means, in one place so every bounded cell says the same
 * thing. The bound is loose by AT MOST the row's gross-basis + unknown-basis refund value, which is
 * shown in its own two columns.
 */
const BOUND_TITLE = 'Upper bound: some of this product\u2019s refunds are on the gross basis or have no proven basis, so they are not subtracted here'

/**
 * The same statement for a WHOLE-PERIOD figure, where the loose refunds may belong to any product.
 */
const BOUND_TITLE_SUMMARY = 'Upper bound: some refunds in this period are on the gross basis or have no proven basis, so they are not subtracted from this total'

const LOWER_TITLE = 'Lower bound: the credit on this product that could not be subtracted is all NEGATIVE, so the true figure is at least the one shown'
const LOWER_TITLE_SUMMARY = 'Lower bound: the credit this period could not subtract is all NEGATIVE, so the true figure is at least the one shown'

/**
 * o3d-iigc round 4: MARGIN IS A RATIO AND `≤` WAS THE WRONG RELATION FOR IT.
 *
 * Rounds 1-3 marked Margin with the same `≤` as Net Revenue and Profit, reasoning that it moves with
 * revenue. It does — but it moves with revenue in BOTH the numerator and the denominator, and where
 * COGS exceeds the published net revenue the report's own `netRevenue > 0` guard puts the true margin
 * at 0% while the published figure is negative. 0% is not "at most -50%": the mark was a false claim.
 *
 * marginFigureBound classifies which of the three it is. `indeterminate` still PUBLISHES the number —
 * withholding a figure whose basis IS establishable is this branch's failure mode in the other
 * direction — and withholds only the RELATION.
 */
const MARGIN_INDETERMINATE_TITLE = 'Direction not established: margin divides two figures that BOTH move with the refunds this product could not subtract, so the true margin may be either side of this one. The figure is shown; the relation is not claimed.'
const MARGIN_INDETERMINATE_TITLE_SUMMARY = 'Direction not established: margin divides two figures that BOTH move with the refunds this period could not subtract, so the true margin may be either side of this one. The figure is shown; the relation is not claimed.'

function marginBoundTitle(bound: DerivedFigureBound, summary = false): string | undefined {
  if (bound === 'exact') return undefined
  if (bound === 'indeterminate') return summary ? MARGIN_INDETERMINATE_TITLE_SUMMARY : MARGIN_INDETERMINATE_TITLE
  if (bound === 'lower') return summary ? LOWER_TITLE_SUMMARY : LOWER_TITLE
  return summary ? BOUND_TITLE_SUMMARY : BOUND_TITLE
}

/**
 * o3d-7jfq: A LINEAR FIGURE CAN BE INDETERMINATE TOO, AND FOR A DIFFERENT REASON FROM MARGIN'S.
 *
 * Net Revenue, Profit and Avg Order were marked straight off `refundBasisComplete` — a boolean, so
 * the only two things they could say were "exact" and `≤`. But `≤` needs the unsubtracted credit to
 * be NON-NEGATIVE: a product credited +120 on the gross basis and −120 on it again has a signed
 * bucket of zero and a true figure that may be 120 ABOVE the published one. `netRevenueBound` is the
 * producer's verdict over the INTERVAL, and it distinguishes the third case these cells could not.
 */
const LINEAR_INDETERMINATE_TITLE = 'Direction not established: this product\u2019s unsubtracted credit has both positive and NEGATIVE entries, so the true figure may be either side of this one. The figure is shown; the relation is not claimed.'
const LINEAR_INDETERMINATE_TITLE_SUMMARY = 'Direction not established: the credit this period could not subtract has both positive and NEGATIVE entries, so the true figure may be either side of this one. The figure is shown; the relation is not claimed.'

function linearBoundTitle(bound: DerivedFigureBound, summary = false): string | undefined {
  if (bound === 'exact') return undefined
  if (bound === 'indeterminate') return summary ? LINEAR_INDETERMINATE_TITLE_SUMMARY : LINEAR_INDETERMINATE_TITLE
  if (bound === 'lower') return summary ? LOWER_TITLE_SUMMARY : LOWER_TITLE
  return summary ? BOUND_TITLE_SUMMARY : BOUND_TITLE
}

/**
 * o3d-iigc round 2 (Codex finding 1): A SUMMARY CARD IS THE FIGURE PEOPLE ACTUALLY READ, and on a
 * card an upper bound was indistinguishable from a measurement — the marks the table cells carry
 * were on the columns hardly anyone scrolls to, while the five cards above them printed the same
 * bounded totals as if they were exact.
 *
 * A bounded card therefore carries the table's own marks — the `≤`, and the bound colour INSTEAD
 * of any colouring that would read as a verdict — plus, because a card has no "Refunds (gross)"
 * column beside it to reveal how loose the bound is, the looseness in words underneath.
 */
function SummaryCard({ label, value, bound = 'exact', boundedBy, widthKnown = true, kind = 'linear', valueClass }: {
  label: string
  /** Already formatted: money through fmtBase, a percentage with its sign. */
  value: string
  /**
   * How this figure relates to the one a complete refund basis would have produced. o3d-iigc round 4
   * widened this from a boolean: `upper` and `indeterminate` are DIFFERENT claims and a card that
   * cannot tell them apart will print the wrong one.
   */
  bound?: DerivedFigureBound
  /** Formatted refund value the figure could not absorb — how loose the bound is. */
  boundedBy?: string
  /**
   * o3d-7jfq: WHETHER `boundedBy` IS ACTUALLY THE WIDTH. It is the two published bucket columns
   * added together, and that sum is the width of an upper bound only while no unplaced entry was
   * negative — which is exactly when the period's LINEAR verdict is `upper`. Where one was, +120 and −120 of
   * gross-basis credit have cancelled into a zero, and printing "£0.00 of refunds not subtracted"
   * beside a figure that may be £120 out would be the same defect wearing a number. The sentence is
   * then dropped for the one that says what is actually known.
   */
  widthKnown?: boolean
  /** Which case analysis produced `bound` — a ratio's and a linear figure's differ (o3d-7jfq). */
  kind?: 'linear' | 'ratio'
  /** Colouring that reads as a verdict on the figure. Dropped whenever the figure is not exact. */
  valueClass?: string
}) {
  const marked = bound !== 'exact'
  const title = (kind === 'ratio' ? marginBoundTitle : linearBoundTitle)(bound, true)
  return (
    <div className="rounded-md border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className={`text-xl font-bold ${marked ? 'text-orange-600' : valueClass ?? ''}`} title={title}>
        {value}{boundSuffix(bound)}
      </p>
      {marked && (
        <p className="text-[10px] leading-tight text-orange-600" title={title}>
          {boundDisclosureSentence(bound, boundedBy ?? '', widthKnown === true)}
        </p>
      )}
    </div>
  )
}

const TAB_FIELDS: Record<Tab, FieldDef[]> = {
  products: PRODUCT_FIELDS,
  shipments: SHIPMENT_FIELDS,
  details: DETAIL_FIELDS,
  invoices: INVOICE_FIELDS,
  refunds: REFUND_FIELDS,
  aging: AGING_FIELDS,
}

/**
 * o3d-8u4h round 3: the tabs THIS page owns, and the prefix its own saved views are stored under.
 *
 * All three stat pages write into the one `sales_stats_views` settings row and tell their views
 * apart by this prefix; the sales page has never used one, so its keys are stored bare. Derived
 * from TAB_FIELDS rather than written out again, so a tab added or retired here cannot leave the
 * ownership test naming a set of tabs that no longer matches the report.
 */
const TAB_KEYS = Object.keys(TAB_FIELDS) as Tab[]
const SAVED_VIEW_TAB_PREFIX = ''

const DEFAULT_COLS: Record<Tab, string[]> = {
  products: ['name', 'sku', 'barcode', 'mpn', 'qtySold', 'netQty', 'grossRevenue', 'discounts', 'netRevenue', 'cogs', 'grossProfit', 'marginPct', 'orderCount'],
  shipments: ['productName', 'orderNumber', 'trackingNumber', 'sku', 'barcode', 'mpn', 'customerName', 'salesRep', 'qty', 'shippingService', 'shippedAt'],
  details: ['productName', 'sku', 'barcode', 'mpn', 'customerName', 'salesRep', 'status', 'qty', 'totalBase', 'createdAt'],
  invoices: ['productName', 'orderNumber', 'invoiceNumber', 'invoicedAt', 'sku', 'customerName', 'salesRep', 'status', 'totalBase'],
  refunds: ['productName', 'orderNumber', 'creditNoteNumber', 'refundedAt', 'salesRep', 'qty', 'totalBase', 'pctOfSale', 'reason'],
  aging: ['orderNumber', 'customerName', 'salesRep', 'warehouse', 'createdAt', 'salesTotal', 'refundsTotal', 'netTotal', 'dueAmount', 'avgDso', 'overdue0_30', 'overdue31_60', 'overdue61_90', 'overdue91plus'],
}

// ---------------------------------------------------------------------------
// Filter helpers
// ---------------------------------------------------------------------------
const TEXT_OPERATORS = [
  { value: 'contains', label: 'contains' },
  { value: 'equals', label: 'equals' },
  { value: 'starts_with', label: 'starts with' },
  { value: 'not_contains', label: 'does not contain' },
]
const NUMBER_OPERATORS = [
  { value: '>', label: 'greater than' },
  { value: '>=', label: 'greater or equal' },
  { value: '<', label: 'less than' },
  { value: '<=', label: 'less or equal' },
  { value: '=', label: 'equals' },
  { value: '!=', label: 'not equals' },
]
const SELECT_OPERATORS = [
  { value: 'is', label: 'is' },
  { value: 'is_not', label: 'is not' },
]

function getOperators(fields: FieldDef[], fieldKey: string) {
  const f = fields.find((pf) => pf.key === fieldKey)
  if (f?.type === 'number') return NUMBER_OPERATORS
  if (f?.type === 'select') return SELECT_OPERATORS
  return TEXT_OPERATORS
}

function getFieldOptions(fields: FieldDef[], fieldKey: string) {
  return fields.find((pf) => pf.key === fieldKey)?.options
}

// ---------------------------------------------------------------------------
// Filter Dialog
// ---------------------------------------------------------------------------
function FilterDialog({ fields, rules, onApply, onClose }: { fields: FieldDef[]; rules: FilterRule[]; onApply: (rules: FilterRule[]) => void; onClose: () => void }) {
  const [local, setLocal] = useState<FilterRule[]>(rules.length ? [...rules] : [])

  function addRule() { setLocal((prev) => [...prev, { id: makeId(), field: fields[0].key, operator: 'contains', value: '' }]) }
  function removeRule(id: string) { setLocal((prev) => prev.filter((r) => r.id !== id)) }
  function updateRule(id: string, updates: Partial<FilterRule>) {
    setLocal((prev) => prev.map((r) => r.id === id ? { ...r, ...updates } : r))
  }

  return (
    <Dialog open onOpenChange={() => {}}><DialogContent showCloseButton={false} className="max-w-xl sm:max-w-xl">
      <DialogHeader><DialogTitle>Filters</DialogTitle></DialogHeader>
      <div className="space-y-3 min-h-[200px]">
        {local.map((rule) => {
          const ops = getOperators(fields, rule.field)
          const options = getFieldOptions(fields, rule.field)
          return (
            <div key={rule.id} className="flex items-center gap-2">
              <select value={rule.field} onChange={(e) => { const f = e.target.value; const newOps = getOperators(fields, f); updateRule(rule.id, { field: f, operator: newOps[0].value, value: '' }) }}
                className="h-8 rounded-md border border-input bg-background px-2 text-xs w-40">
                {fields.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
              </select>
              <select value={rule.operator} onChange={(e) => updateRule(rule.id, { operator: e.target.value })}
                className="h-8 rounded-md border border-input bg-background px-2 text-xs w-36">
                {ops.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
              {options ? (
                <select value={rule.value} onChange={(e) => updateRule(rule.id, { value: e.target.value })}
                  className="flex-1 h-8 rounded-md border border-input bg-background px-2 text-xs">
                  <option value="">Select…</option>
                  {options.map((o) => <option key={o} value={o}>{fields.find((f) => f.key === rule.field)?.optionLabel?.(o) ?? o}</option>)}
                </select>
              ) : (
                <Input value={rule.value} onChange={(e) => updateRule(rule.id, { value: e.target.value })}
                  placeholder="Value" className="flex-1 h-8 text-xs" />
              )}
              <button type="button" onClick={() => removeRule(rule.id)} className="text-destructive hover:text-destructive/80 shrink-0">
                <X className="h-4 w-4" />
              </button>
            </div>
          )
        })}
        <button type="button" onClick={addRule}
          className="w-full flex items-center justify-center gap-1 rounded-md border border-dashed border-input py-2 text-xs text-muted-foreground hover:text-foreground hover:border-foreground transition-colors">
          <Plus className="h-3 w-3" />Add Filter
        </button>
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={() => { onApply([]); onClose() }}>Reset</Button>
        <Button onClick={() => { onApply(local.filter((r) => r.value)); onClose() }}>Apply</Button>
      </DialogFooter>
    </DialogContent></Dialog>
  )
}

// ---------------------------------------------------------------------------
// Column Picker Dialog
// ---------------------------------------------------------------------------
function ColumnPickerDialog({ fields, visible, onApply, onClose }: { fields: FieldDef[]; visible: string[]; onApply: (cols: string[]) => void; onClose: () => void }) {
  const [local, setLocal] = useState<Set<string>>(new Set(visible))
  function toggle(key: string) { setLocal((prev) => { const n = new Set(prev); if (n.has(key)) n.delete(key); else n.add(key); return n }) }
  return (
    <Dialog open onOpenChange={() => {}}><DialogContent showCloseButton={false} className="max-w-sm sm:max-w-sm">
      <DialogHeader><DialogTitle>Columns</DialogTitle></DialogHeader>
      <div className="space-y-1 max-h-80 overflow-y-auto">
        {fields.map((f) => (
          <label key={f.key} className="flex items-center gap-2 text-sm cursor-pointer hover:bg-muted rounded px-2 py-1">
            <input type="checkbox" checked={local.has(f.key)} onChange={() => toggle(f.key)} className="rounded border-input" />
            {f.label}
          </label>
        ))}
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button onClick={() => { onApply(Array.from(local)); onClose() }}>Apply</Button>
      </DialogFooter>
    </DialogContent></Dialog>
  )
}

// ---------------------------------------------------------------------------
// Save View Dialog
// ---------------------------------------------------------------------------
function SaveViewDialog({ tab, columns, filters, onClose }: { tab: string; columns: string[]; filters: FilterRule[]; onClose: () => void }) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [name, setName] = useState('')
  function handleSave() {
    if (!name.trim()) return
    startTransition(async () => {
      await saveView({ id: makeId(), name, tab, columns, filters: filters.map((r) => ({ field: r.field, operator: r.operator, value: r.value })) })
      router.refresh()
      onClose()
    })
  }
  return (
    <Dialog open onOpenChange={() => {}}><DialogContent showCloseButton={false} className="max-w-sm sm:max-w-sm">
      <DialogHeader><DialogTitle>Save View</DialogTitle></DialogHeader>
      <div className="space-y-3">
        <div className="space-y-1.5"><Label>View Name</Label><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Top Products by Margin" className="h-9" autoFocus /></div>
        <p className="text-xs text-muted-foreground">Saves the current tab, visible columns, and active filters.</p>
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
        <Button onClick={handleSave} disabled={isPending || !name.trim()}>{isPending && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}Save</Button>
      </DialogFooter>
    </DialogContent></Dialog>
  )
}

/**
 * o3d-8u4h round 2: what a saved view could not bring with it, said out loud.
 *
 * A view saved before a column was renamed still names the old key, and a FILTER on a since-renamed
 * field rejects every row — so the operator used to get an empty report and no reason for it.
 */
function SavedViewNotice({ notice, onDismiss }: { notice: string; onDismiss: () => void }) {
  return (
    <div data-saved-view-notice="true" className="flex items-start gap-2 rounded-md border border-orange-300 bg-orange-50 dark:bg-orange-950/20 px-3 py-2 text-xs text-orange-900 dark:text-orange-200">
      <span className="flex-1">{notice}</span>
      <button type="button" onClick={onDismiss} className="shrink-0 text-orange-900/60 dark:text-orange-200/60 hover:text-orange-900 dark:hover:text-orange-200" aria-label="Dismiss">
        <X className="h-3 w-3" />
      </button>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Cell renderer helpers
// ---------------------------------------------------------------------------
function StatusBadge({ status }: { status: string }) {
  const cls = status === 'COMPLETED' || status === 'SHIPPED' ? 'bg-green-100 text-green-700'
    : status === 'REFUNDED' ? 'bg-red-100 text-red-700'
    : status === 'CANCELLED' ? 'bg-gray-100 text-gray-700'
    : status === 'Paid' ? 'bg-green-100 text-green-700'
    : status === 'Unpaid' ? 'bg-orange-100 text-orange-700'
    : 'bg-blue-100 text-blue-700'
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium ${cls}`}>{status}</span>
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
export function SalesStatsClient({ productStats, shipments, details, invoices, refunds, aging, savedViews }: Props) {
  const formatDateTime = useFormatDateTime()
  const fmtDate = (iso: string) => formatDateTime(iso, { day: 'numeric', month: 'short', year: 'numeric' })
  const baseCurrency = useBaseCurrency()
  const fmtBase = (value: number) => formatMoney(value, baseCurrency.symbol, baseCurrency.symbolPosition)
  const moneyLabel = (label: string) => `${label} (${baseCurrency.code})`
  const [tab, setTab] = useState<Tab>('products')
  const [filterRules, setFilterRules] = useState<FilterRule[]>([])
  const [visibleColsMap, setVisibleColsMap] = useState<Record<Tab, string[]>>({ ...DEFAULT_COLS })
  const [showFilterDialog, setShowFilterDialog] = useState(false)
  const [showColPicker, setShowColPicker] = useState(false)
  const [showSaveView, setShowSaveView] = useState(false)
  const [sortCol, setSortCol] = useState<string | null>(null)
  const [sortDir, setSortDir] = useState<SortDir>('desc')
  const [viewNotice, setViewNotice] = useState<string | null>(null)

  const { rows, summary } = productStats
  const fields = TAB_FIELDS[tab]
  const visibleCols = visibleColsMap[tab]
  // The saved views this page can actually load — the picker offers no other (o3d-8u4h round 3).
  const ownViews = ownedSavedViews(savedViews, SAVED_VIEW_TAB_PREFIX, TAB_KEYS)

  function setVisibleCols(cols: string[]) {
    setVisibleColsMap((prev) => ({ ...prev, [tab]: cols }))
  }

  function handleSort(key: string) {
    if (sortCol === key) setSortDir((d) => d === 'asc' ? 'desc' : 'asc')
    else { setSortCol(key); setSortDir('desc') }
  }

  function handleTabChange(t: Tab) {
    setTab(t); setFilterRules([]); setSortCol(null); setViewNotice(null)
  }

  // o3d-8u4h round 2: sanitised on the way in — COLUMNS AND FILTERS ALIKE. A rule on a field these
  // rows no longer carry reads as an unknown for every row, and an unknown answers no numeric
  // comparison, so the rule rejects every row and the operator sees an unexplained empty report.
  function loadView(view: SavedView) {
    // o3d-8u4h round 3: THE STORED TAB IS VALIDATED BEFORE IT INDEXES ANYTHING. One settings row
    // holds all three pages' views, and this picker used to offer every one of them and then read
    // `TAB_FIELDS[view.tab]` — `undefined` for a purchase or inventory view, and `sanitiseSavedView`
    // maps over it, so a legitimate `po_aging` view took the whole Sales page down with a TypeError.
    // The picker below is filtered to this page's own views, and this refuses the rest by NAME
    // rather than by trusting the list that produced the click: props can be a revision behind, and
    // a guard nothing can reach is a guard no test can exercise.
    const t = resolveSavedViewTab(view.tab, SAVED_VIEW_TAB_PREFIX, TAB_KEYS)
    if (t === null) { setViewNotice(foreignSavedViewNotice(view.name, view.tab)); return }
    const clean = sanitiseSavedView({ name: view.name, columns: view.columns, filters: view.filters }, TAB_FIELDS[t])
    setTab(t)
    // COLUMNS ARE PUT INTO STATE VERBATIM, AND FILTERED AT EVERY RENDER PATH INSTEAD. Deliberate,
    // and the reason is that there must be exactly ONE rule about a key this tab cannot render.
    // Sanitising here as well would make the per-render-path filters unreachable — dead guards that
    // no test can exercise and the next reviewer has to take on trust — while the render paths are
    // where the invariant actually lives: header, body and totals row must read the SAME list. The
    // notice below still names the columns that will not appear, so the reader is told either way.
    setVisibleColsMap((prev) => ({ ...prev, [t]: view.columns }))
    setFilterRules(clean.filters.map((f) => ({ ...f, id: makeId() })))
    setSortCol(null)
    setViewNotice(clean.notice)
  }

  // Generic filter + sort for any tab data. o3d-iigc round 2: the rules live in
  // lib/analytics/table-filter-sort so a WITHHELD figure (a null net total, an unestablished % of
  // sale) is not sorted or filtered as if it were zero — on any of the six tabs, or on the two
  // sibling stat pages that share the module.
  function filterAndSort<T extends object>(data: T[]): T[] {
    return filterAndSortRows(data, filterRules, sortCol, sortDir)
  }

  // How loose the bounded summary figures are: every refund the ex-VAT revenue could not absorb,
  // which is exactly the two columns the products table reports beside the figure. Rounded once,
  // here, because both totals are themselves sums of rounded rows.
  // The verdict for the figures that move ONE-FOR-ONE with net revenue. Avg Margin does NOT use it —
  // it carries its own, because a ratio's error can run the other way (o3d-iigc round 4).
  //
  // o3d-7jfq: READ, not derived. This was `!summary.refundBasisComplete ? 'upper' : 'exact'`, which
  // could only ever say `≤` — a boolean has no third value — so a period whose unsubtracted credit
  // contains a negative entry printed a ceiling it does not have. The producer forms the interval.
  const summaryLinearBound: DerivedFigureBound = summary.netRevenueBound
  // The WIDTH — sound only while the linear verdict is `upper`; see SummaryCard.widthKnown.
  const summaryWidthKnown = summaryLinearBound === 'upper'
  const summaryBoundedBy = fmtBase(Math.round((summary.totalRefundsGrossBasis + summary.totalRefundsUnknownBasis + summary.unattributedRefunds + summary.unattributedRefundsUnconverted) * 100) / 100)
  const unattributedNote = unattributedRefundNote(
    summary.unattributedRefunds ? fmtBase(summary.unattributedRefunds) : null,
    summary.unattributedRefundsUnconverted ? fmtBase(summary.unattributedRefundsUnconverted) : null,
  )

  // Filtered data per tab
  const filteredProducts = filterAndSort(rows)
  const filteredShipments = filterAndSort(shipments)
  const filteredDetails = filterAndSort(details)
  const filteredInvoices = filterAndSort(invoices)
  const filteredRefunds = filterAndSort(refunds)
  const filteredAging = filterAndSort(aging)

  // Column header renderer
  function ColHeader({ colKey, label, align }: { colKey: string; label: string; align?: 'right' | 'left' }) {
    return (
      <TableHead className={`text-xs cursor-pointer hover:text-foreground select-none ${align === 'right' ? 'text-right' : 'text-left'}`}
        onClick={() => handleSort(colKey)}>
        <span className="inline-flex items-center gap-0.5">{label}{sortCol === colKey && (sortDir === 'asc' ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />)}</span>
      </TableHead>
    )
  }

  // Product tab column renderers (special formatting)
  const productColRenderers: Record<string, { label: string; align: 'left' | 'right'; render: (r: SalesStatRow) => React.ReactNode; footer?: () => React.ReactNode }> = {
    sku: { label: 'SKU', align: 'left', render: (r) => r.productId.startsWith('deleted:') ? <span className="text-xs text-muted-foreground">—</span> : <ProductLink productId={r.productId} sku={r.sku} name="" />, footer: () => <span>Totals</span> },
    name: { label: 'Name', align: 'left', render: (r) => <ProductIdentity name={r.name} className="min-w-40" /> },
    type: { label: 'Type', align: 'left', render: (r) => <span className="text-xs">{r.type}</span> },
    stockUnit: { label: 'Unit', align: 'left', render: (r) => <span className="text-xs">{r.stockUnit}</span> },
    barcode: { label: 'Barcode', align: 'left', render: (r) => <span className="text-xs font-mono">{r.barcode ?? '—'}</span> },
    mpn: { label: 'MPN', align: 'left', render: (r) => <span className="text-xs font-mono">{r.mpn ?? '—'}</span> },
    lifecycleStatus: { label: 'Status', align: 'left', render: (r) => <span className="text-xs">{lifecycleLabel(r.lifecycleStatus)}</span> },
    qtySold: { label: 'Sold', align: 'right', render: (r) => <span className="tabular-nums text-xs">{r.qtySold}</span>, footer: () => <span className="tabular-nums">{summary.totalQtySold}</span> },
    qtyRefunded: { label: 'Refunded', align: 'right', render: (r) => <span className="tabular-nums text-xs text-orange-600">{r.qtyRefunded > 0 ? r.qtyRefunded : '—'}</span> },
    netQty: { label: 'Net Qty', align: 'right', render: (r) => <span className="tabular-nums text-xs font-medium">{r.netQty}</span> },
    grossRevenue: { label: moneyLabel('Gross Rev'), align: 'right', render: (r) => <span className="tabular-nums text-xs font-mono">{fmtBase(r.grossRevenue)}</span>, footer: () => <span className="tabular-nums font-mono">{fmtBase(summary.totalGrossRevenue)}</span> },
    discounts: { label: moneyLabel('Discounts'), align: 'right', render: (r) => <span className="tabular-nums text-xs font-mono text-destructive">{r.discounts > 0 ? fmtBase(r.discounts) : '—'}</span>, footer: () => <span className="tabular-nums font-mono text-destructive">{fmtBase(summary.totalDiscounts)}</span> },
    refunds: { label: moneyLabel('Refunds'), align: 'right', render: (r) => <span className="tabular-nums text-xs font-mono text-orange-600" title="Refund value on the NET basis — the only credit that is the same unit as this row's ex-VAT revenue">{r.refunds > 0 ? fmtBase(r.refunds) : '—'}</span>, footer: () => <span className="tabular-nums font-mono text-orange-600">{fmtBase(summary.totalRefunds)}</span> },
    refundsGrossBasis: { label: moneyLabel('Refunds (gross)'), align: 'right', render: (r) => <span className="tabular-nums text-xs font-mono text-orange-600" title="Refund value recorded on the GROSS basis — not comparable with this row's ex-VAT revenue, so it is excluded from it">{r.refundsGrossBasis > 0 ? fmtBase(r.refundsGrossBasis) : '—'}</span>, footer: () => <span className="tabular-nums font-mono text-orange-600">{fmtBase(summary.totalRefundsGrossBasis)}</span> },
    refundsUnknownBasis: { label: moneyLabel('Refunds (basis ?)'), align: 'right', render: (r) => <span className="tabular-nums text-xs font-mono text-orange-600" title="Refund value whose basis was never proved — excluded from net revenue rather than guessed at">{r.refundsUnknownBasis > 0 ? fmtBase(r.refundsUnknownBasis) : '—'}</span>, footer: () => <span className="tabular-nums font-mono text-orange-600">{fmtBase(summary.totalRefundsUnknownBasis)}</span> },
    // o3d-iigc: when the row's refunds could not all be placed on the net basis, this figure and
    // everything derived from it are UPPER BOUNDS — marked, not presented as exact.
    netRevenue: { label: moneyLabel('Net Revenue'), align: 'right', render: (r) => <span className={`tabular-nums text-xs font-mono font-medium ${r.netRevenueBound === 'exact' ? '' : 'text-orange-600'}`} title={linearBoundTitle(r.netRevenueBound)}>{fmtBase(r.netRevenue)}{boundSuffix(r.netRevenueBound)}</span>, footer: () => <span className={`tabular-nums font-mono ${summary.netRevenueBound === 'exact' ? '' : 'text-orange-600'}`} title={linearBoundTitle(summary.netRevenueBound, true)}>{fmtBase(summary.totalNetRevenue)}{boundSuffix(summary.netRevenueBound)}</span> },
    cogs: { label: moneyLabel('COGS'), align: 'right', render: (r) => <span className="tabular-nums text-xs font-mono text-muted-foreground">{r.cogs > 0 ? fmtBase(r.cogs) : '—'}</span>, footer: () => <span className="tabular-nums font-mono text-muted-foreground">{fmtBase(summary.totalCogs)}</span> },
    // A bounded profit/margin DROPS the green/red colouring: that colouring reads as a verdict, and
    // an upper bound does not support one.
    grossProfit: { label: moneyLabel('Profit'), align: 'right', render: (r) => <span className={`tabular-nums text-xs font-mono ${r.grossProfitBound !== 'exact' ? 'text-orange-600' : r.grossProfit >= 0 ? 'text-green-600' : 'text-destructive'}`} title={linearBoundTitle(r.grossProfitBound)}>{fmtBase(r.grossProfit)}{boundSuffix(r.grossProfitBound)}</span>, footer: () => <span className={`tabular-nums font-mono ${summary.grossProfitBound === 'exact' ? 'text-green-600' : 'text-orange-600'}`} title={linearBoundTitle(summary.grossProfitBound, true)}>{fmtBase(summary.totalGrossProfit)}{boundSuffix(summary.grossProfitBound)}</span> },
    // o3d-iigc round 4: Margin reads marginPctBound, NOT refundBasisComplete. o3d-7jfq: and the
    // other three read netRevenueBound for the same reason one step on — moving one-for-one with
    // net revenue makes them the SAME kind of figure, not an EXACT one, and the flag they used to
    // read cannot say which side of them the truth is on.
    marginPct: { label: 'Margin', align: 'right', render: (r) => <span className={`tabular-nums text-xs ${r.marginPctBound !== 'exact' ? 'text-orange-600' : r.marginPct < 0 ? 'text-destructive' : ''}`} title={marginBoundTitle(r.marginPctBound)}>{r.marginPct}%{boundSuffix(r.marginPctBound)}</span>, footer: () => <span className={`tabular-nums ${summary.avgMarginPctBound !== 'exact' ? 'text-orange-600' : ''}`} title={marginBoundTitle(summary.avgMarginPctBound, true)}>{summary.avgMarginPct}%{boundSuffix(summary.avgMarginPctBound)}</span> },
    orderCount: { label: 'Orders', align: 'right', render: (r) => <span className="tabular-nums text-xs text-muted-foreground">{r.orderCount}</span>, footer: () => <span className="tabular-nums text-muted-foreground">{summary.totalOrders}</span> },
    avgOrderValue: { label: moneyLabel('Avg Order'), align: 'right', render: (r) => <span className={`tabular-nums text-xs font-mono ${r.netRevenueBound === 'exact' ? '' : 'text-orange-600'}`} title={linearBoundTitle(r.netRevenueBound)}>{fmtBase(r.avgOrderValue)}{boundSuffix(r.netRevenueBound)}</span>, footer: () => <span className={`tabular-nums font-mono ${summary.netRevenueBound === 'exact' ? '' : 'text-orange-600'}`} title={linearBoundTitle(summary.netRevenueBound, true)}>{fmtBase(summary.avgOrderValue)}{boundSuffix(summary.netRevenueBound)}</span> },
    salesPrice: { label: moneyLabel('List Price'), align: 'right', render: (r) => <span className="tabular-nums text-xs font-mono">{r.salesPrice != null ? fmtBase(r.salesPrice) : '—'}</span> },
    weight: { label: 'Weight', align: 'right', render: (r) => <span className="tabular-nums text-xs">{r.weight != null ? `${r.weight}kg` : '—'}</span> },
    currentStock: { label: 'On Hand', align: 'right', render: (r) => <span className="tabular-nums text-xs">{r.currentStock}</span> },
    reservedQty: { label: 'Allocated', align: 'right', render: (r) => <span className={`tabular-nums text-xs ${r.reservedQty > 0 ? 'text-orange-600' : 'text-muted-foreground'}`}>{r.reservedQty > 0 ? r.reservedQty : '—'}</span> },
    availableStock: { label: 'Available', align: 'right', render: (r) => <span className={`tabular-nums text-xs font-medium ${r.availableStock <= 0 ? 'text-destructive' : ''}`}>{r.availableStock}</span> },
  }

  // Generic cell renderer for non-product tabs
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function renderCell(row: any, key: string, tabKey: Tab): React.ReactNode {
    const v = row[key]

    // Special renderers by tab + key
    if (tabKey === 'shipments') {
      if (key === 'productName') return row.productId ? <ProductLink productId={row.productId} sku="" name={row.productName} /> : <ProductIdentity name={row.productName} className="min-w-40" />
      if (key === 'orderNumber') return <Link href={`/sales/${row.orderId}`} className="hover:underline font-mono text-xs">{row.orderNumber}</Link>
      if (key === 'shippedAt') return <span className="text-xs text-muted-foreground">{fmtDate(v)}</span>
      if (key === 'totalBase') return <span className="tabular-nums text-xs font-mono">{fmtBase(v)}</span>
      if (key === 'qty') return <span className="tabular-nums text-xs">{v}</span>
    }
    if (tabKey === 'details') {
      if (key === 'productName') return row.productId ? <ProductLink productId={row.productId} sku="" name={row.productName} /> : <ProductIdentity name={row.productName} className="min-w-40" />
      if (key === 'orderNumber') return <Link href={`/sales/${row.orderId}`} className="hover:underline font-mono text-xs">{row.orderNumber}</Link>
      if (key === 'status') return <StatusBadge status={v} />
      if (key === 'totalBase') return <span className="tabular-nums text-xs font-mono">{fmtBase(v)}</span>
      if (key === 'qty') return <span className="tabular-nums text-xs">{v}</span>
      if (key === 'createdAt') return <span className="text-xs text-muted-foreground">{fmtDate(v)}</span>
    }
    if (tabKey === 'invoices') {
      if (key === 'productName') return row.productId ? <ProductLink productId={row.productId} sku="" name={row.productName} /> : <ProductIdentity name={row.productName} className="min-w-40" />
      if (key === 'orderNumber') return <Link href={`/sales/${row.orderId}`} className="hover:underline font-mono text-xs">{row.orderNumber}</Link>
      if (key === 'invoicedAt') return <span className="text-xs text-muted-foreground" title={row.invoicedAtApproximate ? 'Approximate: no invoice or paid date is stored, so this is the order date' : undefined}>{row.invoicedAtApproximate ? '≈ ' : ''}{fmtDate(v)}</span>
      if (key === 'status') return row.paidAt ? <StatusBadge status="Paid" /> : <StatusBadge status="Unpaid" />
      if (key === 'balance') return <span className="tabular-nums text-xs font-mono">{row.balanceBound === 'indeterminate' ? '≈ ' : row.balanceBound === 'upper' ? '≤ ' : ''}{fmtBase(v)}</span>
      if (key === 'totalBase') return <span className="tabular-nums text-xs font-mono">{fmtBase(v)}</span>
      if (key === 'qty') return <span className="tabular-nums text-xs">{v}</span>
    }
    if (tabKey === 'refunds') {
      if (key === 'productName') return row.productId ? <ProductLink productId={row.productId} sku="" name={row.productName} /> : <ProductIdentity name={row.productName} className="min-w-40" />
      if (key === 'orderNumber') return <Link href={`/sales/${row.orderId}`} className="hover:underline font-mono text-xs">{row.orderNumber}</Link>
      if (key === 'refundedAt') return <span className="text-xs text-muted-foreground">{fmtDate(v)}</span>
      if (key === 'totalBase') return <span className="tabular-nums text-xs font-mono text-destructive">{fmtBase(v)}</span>
      // o3d-lvk: what the credit's stored total MEANS, rendered the same way the aging tab renders
      // `netTotalBasis`. It is the stated cause of the dash in `% of Sale` below, so the reader is
      // not left with an unexplained gap when they are not hovering.
      if (key === 'totalsBasis') return <span className="text-xs text-muted-foreground">{v}</span>
      // o3d-iigc: null means the credit's basis is unproven (or no comparable order total exists),
      // so no proportion is established. A 0% here would read as "refunded nothing".
      if (key === 'pctOfSale') return v == null ? <span className="text-xs text-muted-foreground" title="No proportion is established: this credit's basis is unproven, so there is no order total it is comparable with">—</span> : <span className="tabular-nums text-xs text-muted-foreground">{v}%</span>
      if (key === 'qty') return <span className="tabular-nums text-xs">{v}</span>
    }
    if (tabKey === 'aging') {
      if (key === 'orderNumber') return <Link href={`/sales/${row.orderId}`} className="hover:underline font-mono text-xs">{row.orderNumber}</Link>
      if (key === 'createdAt') return <span className="text-xs text-muted-foreground">{fmtDate(v)}</span>
      if (key === 'salesTotal') return <span className="tabular-nums text-xs font-mono font-medium">{fmtBase(v)}</span>
      // o3d-iigc: withheld when the order's credits are not all on one proven basis. The gross
      // invoice total minus a NET credit understated the credit by its VAT; a mixed set is not a
      // subtraction at all. Neither is converted, so the figure is refused rather than invented.
      if (key === 'netTotal') return v == null
        ? <span className="text-xs text-muted-foreground" title={`Withheld: this order's credits are not all on one proven basis (${row.netTotalBasis}), and converting between bases needs a rate that is not recoverable`}>—</span>
        : <span className="tabular-nums text-xs font-mono font-medium" title={row.netTotalBasis === 'NET' ? 'Ex-VAT: this order\u2019s credits are on the NET basis, so the figure is the ex-VAT order total less them' : row.netTotalBasis === 'GROSS' ? 'VAT-inclusive: this order\u2019s credits are on the GROSS basis' : undefined}>{fmtBase(v)}</span>
      if (key === 'netTotalBasis') return <span className="text-xs text-muted-foreground">{v}</span>
      if (key === 'refundsTotal') return <span className="tabular-nums text-xs font-mono text-orange-600">{v > 0 ? fmtBase(v) : '—'}</span>
      if (key === 'dueAmount') return <span className={`tabular-nums text-xs font-mono ${v > 0.01 || row.dueBound === 'indeterminate' ? 'text-orange-600 font-medium' : ''}`}>{v > 0.01 || row.dueBound === 'indeterminate' ? `${row.dueBound === 'indeterminate' ? '≈ ' : row.dueBound === 'upper' ? '≤ ' : ''}${fmtBase(v)}` : '—'}</span>
      if (key === 'avgDso') return <span className="tabular-nums text-xs text-muted-foreground">{v > 0 ? `${v}d` : '—'}</span>
      if (key === 'overdue0_30') return <span className="tabular-nums text-xs font-mono">{v > 0 ? `${receivableBoundPrefix(row.dueBound)}${fmtBase(v)}` : '—'}</span>
      if (key === 'overdue31_60') return <span className={`tabular-nums text-xs font-mono ${v > 0 ? 'text-orange-600' : ''}`}>{v > 0 ? `${receivableBoundPrefix(row.dueBound)}${fmtBase(v)}` : '—'}</span>
      if (key === 'overdue61_90') return <span className={`tabular-nums text-xs font-mono ${v > 0 ? 'text-orange-600 font-medium' : ''}`}>{v > 0 ? `${receivableBoundPrefix(row.dueBound)}${fmtBase(v)}` : '—'}</span>
      if (key === 'overdue91plus') return <span className={`tabular-nums text-xs font-mono ${v > 0 ? 'text-destructive font-medium' : ''}`}>{v > 0 ? `${receivableBoundPrefix(row.dueBound)}${fmtBase(v)}` : '—'}</span>
    }

    // Default
    if (v == null) return <span className="text-xs text-muted-foreground">—</span>
    if (typeof v === 'number') return <span className="tabular-nums text-xs">{v}</span>
    return <span className="text-xs">{String(v)}</span>
  }

  function isRightAligned(key: string): boolean {
    const f = fields.find((fd) => fd.key === key)
    if (f?.type === 'number') return true
    if (['totalBase', 'balance', 'qty', 'salesTotal', 'refundsTotal', 'netTotal', 'dueAmount', 'avgDso', 'overdue0_30', 'overdue31_60', 'overdue61_90', 'overdue91plus', 'pctOfSale'].includes(key)) return true
    return false
  }

  // Render helper for non-product tabs (not a component — avoids re-creation during render)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function renderGenericTable(data: any[], tabKey: Tab, emptyMsg: string) {
    // o3d-8u4h round 2: ONLY THE COLUMNS THIS TAB STILL HAS, filtered ONCE for both loops below.
    //
    // Round 1 claimed this fix was global and applied it to the purchase page alone. Here the
    // header still skipped a key it had no field definition for while the BODY emitted a cell for
    // it, so one stale key from a saved view shifted every column after it one place left and the
    // figures were read under the wrong headings.
    const cols = presentColumns(visibleColsMap[tabKey], TAB_FIELDS[tabKey])
    return (
      <div className="rounded-md border">
        <div className="flex items-center justify-between px-3 py-1.5 bg-muted/30 border-b">
          <span className="text-xs text-muted-foreground">{data.length} rows</span>
        </div>
        <Table className="min-w-[700px]" containerClassName="max-h-[calc(100vh-20rem)]">
          <TableHeader className="bg-muted/50">
            <TableRow>
              {cols.map((key) => {
                // `cols` was filtered against this same field list, so the lookup cannot miss; the
                // guard is the type narrowing, not a second, divergent skip rule.
                const f = TAB_FIELDS[tabKey].find((fd) => fd.key === key)
                if (!f) return null
                return <ColHeader key={key} colKey={key} label={f.label} align={isRightAligned(key) ? 'right' : 'left'} />
              })}
            </TableRow>
          </TableHeader>
          <TableBody className="divide-y">
            {data.map((row, i) => (
              <TableRow key={row.id ?? row.orderId ?? row.receiptLineId ?? i}>
                {cols.map((key) => (
                  <TableCell key={key} className={isRightAligned(key) ? 'text-right' : ''}>{renderCell(row, key, tabKey)}</TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {data.length === 0 && <p className="text-center text-sm text-muted-foreground py-8">{emptyMsg}</p>}
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <StatPageHeader title="Sales Statistics" period="all dates (no date filter is applied)" />

      {/* Summary cards. Three of the five are derived from net revenue, so when a refund could not
          be placed on the net basis they are UPPER BOUNDS and say so (o3d-iigc round 2). COGS and
          Orders/Qty are basis-independent — quantity nets off every refund line whatever its
          basis — so they are never marked. */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        <SummaryCard label="Net Revenue" value={fmtBase(summary.totalNetRevenue)} bound={summaryLinearBound} boundedBy={summaryBoundedBy} widthKnown={summaryWidthKnown} />
        <SummaryCard label="COGS" value={fmtBase(summary.totalCogs)} />
        <SummaryCard label="Gross Profit" value={fmtBase(summary.totalGrossProfit)} bound={summary.grossProfitBound} boundedBy={summaryBoundedBy} widthKnown={summary.grossProfitBound === 'upper'} valueClass="text-green-600" />
        {/* o3d-iigc round 4: Avg Margin takes its OWN verdict, not the period's linear one. */}
        <SummaryCard label="Avg Margin" value={`${summary.avgMarginPct}%`} bound={summary.avgMarginPctBound} boundedBy={summaryBoundedBy} widthKnown={summaryWidthKnown} kind="ratio" />
        <SummaryCard label="Orders / Qty" value={`${summary.totalOrders} / ${summary.totalQtySold}`} />
      </div>

      <p className="text-xs text-muted-foreground">
        Revenue is goods sold, excluding VAT, after discounts, on orders the shop took in the period. Shipping is not in it.
        Duty and fees charged to customers (not sales): {fmtBase(summary.totalDutyAndFees)}.
        Gift cards sold (not sales, and not in revenue, quantities or order counts): {fmtBase(summary.totalGiftCards)}.
      </p>

      {summary.profitExcludedOrders > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="profit-excludes-historical-note">
          {historicalOrdersNote(summary.profitExcludedOrders)} Revenue, orders and quantities include them.
        </p>
      )}

      {estimatedCostNote(summary.estimatedCostOrders, summary.unknownCostOrders) && (
        <p className="text-xs text-muted-foreground" data-testid="estimated-cost-note">
          {estimatedCostNote(summary.estimatedCostOrders, summary.unknownCostOrders)}
        </p>
      )}

      {unattributedNote && (
        <p className="text-xs text-orange-600" data-testid="unattributed-refund-note">{unattributedNote}</p>
      )}

      {/* Tabs + actions */}
      <div className="border-b">
        <div className="flex items-center gap-1 overflow-x-auto overflow-y-hidden">
          {TABS.map((t) => (
            <button key={t.key} type="button"
              className={`shrink-0 px-3 sm:px-4 py-2 text-sm font-medium border-b-2 transition-colors -mb-px ${tab === t.key ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground'}`}
              onClick={() => handleTabChange(t.key)}>{t.label}</button>
          ))}
          <div className="ml-auto flex shrink-0 items-center gap-1.5 pb-1 pl-2">
            {ownViews.length > 0 && (
              // The `find` deliberately searches the FULL list, not `ownViews`: an id this page does
              // not own must reach `loadView` and be refused there with a sentence, rather than
              // silently doing nothing.
              <select onChange={(e) => { const v = savedViews.find((sv) => sv.id === e.target.value); if (v) loadView(v); e.target.value = '' }}
                className="h-7 rounded-md border border-input bg-background px-2 text-xs" defaultValue="">
                <option value="" disabled>Saved Views…</option>
                {ownViews.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
              </select>
            )}
            <Button variant={filterRules.length > 0 ? 'default' : 'outline'} size="sm" className="h-7 text-xs" onClick={() => setShowFilterDialog(true)}>
              <Filter className="h-3 w-3 mr-0.5" />Filter{filterRules.length > 0 ? ` (${filterRules.length})` : ''}
            </Button>
            <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setShowColPicker(true)}>
              <Settings2 className="h-3 w-3 mr-0.5" />Columns
            </Button>
            <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setShowSaveView(true)}>
              <Save className="h-3 w-3 mr-0.5" />Save View
            </Button>
            <ExportLink href={`/api/export/analytics?type=${tab}`} className="inline-flex items-center gap-0.5 rounded-md border border-input bg-background px-2 h-7 text-xs font-medium hover:bg-muted">
              <Download className="h-3 w-3" />CSV
            </ExportLink>
          </div>
        </div>
      </div>

      {viewNotice && <SavedViewNotice notice={viewNotice} onDismiss={() => setViewNotice(null)} />}

      {/* Products tab with dynamic columns + footer. o3d-8u4h round 2: filtered ONCE, before all
          three loops, against the renderer map — which is what these loops can actually draw. */}
      {tab === 'products' && (() => {
        const cols = presentColumnKeys(visibleCols, Object.keys(productColRenderers))
        return (
        <div className="rounded-md border">
          <div className="flex items-center justify-between px-3 py-1.5 bg-muted/30 border-b">
            <span className="text-xs text-muted-foreground">{filteredProducts.length} of {rows.length} products</span>
          </div>
          <Table className="min-w-[700px]" containerClassName="max-h-[calc(100vh-22rem)]">
            <TableHeader className="bg-muted/50">
              <TableRow>
                {cols.map((key) => {
                  const col = productColRenderers[key]
                  return <ColHeader key={key} colKey={key} label={col.label} align={col.align === 'right' ? 'right' : 'left'} />
                })}
              </TableRow>
            </TableHeader>
            <TableBody className="divide-y">
              {filteredProducts.map((r) => (
                <TableRow key={r.productId}>
                  {cols.map((key) => {
                    const col = productColRenderers[key]
                    return <TableCell key={key} className={col.align === 'right' ? 'text-right whitespace-nowrap' : ''}>{col.render(r)}</TableCell>
                  })}
                </TableRow>
              ))}
            </TableBody>
            <tfoot className="border-t bg-muted/30 text-sm font-medium">
              <tr>
                {cols.map((key) => {
                  const col = productColRenderers[key]
                  return <td key={key} className={`px-3 py-2 ${col.align === 'right' ? 'text-right' : ''}`}>{col.footer?.() ?? ''}</td>
                })}
              </tr>
            </tfoot>
          </Table>
          {filteredProducts.length === 0 && <StatEmptyState filtered={rows.length > 0} />}
        </div>
        )
      })()}

      {/* Other tabs — generic filterable/sortable tables */}
      {tab === 'shipments' && renderGenericTable(filteredShipments, 'shipments', 'No shipments found.')}
      {tab === 'details' && renderGenericTable(filteredDetails, 'details', 'No invoiced sales details found.')}
      {tab === 'invoices' && renderGenericTable(filteredInvoices, 'invoices', 'No invoices found.')}
      {tab === 'refunds' && renderGenericTable(filteredRefunds, 'refunds', 'No refunds found.')}
      {tab === 'aging' && renderGenericTable(filteredAging, 'aging', 'No invoice data found.')}

      {/* Dialogs */}
      {showFilterDialog && <FilterDialog fields={fields} rules={filterRules} onApply={setFilterRules} onClose={() => setShowFilterDialog(false)} />}
      {showColPicker && <ColumnPickerDialog fields={fields} visible={visibleCols} onApply={setVisibleCols} onClose={() => setShowColPicker(false)} />}
      {/* o3d-8u4h round 2: validated on SAVE as well as on load — a dead key should not be written
          back into the saved row to be re-read by the next reader. */}
      {showSaveView && <SaveViewDialog tab={tab} columns={presentColumns(visibleCols, fields)} filters={filterRules.filter((r) => fields.some((f) => f.key === r.field))} onClose={() => setShowSaveView(false)} />}
    </div>
  )
}
