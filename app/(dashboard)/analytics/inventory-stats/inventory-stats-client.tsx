'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Filter, X, Plus, ArrowUp, ArrowDown, Download, Settings2, Save, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { StatPageHeader, StatEmptyState } from '../_components/stat-page-header'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { ProductLink } from '@/components/inventory/product-link'
import { statusSpec } from '@/lib/ui/status'
import type { StockOnHandRow, StockMovementRow, StockAllocationRow, ReorderRow } from '@/app/actions/inventory-stats'
import { saveView, type SavedView } from '@/app/actions/sales-stats'
import { useBaseCurrency } from '@/components/providers/base-currency-provider'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { formatMoney } from '@/lib/utils'
import { filterAndSortRows, presentColumns, presentColumnKeys, sanitiseSavedView, resolveSavedViewTab, ownedSavedViews, foreignSavedViewNotice } from '@/lib/analytics/table-filter-sort'
import { statExportHref } from '@/lib/analytics/stat-view-export'

type Tab = 'onhand' | 'movements' | 'allocations' | 'reorder'
type FilterRule = { id: string; field: string; operator: string; value: string }
type SortDir = 'asc' | 'desc'
const lifecycleLabel = (status: string) => statusSpec('productLifecycle', status).label

type FieldDef = { key: string; label: string; type: 'text' | 'number' | 'select'; options?: string[]; optionLabel?: (option: string) => string }

type Props = {
  stockOnHand: StockOnHandRow[]
  movements: StockMovementRow[]
  allocations: StockAllocationRow[]
  reorder: ReorderRow[]
  savedViews: SavedView[]
}

const TABS: { key: Tab; label: string }[] = [
  { key: 'onhand', label: 'Stock on Hand' },
  { key: 'movements', label: 'Stock Movement' },
  { key: 'allocations', label: 'Stock Allocations' },
  { key: 'reorder', label: 'Reorder Inventory' },
]

function makeId() { return Math.random().toString(36).slice(2, 8) }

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
// Field definitions per tab
// ---------------------------------------------------------------------------
const ONHAND_FIELDS: FieldDef[] = [
  { key: 'sku', label: 'SKU', type: 'text' },
  { key: 'name', label: 'Product Name', type: 'text' },
  { key: 'type', label: 'Product Type', type: 'select', options: ['SIMPLE', 'VARIANT', 'KIT', 'BOM'] },
  { key: 'barcode', label: 'Barcode', type: 'text' },
  { key: 'mpn', label: 'MPN', type: 'text' },
  { key: 'warehouseCode', label: 'Warehouse', type: 'text' },
  { key: 'lifecycleStatus', label: 'Status', type: 'select', options: ['DRAFT', 'ACTIVE', 'EOL', 'ARCHIVED', 'COMPONENT'], optionLabel: lifecycleLabel },
  { key: 'quantity', label: 'Quantity', type: 'number' },
  { key: 'reservedQty', label: 'Reserved', type: 'number' },
  { key: 'available', label: 'Available', type: 'number' },
  { key: 'inventoryValue', label: 'Value', type: 'number' },
  { key: 'stockUnit', label: 'Stock Unit', type: 'text' },
]

const MOVEMENT_FIELDS: FieldDef[] = [
  { key: 'type', label: 'Type', type: 'select', options: ['PURCHASE_RECEIPT', 'WMS_RECEIPT_RECONCILIATION', 'SALE_DISPATCH', 'RETURN_INBOUND', 'TRANSFER_OUT', 'TRANSFER_IN', 'ADJUSTMENT', 'PURCHASE_REVERSAL', 'PRODUCTION_IN', 'PRODUCTION_OUT', 'OPENING_STOCK'] },
  { key: 'sku', label: 'SKU', type: 'text' },
  { key: 'productName', label: 'Product Name', type: 'text' },
  { key: 'fromWarehouse', label: 'From Warehouse', type: 'text' },
  { key: 'toWarehouse', label: 'To Warehouse', type: 'text' },
  { key: 'qty', label: 'Quantity', type: 'number' },
  { key: 'unitCostBase', label: 'Unit Cost (Base)', type: 'number' },
  { key: 'totalValueBase', label: 'Value (Base)', type: 'number' },
  { key: 'note', label: 'Note', type: 'text' },
  { key: 'createdAt', label: 'Date', type: 'text' },
]

const ALLOCATION_FIELDS: FieldDef[] = [
  { key: 'sku', label: 'SKU', type: 'text' },
  { key: 'productName', label: 'Product Name', type: 'text' },
  { key: 'warehouseCode', label: 'Warehouse', type: 'text' },
  { key: 'totalStock', label: 'Total Stock', type: 'number' },
  { key: 'reservedQty', label: 'Reserved', type: 'number' },
  { key: 'available', label: 'Available', type: 'number' },
  { key: 'pendingOrders', label: 'Pending Orders', type: 'number' },
]

const REORDER_FIELDS: FieldDef[] = [
  { key: 'sku', label: 'SKU', type: 'text' },
  { key: 'name', label: 'Product Name', type: 'text' },
  { key: 'currentStock', label: 'Current Stock', type: 'number' },
  { key: 'availableStock', label: 'Available', type: 'number' },
  { key: 'reorderPoint', label: 'Reorder Point', type: 'number' },
  { key: 'shortfall', label: 'Shortfall', type: 'number' },
  { key: 'avgDailyDemand', label: 'Daily Demand', type: 'number' },
  { key: 'daysUntilStockout', label: 'Days to S/O', type: 'number' },
  { key: 'supplierName', label: 'Supplier', type: 'text' },
  { key: 'stockUnit', label: 'Stock Unit', type: 'text' },
]

const TAB_FIELDS: Record<Tab, FieldDef[]> = {
  onhand: ONHAND_FIELDS,
  movements: MOVEMENT_FIELDS,
  allocations: ALLOCATION_FIELDS,
  reorder: REORDER_FIELDS,
}

/**
 * o3d-8u4h round 3: the tabs THIS page owns, and the prefix its own saved views are stored under.
 * Derived from TAB_FIELDS so a retired tab cannot leave the ownership test out of date — and the
 * membership test matters on top of the prefix, because `inv_<retired tab>` passes `startsWith`
 * and still indexes TAB_FIELDS with a key that is not there.
 */
const TAB_KEYS = Object.keys(TAB_FIELDS) as Tab[]
const SAVED_VIEW_TAB_PREFIX = 'inv_'

const DEFAULT_COLS: Record<Tab, string[]> = {
  onhand: ['sku', 'name', 'type', 'barcode', 'mpn', 'warehouseCode', 'quantity', 'reservedQty', 'available', 'inventoryValue', 'stockUnit'],
  movements: ['type', 'sku', 'productName', 'fromWarehouse', 'toWarehouse', 'qty', 'unitCostBase', 'totalValueBase', 'note', 'createdAt'],
  allocations: ['sku', 'productName', 'warehouseCode', 'totalStock', 'reservedQty', 'available', 'pendingOrders'],
  reorder: ['sku', 'name', 'currentStock', 'availableStock', 'reorderPoint', 'shortfall', 'avgDailyDemand', 'daysUntilStockout', 'supplierName'],
}

// ---------------------------------------------------------------------------
// Filter helpers
// ---------------------------------------------------------------------------
const TEXT_OPS = [{ value: 'contains', label: 'contains' }, { value: 'equals', label: 'equals' }, { value: 'starts_with', label: 'starts with' }]
const NUM_OPS = [{ value: '>', label: '>' }, { value: '>=', label: '>=' }, { value: '<', label: '<' }, { value: '<=', label: '<=' }, { value: '=', label: '=' }]
const SEL_OPS = [{ value: 'is', label: 'is' }, { value: 'is_not', label: 'is not' }]

function getOps(fields: FieldDef[], key: string) { const f = fields.find((pf) => pf.key === key); return f?.type === 'number' ? NUM_OPS : f?.type === 'select' ? SEL_OPS : TEXT_OPS }
function getOpts(fields: FieldDef[], key: string) { return fields.find((pf) => pf.key === key)?.options }

// ---------------------------------------------------------------------------
// Filter Dialog
// ---------------------------------------------------------------------------
function FilterDialog({ fields, rules, onApply, onClose }: { fields: FieldDef[]; rules: FilterRule[]; onApply: (r: FilterRule[]) => void; onClose: () => void }) {
  const [local, setLocal] = useState<FilterRule[]>(rules.length ? [...rules] : [])

  function addRule() { setLocal((prev) => [...prev, { id: makeId(), field: fields[0].key, operator: 'contains', value: '' }]) }
  function removeRule(id: string) { setLocal((prev) => prev.filter((r) => r.id !== id)) }
  function updateRule(id: string, updates: Partial<FilterRule>) {
    setLocal((prev) => prev.map((r) => r.id === id ? { ...r, ...updates } : r))
  }

  return (<Dialog open onOpenChange={() => {}}><DialogContent showCloseButton={false} className="max-w-xl sm:max-w-xl"><DialogHeader><DialogTitle>Filters</DialogTitle></DialogHeader>
    <div className="space-y-3 min-h-[200px]">
      {local.map((rule) => {
        const ops = getOps(fields, rule.field)
        const options = getOpts(fields, rule.field)
        return (
          <div key={rule.id} className="flex items-center gap-2">
            <select value={rule.field} onChange={(e) => { const f = e.target.value; const newOps = getOps(fields, f); updateRule(rule.id, { field: f, operator: newOps[0].value, value: '' }) }} className="h-8 rounded-md border border-input bg-background px-2 text-xs w-40">
              {fields.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}</select>
            <select value={rule.operator} onChange={(e) => updateRule(rule.id, { operator: e.target.value })} className="h-8 rounded-md border border-input bg-background px-2 text-xs w-32">
              {ops.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
            {options ? (<select value={rule.value} onChange={(e) => updateRule(rule.id, { value: e.target.value })} className="flex-1 h-8 rounded-md border border-input bg-background px-2 text-xs">
              <option value="">Select…</option>{options.map((o) => <option key={o} value={o}>{fields.find((f) => f.key === rule.field)?.optionLabel?.(o) ?? o}</option>)}</select>
            ) : (<Input value={rule.value} onChange={(e) => updateRule(rule.id, { value: e.target.value })} placeholder="Value" className="flex-1 h-8 text-xs" />)}
            <button type="button" onClick={() => removeRule(rule.id)} aria-label={`Remove filter ${fields.find((f) => f.key === rule.field)?.label ?? rule.field}`} className="text-destructive hover:text-destructive/80 shrink-0"><X className="h-4 w-4" /></button>
          </div>
        )
      })}
      <button type="button" onClick={addRule} className="w-full flex items-center justify-center gap-1 rounded-md border border-dashed border-input py-2 text-xs text-muted-foreground hover:text-foreground hover:border-foreground transition-colors"><Plus className="h-3 w-3" />Add Filter</button>
    </div>
    <DialogFooter><Button variant="outline" onClick={() => { onApply([]); onClose() }}>Reset</Button><Button onClick={() => { onApply(local.filter((r) => r.value)); onClose() }}>Apply</Button></DialogFooter>
  </DialogContent></Dialog>)
}

// ---------------------------------------------------------------------------
// Column Picker Dialog
// ---------------------------------------------------------------------------
function ColumnPickerDialog({ fields, visible, onApply, onClose }: { fields: FieldDef[]; visible: string[]; onApply: (c: string[]) => void; onClose: () => void }) {
  const [local, setLocal] = useState<Set<string>>(new Set(visible))
  function toggle(key: string) { setLocal((prev) => { const n = new Set(prev); if (n.has(key)) n.delete(key); else n.add(key); return n }) }
  return (<Dialog open onOpenChange={() => {}}><DialogContent showCloseButton={false} className="max-w-sm sm:max-w-sm"><DialogHeader><DialogTitle>Columns</DialogTitle></DialogHeader>
    <div className="space-y-1 max-h-80 overflow-y-auto">{fields.map((f) => (
      <label key={f.key} className="flex items-center gap-2 text-sm cursor-pointer hover:bg-muted rounded px-2 py-1"><input type="checkbox" checked={local.has(f.key)} onChange={() => toggle(f.key)} className="rounded border-input" />{f.label}</label>
    ))}</div>
    <DialogFooter><Button variant="outline" onClick={onClose}>Cancel</Button><Button onClick={() => { onApply(Array.from(local)); onClose() }}>Apply</Button></DialogFooter>
  </DialogContent></Dialog>)
}

// ---------------------------------------------------------------------------
// Save View Dialog
// ---------------------------------------------------------------------------
function SaveViewDialog({ tab, columns, filters, onClose }: { tab: string; columns: string[]; filters: FilterRule[]; onClose: () => void }) {
  const router = useRouter(); const [isPending, startTransition] = useTransition(); const [name, setName] = useState('')
  return (<Dialog open onOpenChange={() => {}}><DialogContent showCloseButton={false} className="max-w-sm sm:max-w-sm"><DialogHeader><DialogTitle>Save View</DialogTitle></DialogHeader>
    <div className="space-y-3"><div className="space-y-1.5"><Label>View Name</Label><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Low stock items" className="h-9" autoFocus /></div></div>
    <DialogFooter><Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button><Button onClick={() => { if (!name.trim()) return; startTransition(async () => { await saveView({ id: makeId(), name, tab: `inv_${tab}`, columns, filters: filters.map((r) => ({ field: r.field, operator: r.operator, value: r.value })) }); router.refresh(); onClose() }) }} disabled={isPending || !name.trim()}>{isPending && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}Save</Button></DialogFooter>
  </DialogContent></Dialog>)
}

const MOVEMENT_LABELS: Record<string, string> = {
  PURCHASE_RECEIPT: 'Purchase Receipt', WMS_RECEIPT_RECONCILIATION: 'WMS Receipt Reconciliation', SALE_DISPATCH: 'Sale Dispatch', RETURN_INBOUND: 'Return Inbound',
  TRANSFER_OUT: 'Transfer Out', TRANSFER_IN: 'Transfer In', ADJUSTMENT: 'Adjustment', PURCHASE_REVERSAL: 'Purchase Reversal',
  PRODUCTION_IN: 'Production In', PRODUCTION_OUT: 'Production Out', OPENING_STOCK: 'Opening Stock',
}

export function InventoryStatsClient({ stockOnHand, movements, allocations, reorder, savedViews }: Props) {
  const formatDateTime = useFormatDateTime()
  const fmtDate = (iso: string) => formatDateTime(iso, { day: 'numeric', month: 'short', year: 'numeric' })
  const baseCurrency = useBaseCurrency()
  const fmtBase = (value: number) => formatMoney(value, baseCurrency.symbol, baseCurrency.symbolPosition)
  const [tab, setTab] = useState<Tab>('onhand')
  const [filterRules, setFilterRules] = useState<FilterRule[]>([])
  const [visibleColsMap, setVisibleColsMap] = useState<Record<Tab, string[]>>({ ...DEFAULT_COLS })
  const [showFilter, setShowFilter] = useState(false); const [showColPicker, setShowColPicker] = useState(false); const [showSaveView, setShowSaveView] = useState(false)
  const [sortCol, setSortCol] = useState<string | null>('sku'); const [sortDir, setSortDir] = useState<SortDir>('asc')
  const [viewNotice, setViewNotice] = useState<string | null>(null)

  const fields = TAB_FIELDS[tab]
  const visibleCols = visibleColsMap[tab]
  // The saved views this page can actually load — the picker offers no other (o3d-8u4h round 3).
  const ownViews = ownedSavedViews(savedViews, SAVED_VIEW_TAB_PREFIX, TAB_KEYS)

  function setVisibleCols(cols: string[]) {
    setVisibleColsMap((prev) => ({ ...prev, [tab]: cols }))
  }

  function handleSort(key: string) { if (sortCol === key) setSortDir((d) => d === 'asc' ? 'desc' : 'asc'); else { setSortCol(key); setSortDir('asc') } }

  function handleTabChange(t: Tab) {
    setTab(t); setFilterRules([]); setSortCol(null); setViewNotice(null)
  }

  // o3d-8u4h round 2: sanitised on the way in — COLUMNS AND FILTERS ALIKE. A rule on a field these
  // rows no longer carry reads as an unknown for every row, and an unknown answers no numeric
  // comparison, so the rule rejects every row and the operator sees an unexplained empty report.
  function loadView(v: SavedView) {
    // o3d-8u4h round 3: RESOLVED, NOT STRIPPED — see the sales client. `replace('inv_', '')`
    // answers a key for any string, including one this page has no TAB_FIELDS entry for, and the
    // crash then happens inside sanitiseSavedView rather than anywhere near the bad key.
    const t = resolveSavedViewTab(v.tab, SAVED_VIEW_TAB_PREFIX, TAB_KEYS)
    if (t === null) { setViewNotice(foreignSavedViewNotice(v.name, v.tab)); return }
    const clean = sanitiseSavedView({ name: v.name, columns: v.columns, filters: v.filters }, TAB_FIELDS[t])
    setTab(t)
    // COLUMNS ARE PUT INTO STATE VERBATIM, AND FILTERED AT EVERY RENDER PATH INSTEAD. Deliberate,
    // and the reason is that there must be exactly ONE rule about a key this tab cannot render.
    // Sanitising here as well would make the per-render-path filters unreachable — dead guards that
    // no test can exercise and the next reviewer has to take on trust — while the render paths are
    // where the invariant actually lives: header, body and totals row must read the SAME list. The
    // notice below still names the columns that will not appear, so the reader is told either way.
    setVisibleColsMap((prev) => ({ ...prev, [t]: v.columns }))
    setFilterRules(clean.filters.map((f) => ({ ...f, id: makeId() })))
    setSortCol(null)
    setViewNotice(clean.notice)
  }

  function SortIcon({ col }: { col: string }) { return sortCol === col ? (sortDir === 'asc' ? <ArrowUp className="h-3 w-3 inline" /> : <ArrowDown className="h-3 w-3 inline" />) : null }
  const TH = ({ col, children, right }: { col: string; children: React.ReactNode; right?: boolean }) => (
    <TableHead className={`text-xs cursor-pointer hover:text-foreground select-none ${right ? 'text-right' : 'text-left'}`} onClick={() => handleSort(col)}>{children} <SortIcon col={col} /></TableHead>
  )

  // Generic filter + sort for any tab data — shared with the sales and purchase stat pages
  // (o3d-iigc round 2), so an absent figure keeps its distance from a real zero here too.
  // The Product column (key 'sku', as saved views store it) shows the name first, so it sorts by name.
  // Stock on hand and reorder rows call it `name`; movement and allocation rows `productName`. The CSV sorts by the same field.
  const nameKey = tab === 'movements' || tab === 'allocations' ? 'productName' : 'name'
  const sortField = sortCol === 'sku' ? nameKey : sortCol
  function filterAndSort<T extends object>(data: T[]): T[] {
    return filterAndSortRows(data, filterRules, sortField, sortDir)
  }

  // Filtered data per tab
  const filteredOnHand = filterAndSort(stockOnHand)
  const filteredMovements = filterAndSort(movements)
  const filteredAllocations = filterAndSort(allocations)
  const filteredReorder = filterAndSort(reorder)

  const totalQty = stockOnHand.reduce((s, r) => s + r.quantity, 0)
  const totalReserved = stockOnHand.reduce((s, r) => s + r.reservedQty, 0)
  const totalAvailable = stockOnHand.reduce((s, r) => s + r.available, 0)
  const totalValue = stockOnHand.reduce((s, r) => s + r.inventoryValue, 0)

  // On-hand column renderers (special formatting with footer)
  const onhandColR: Record<string, { label: string; align: string; render: (r: StockOnHandRow) => React.ReactNode; footer?: () => React.ReactNode }> = {
    sku: { label: 'Product', align: 'left', render: (r) => <ProductLink productId={r.productId} sku={r.sku} name={r.name} />, footer: () => <span>Totals</span> },
    name: { label: 'Name', align: 'left', render: (r) => <span className="text-xs truncate max-w-32 block">{r.name}</span> },
    type: { label: 'Type', align: 'left', render: (r) => <span className="text-xs">{r.type}</span> },
    barcode: { label: 'Barcode', align: 'left', render: (r) => <span className="text-xs font-mono">{r.barcode ?? '—'}</span> },
    mpn: { label: 'MPN', align: 'left', render: (r) => <span className="text-xs font-mono">{r.mpn ?? '—'}</span> },
    warehouseCode: { label: 'Warehouse', align: 'left', render: (r) => <span className="text-xs font-medium">{r.warehouseCode}</span> },
    lifecycleStatus: { label: 'Status', align: 'left', render: (r) => <span className="text-xs">{lifecycleLabel(r.lifecycleStatus)}</span> },
    stockUnit: { label: 'Unit', align: 'left', render: (r) => <span className="text-xs">{r.stockUnit}</span> },
    quantity: { label: 'Quantity', align: 'right', render: (r) => <span className="tabular-nums text-xs">{r.quantity}</span>, footer: () => <span className="tabular-nums">{totalQty}</span> },
    reservedQty: { label: 'Reserved', align: 'right', render: (r) => <span className={`tabular-nums text-xs ${r.reservedQty > 0 ? 'text-orange-600' : 'text-muted-foreground'}`}>{r.reservedQty > 0 ? r.reservedQty : '—'}</span>, footer: () => <span className="tabular-nums text-orange-600">{totalReserved}</span> },
    available: { label: 'Available', align: 'right', render: (r) => <span className={`tabular-nums text-xs font-medium ${r.available <= 0 ? 'text-destructive' : ''}`}>{r.available}</span>, footer: () => <span className="tabular-nums">{totalAvailable}</span> },
    inventoryValue: { label: `Value (${baseCurrency.code})`, align: 'right', render: (r) => <span className="tabular-nums text-xs font-mono">{r.inventoryValue > 0 ? fmtBase(r.inventoryValue) : '—'}</span>, footer: () => <span className="tabular-nums font-mono">{fmtBase(totalValue)}</span> },
  }

  // Generic cell renderer for non-onhand tabs
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function renderCell(row: any, key: string, tabKey: Tab): React.ReactNode {
    const v = row[key]

    if (tabKey === 'movements') {
      if (key === 'type') return <span className="inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium border bg-muted">{MOVEMENT_LABELS[v] ?? v}</span>
      if (key === 'sku') return <ProductLink productId={row.productId} sku={row.sku} name={row.productName} />
      if (key === 'fromWarehouse' || key === 'toWarehouse') return <span className="text-xs font-mono">{v ?? '—'}</span>
      if (key === 'qty') return <span className="tabular-nums text-xs font-medium">{v}</span>
      if (key === 'unitCostBase' || key === 'totalValueBase') return <span className="tabular-nums text-xs font-mono">{v == null ? '—' : fmtBase(v)}</span>
      if (key === 'note') return <span className="text-xs text-muted-foreground truncate max-w-48 block">{v ?? '—'}</span>
      if (key === 'createdAt') return <span className="text-xs text-muted-foreground">{fmtDate(v)}</span>
    }

    if (tabKey === 'allocations') {
      if (key === 'sku') return <ProductLink productId={row.productId} sku={row.sku} name={row.productName} />
      if (key === 'warehouseCode') return <span className="text-xs font-medium">{v}</span>
      if (key === 'totalStock') return <span className="tabular-nums text-xs">{v}</span>
      if (key === 'reservedQty') return <span className="tabular-nums text-xs text-orange-600 font-medium">{v}</span>
      if (key === 'available') return <span className={`tabular-nums text-xs ${v <= 0 ? 'text-destructive font-medium' : ''}`}>{v}</span>
      if (key === 'pendingOrders') return <span className="tabular-nums text-xs text-muted-foreground">{v}</span>
    }

    if (tabKey === 'reorder') {
      if (key === 'sku') return <ProductLink productId={row.productId} sku={row.sku} name={row.name} />
      if (key === 'currentStock') return <span className="tabular-nums text-xs">{v} {row.stockUnit}</span>
      if (key === 'availableStock') return <span className={`tabular-nums text-xs ${v <= 0 ? 'text-destructive font-bold' : ''}`}>{v}</span>
      if (key === 'reorderPoint') return <span className="tabular-nums text-xs">{v}</span>
      if (key === 'shortfall') return <span className="tabular-nums text-xs text-destructive font-medium">{v}</span>
      if (key === 'avgDailyDemand') return <span className="tabular-nums text-xs">{v.toFixed(1)}</span>
      if (key === 'daysUntilStockout') return <span className={`tabular-nums text-xs ${v <= 0 ? 'text-destructive font-bold' : v <= 14 ? 'text-orange-600 font-medium' : ''}`}>{v >= 999 ? '—' : `${v}d`}</span>
      if (key === 'supplierName') return <span className="text-xs text-muted-foreground">{v ?? '—'}</span>
    }

    // Default
    if (v == null) return <span className="text-xs text-muted-foreground">—</span>
    if (typeof v === 'number') return <span className="tabular-nums text-xs">{v}</span>
    return <span className="text-xs">{String(v)}</span>
  }

  // Determine alignment for a field
  function fieldAlign(key: string): 'left' | 'right' {
    const f = fields.find((fd) => fd.key === key)
    return f?.type === 'number' ? 'right' : 'left'
  }

  // Field label lookup
  function fieldLabel(key: string): string {
    if (key === 'sku') return 'Product' // shows the name first, then the SKU
    return fields.find((fd) => fd.key === key)?.label ?? key
  }

  return (
    <div className="space-y-4">
      <StatPageHeader title="Inventory Report" period="stock as it stands now; movements are the most recent entries (not a date range)" />
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="rounded-md border p-3"><p className="text-xs text-muted-foreground">Total Quantity</p><p className="text-xl font-bold">{totalQty.toLocaleString()}</p></div>
        <div className="rounded-md border p-3"><p className="text-xs text-muted-foreground">Reserved</p><p className="text-xl font-bold text-orange-600">{totalReserved.toLocaleString()}</p></div>
        <div className="rounded-md border p-3"><p className="text-xs text-muted-foreground">Available</p><p className="text-xl font-bold">{totalAvailable.toLocaleString()}</p></div>
        <div className="rounded-md border p-3"><p className="text-xs text-muted-foreground">Inventory Value</p><p className="text-xl font-bold">{fmtBase(totalValue)}</p></div>
      </div>

      <div className="border-b">
        <div className="flex items-center gap-1 overflow-x-auto overflow-y-hidden">
          {TABS.map((t) => (<button key={t.key} type="button" className={`shrink-0 px-3 sm:px-4 py-2 text-sm font-medium border-b-2 transition-colors -mb-px ${tab === t.key ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground'}`} onClick={() => handleTabChange(t.key)}>{t.label}</button>))}
          <div className="ml-auto flex shrink-0 items-center gap-1.5 pb-1 pl-2">
            {/* The `find` searches the FULL list on purpose: an id this page does not own must
                reach loadView and be refused there with a sentence, not silently ignored. */}
            {ownViews.length > 0 && (
              <select onChange={(e) => { const v = savedViews.find((sv) => sv.id === e.target.value); if (v) loadView(v); e.target.value = '' }} className="h-7 rounded-md border border-input bg-background px-2 text-xs" defaultValue="">
                <option value="" disabled>Saved Views…</option>{ownViews.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select>
            )}
            <Button variant={filterRules.length > 0 ? 'default' : 'outline'} size="sm" className="h-7 text-xs" onClick={() => setShowFilter(true)}><Filter className="h-3 w-3 mr-0.5" />Filter{filterRules.length > 0 ? ` (${filterRules.length})` : ''}</Button>
            <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setShowColPicker(true)}><Settings2 className="h-3 w-3 mr-0.5" />Columns</Button>
            <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setShowSaveView(true)}><Save className="h-3 w-3 mr-0.5" />Save View</Button>
            <a href={statExportHref(`inv_${tab}`, { rules: filterRules, sortCol: sortField, sortDir })} className="inline-flex items-center gap-0.5 rounded-md border border-input bg-background px-2 h-7 text-xs font-medium hover:bg-muted"><Download className="h-3 w-3" />{filterRules.length > 0 ? 'CSV (filtered)' : 'CSV'}</a>
          </div>
        </div>
      </div>

      {viewNotice && <SavedViewNotice notice={viewNotice} onDismiss={() => setViewNotice(null)} />}

      {/* Stock on Hand. o3d-8u4h round 2: filtered ONCE, before all three loops — header and body
          already skipped a key the renderer map has no entry for, but the FOOTER emitted a <td> for
          it unconditionally, so a stale saved key shifted the totals row against the table. */}
      {tab === 'onhand' && (() => {
        const cols = presentColumnKeys(visibleCols, Object.keys(onhandColR))
        return (
        <div className="rounded-md border">
          <div className="px-3 py-1.5 bg-muted/30 border-b text-xs text-muted-foreground">{filteredOnHand.length} of {stockOnHand.length} rows</div>
          <Table className="min-w-[700px]" containerClassName="max-h-[calc(100vh-22rem)]">
            <TableHeader className="bg-muted/50">
              <TableRow>
                {cols.map((k) => { const c = onhandColR[k]; return <TH key={k} col={k} right={c.align === 'right'}>{c.label}</TH> })}
              </TableRow>
            </TableHeader>
            <TableBody className="divide-y">
              {filteredOnHand.map((r) => (
                <TableRow key={`${r.productId}-${r.warehouseCode}`}>
                  {cols.map((k) => { const c = onhandColR[k]; return <TableCell key={k} className={c.align === 'right' ? 'text-right whitespace-nowrap' : ''}>{c.render(r)}</TableCell> })}
                </TableRow>
              ))}
            </TableBody>
            <tfoot className="border-t bg-muted/30 font-medium text-sm">
              <tr>
                {cols.map((k) => { const c = onhandColR[k]; return <td key={k} className={`px-3 py-2 ${c.align === 'right' ? 'text-right' : ''}`}>{c.footer?.() ?? ''}</td> })}
              </tr>
            </tfoot>
          </Table>
          {filteredOnHand.length === 0 && <StatEmptyState filtered={stockOnHand.length > 0} />}
        </div>
        )
      })()}

      {/* Stock Movements */}
      {tab === 'movements' && (() => {
        const cols = presentColumns(visibleCols, TAB_FIELDS['movements'])
        return (
        <div className="rounded-md border">
          <div className="px-3 py-1.5 bg-muted/30 border-b text-xs text-muted-foreground">{filteredMovements.length} of {movements.length} rows</div>
          <Table className="min-w-[700px]" containerClassName="max-h-[calc(100vh-22rem)]">
            <TableHeader className="bg-muted/50">
              <TableRow>
                {cols.map((k) => <TH key={k} col={k} right={fieldAlign(k) === 'right'}>{fieldLabel(k)}</TH>)}
              </TableRow>
            </TableHeader>
            <TableBody className="divide-y">
              {filteredMovements.map((m) => (
                <TableRow key={m.id}>
                  {cols.map((k) => <TableCell key={k} className={fieldAlign(k) === 'right' ? 'text-right' : ''}>{renderCell(m, k, 'movements')}</TableCell>)}
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {movements.length === 0 && <p className="text-center text-sm text-muted-foreground py-8">No movements found.</p>}
        </div>
        )
      })()}

      {/* Allocations */}
      {tab === 'allocations' && (() => {
        const cols = presentColumns(visibleCols, TAB_FIELDS['allocations'])
        return (
        <div className="rounded-md border">
          <div className="px-3 py-1.5 bg-muted/30 border-b text-xs text-muted-foreground">{filteredAllocations.length} of {allocations.length} rows</div>
          <Table className="min-w-[700px]" containerClassName="max-h-[calc(100vh-22rem)]">
            <TableHeader className="bg-muted/50">
              <TableRow>
                {cols.map((k) => <TH key={k} col={k} right={fieldAlign(k) === 'right'}>{fieldLabel(k)}</TH>)}
              </TableRow>
            </TableHeader>
            <TableBody className="divide-y">
              {filteredAllocations.map((a) => (
                <TableRow key={`${a.productId}-${a.warehouseCode}`}>
                  {cols.map((k) => <TableCell key={k} className={fieldAlign(k) === 'right' ? 'text-right' : ''}>{renderCell(a, k, 'allocations')}</TableCell>)}
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {allocations.length === 0 && <p className="text-center text-sm text-muted-foreground py-8">No allocations found.</p>}
        </div>
        )
      })()}

      {/* Reorder */}
      {tab === 'reorder' && (() => {
        const cols = presentColumns(visibleCols, TAB_FIELDS['reorder'])
        return (
        <div className="rounded-md border">
          <div className="px-3 py-1.5 bg-muted/30 border-b text-xs text-muted-foreground">{filteredReorder.length} of {reorder.length} rows</div>
          <Table className="min-w-[700px]" containerClassName="max-h-[calc(100vh-22rem)]">
            <TableHeader className="bg-muted/50">
              <TableRow>
                {cols.map((k) => <TH key={k} col={k} right={fieldAlign(k) === 'right'}>{fieldLabel(k)}</TH>)}
              </TableRow>
            </TableHeader>
            <TableBody className="divide-y">
              {filteredReorder.map((r) => (
                <TableRow key={r.productId} className={r.availableStock <= 0 ? 'bg-red-50 dark:bg-red-950/20' : ''}>
                  {cols.map((k) => <TableCell key={k} className={fieldAlign(k) === 'right' ? 'text-right' : ''}>{renderCell(r, k, 'reorder')}</TableCell>)}
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {filteredReorder.length === 0 && <StatEmptyState filtered={reorder.length > 0} />}
          {reorder.length === 0 && <p className="text-center text-sm text-muted-foreground py-8">All products above reorder point.</p>}
        </div>
        )
      })()}

      {showFilter && <FilterDialog fields={fields} rules={filterRules} onApply={setFilterRules} onClose={() => setShowFilter(false)} />}
      {showColPicker && <ColumnPickerDialog fields={fields} visible={visibleCols} onApply={setVisibleCols} onClose={() => setShowColPicker(false)} />}
      {/* o3d-8u4h round 2: validated on SAVE as well as on load. */}
      {showSaveView && <SaveViewDialog tab={tab} columns={presentColumns(visibleCols, fields)} filters={filterRules.filter((r) => fields.some((f) => f.key === r.field))} onClose={() => setShowSaveView(false)} />}
    </div>
  )
}
