'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { useRenderSync, useResyncedState } from '@/lib/react/use-render-sync'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { ClipboardCheck, ChevronDown, ChevronUp, Ban, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Card } from '@/components/ui/card'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import {
  createStockCount,
  createPreparedStockCount,
  addStockCountLines,
  removeStockCountLines,
  saveStockCountCounts,
  reconcileStockCount,
  bulkAcceptStockCountLines,
  saveStockCountSmallVarianceThreshold,
  saveStockCountRollingSize,
  postStockCount,
  cancelStockCount,
  type StockCountRow,
} from '@/app/actions/stock-counts'
import type { AdjustmentReasonOption } from '@/app/actions/stock'
import { canAuthorisePost, filterCountsByStatus, RECONCILE_AGAIN_SUFFIX, RECONCILE_FIRST_HINT, type StockCountListFilter } from '@/lib/domain/inventory/stock-count-plan'
import {
  VARIANCE_SORTS,
  VARIANCE_TABS,
  filterByTab,
  sortTriaged,
  tabCounts,
  triageLine,
  type SmallVarianceThreshold,
  type VarianceSort,
  type VarianceTab,
} from '@/lib/domain/inventory/stock-count-triage'
import {
  STOCK_COUNT_KIND_LABEL, changedCountLines, countDraftKey, findLineForScan, initialCountFields, isReadyToCheck, parseCountDraft, resyncCountFields, serialiseCountDraft,
  stockCountStatusLabel, unsavedCountEntries,
} from '@/lib/domain/inventory/stock-count-floor'
import { ProductThumb } from '@/components/inventory/product-thumb'
import { formatMoney } from '@/lib/utils'
import { ProductPickerDialog } from './product-picker-dialog'
import { defaultWarehouseId as pickDefaultWarehouseId, formatWarehouseLabel } from '@/lib/warehouse-default'
import { StatusBadge } from '@/components/ui/status-badge'
import { ProductIdentity } from '@/components/inventory/product-identity'

type Warehouse = { id: string; code: string; name: string; isDefault?: boolean }

const TAB_LABEL: Record<VarianceTab, string> = { ALL: 'All lines', NONE: 'No variance', SMALL: 'Small variance', REVIEW: 'Needs review' }
const SORT_LABEL: Record<VarianceSort, string> = { DEFAULT: 'Default order', QTY: 'Variance (quantity)', VALUE: 'Variance (value)' }


export function StockCountsClient({
  initialCounts,
  initialStatusFilter = 'ALL',
  warehouses,
  reasons,
  smallVarianceThreshold,
  initialVarianceTab,
  initialVarianceSort,
  initialOpenCountId,
  reasonCostRequired = false,
  costVisible = false,
  rollingSize,
}: {
  initialCounts: StockCountRow[]
  /** From the address (`?status=`), so a link can open the list already filtered. */
  initialStatusFilter?: StockCountListFilter
  warehouses: Warehouse[]
  reasons: AdjustmentReasonOption[]
  smallVarianceThreshold: SmallVarianceThreshold
  initialVarianceTab: VarianceTab
  initialVarianceSort: VarianceSort
  initialOpenCountId: string | null
  /** o3d-0ypv9: switch `stock_adjustment_reason_cost_required` (off by default). */
  reasonCostRequired?: boolean
  /** inventory.prices: shows the Est. value column and the value sort; the server sends no unit cost to other roles. */
  costVisible?: boolean
  /** Setting: how many products a rolling count started on the scanner asks for. */
  rollingSize: number
}) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const [varianceTab, setVarianceTabState] = useState<VarianceTab>(initialVarianceTab)
  const [varianceSort, setVarianceSortState] = useState<VarianceSort>(initialVarianceSort)
  // The triage choice lives in the URL (?vtab=&vsort=&count=), so a refresh or a shared link shows the same view.
  function writeUrl(next: { tab?: VarianceTab; sort?: VarianceSort; count?: string | null; status?: StockCountListFilter }) {
    const params = new URLSearchParams(searchParams.toString())
    const set = (k: string, v: string | null, empty: string) => { if (v == null || v === empty) params.delete(k); else params.set(k, v) }
    if (next.tab !== undefined) set('vtab', next.tab.toLowerCase(), 'all')
    if (next.sort !== undefined) set('vsort', next.sort.toLowerCase(), 'default')
    if (next.count !== undefined) set('count', next.count, '')
    if (next.status !== undefined) set('status', next.status, 'ALL')
    const qs = params.toString()
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false })
  }
  function setVarianceTab(tab: VarianceTab) { setVarianceTabState(tab); writeUrl({ tab }) }
  function setVarianceSort(sort: VarianceSort) { setVarianceSortState(sort); writeUrl({ sort }) }
  // Re-synced from the server page after a router.refresh() re-fetches it, otherwise statuses/counts shown from the initial render go stale.
  const [counts, setCounts] = useResyncedState(initialCounts)
  const [expandedId, setExpandedId] = useState<string | null>(initialOpenCountId)
  const [showNew, setShowNew] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [statusFilter, setStatusFilter] = useState<StockCountListFilter>(initialStatusFilter)
  const visibleCounts = filterCountsByStatus(counts, statusFilter)

  // Called by a row on a successful action (success message, not an error).
  function refresh(message?: string) {
    setNotice(message ?? null)
    setError(null)
    router.refresh()
  }

  return (
    <div className="p-4 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2"><ClipboardCheck className="h-5 w-5" /> Stock Counts</h1>
          <p className="text-sm text-muted-foreground">Snapshot a location&apos;s book quantities, or choose exactly which products to count, enter the physical count, then post the variances as stock adjustments.</p>
        </div>
        <div className="flex items-center gap-2">
          <Select value={statusFilter} onChange={(e) => { const next = e.target.value as StockCountListFilter; setStatusFilter(next); writeUrl({ status: next }) }} className="h-8 text-xs w-40" aria-label="Filter by status">
            <option value="ALL">All statuses</option>
            <option value="DRAFT">Not started</option>
            <option value="IN_PROGRESS">Counting in progress</option>
            <option value="COMPLETED">Posted</option>
            <option value="CANCELLED">Cancelled</option>
          </Select>
        <Button size="sm" onClick={() => { setError(null); setNotice(null); setShowNew(true) }} disabled={warehouses.length === 0}>New count</Button>
        </div>
      </div>

      <RollingSizeSetting key={rollingSize} size={rollingSize} onSaved={() => refresh('Products per rolling count saved.')} />

      {notice && <p className="text-sm text-green-700 dark:text-green-400">{notice}</p>}
      {error && <p className="text-sm text-destructive">{error}</p>}

      {counts.length === 0 ? (
        <Card className="p-8 text-center text-sm text-muted-foreground">
          No stock counts yet. Click <span className="font-medium">New count</span> to snapshot a warehouse and begin counting.
        </Card>
      ) : visibleCounts.length === 0 ? (
        <Card className="p-8 text-center text-sm text-muted-foreground">No stock counts have that status.</Card>
      ) : (
        <Card className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Reference</TableHead>
                <TableHead>Location</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Lines</TableHead>
                <TableHead className="text-right">Counted / lines</TableHead>
                <TableHead></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleCounts.map((count) => (
                <StockCountRowView
                  key={count.id}
                  count={count}
                  reasons={reasons}
                  reasonCostRequired={reasonCostRequired}
                  costVisible={costVisible}
                  expanded={expandedId === count.id}
                  onToggle={() => { const next = expandedId === count.id ? null : count.id; setExpandedId(next); writeUrl({ count: next }) }}
                  threshold={smallVarianceThreshold}
                  varianceTab={varianceTab}
                  varianceSort={varianceSort}
                  onVarianceTab={setVarianceTab}
                  onVarianceSort={setVarianceSort}
                  onChanged={refresh}
                  onStale={() => { setNotice(null); router.refresh() }}
                />
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      {showNew && (
        <NewCountDialog
          warehouses={warehouses}
          onClose={() => setShowNew(false)}
          onCreated={(count) => { setCounts((prev) => [count, ...prev]); setExpandedId(count.id); setShowNew(false) }}
        />
      )}
    </div>
  )
}

function RollingSizeSetting({ size, onSaved }: { size: number; onSaved: () => void }) {
  const [value, setValue] = useState(String(size))
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function save() {
    setError(null)
    startTransition(async () => {
      const res = await saveStockCountRollingSize({ size: value })
      if (res.success) onSaved()
      else setError(res.message ?? 'The rolling count size could not be saved.')
    })
  }

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <label htmlFor="rolling-size" className="text-muted-foreground">Products per rolling count (scanner)</label>
      <Input id="rolling-size" type="number" min={1} max={100} step={1} value={value} onChange={(e) => setValue(e.target.value)} className="h-7 w-20 text-right text-xs font-mono" />
      <Button size="sm" variant="outline" disabled={pending || value === String(size)} onClick={save}>Save</Button>
      {error && <span className="text-destructive">{error}</span>}
    </div>
  )
}

function NewCountDialog({ warehouses, onClose, onCreated }: { warehouses: Warehouse[]; onClose: () => void; onCreated: (c: StockCountRow) => void }) {
  const [warehouseId, setWarehouseId] = useState(pickDefaultWarehouseId(warehouses))
  const [notes, setNotes] = useState('')
  const [mode, setMode] = useState<'whole' | 'prepared'>('whole')
  const [picking, setPicking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleCreate() {
    setBusy(true); setError(null)
    const res = await createStockCount({ warehouseId, notes: notes || undefined })
    setBusy(false)
    if (res.success && res.count) onCreated(res.count)
    else setError(res.message ?? 'Failed to create count.')
  }

  async function handleCreatePrepared(productIds: string[]) {
    setBusy(true); setError(null)
    const res = await createPreparedStockCount({ warehouseId, productIds, notes: notes || undefined })
    setBusy(false)
    if (res.success && res.count) onCreated(res.count)
    else setError(res.message ?? 'Failed to create count.')
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent>
        <DialogHeader><DialogTitle>New stock count</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div>
            <label htmlFor="new-count-location" className="block text-xs text-muted-foreground mb-1">Location</label>
            <Select id="new-count-location" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
              {warehouses.map((w) => <option key={w.id} value={w.id}>{formatWarehouseLabel(w)}</option>)}
            </Select>
          </div>
          <div className="flex gap-4 text-sm">
            <label className="flex items-center gap-1"><input type="radio" name="count-mode" checked={mode === 'whole'} onChange={() => setMode('whole')} /> Whole location</label>
            <label className="flex items-center gap-1"><input type="radio" name="count-mode" checked={mode === 'prepared'} onChange={() => setMode('prepared')} /> Prepared (choose products)</label>
          </div>
          <Input placeholder="Notes (optional)" value={notes} onChange={(e) => setNotes(e.target.value)} />
          <p className="text-xs text-muted-foreground">
            {mode === 'whole'
              ? 'Snapshots the current book quantity of every stocked product in this location.'
              : 'You choose the products to count. You can add more, or remove lines that are not yet counted, until the count is posted.'}
          </p>
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          {mode === 'whole'
            ? <Button onClick={handleCreate} disabled={busy || !warehouseId}>{busy ? 'Creating…' : 'Create & snapshot'}</Button>
            : <Button onClick={() => setPicking(true)} disabled={busy || !warehouseId}>Choose products…</Button>}
        </DialogFooter>
        {picking && (
          <ProductPickerDialog
            title="Choose products to count"
            confirmLabel="Create count"
            warehouseId={warehouseId}
            busy={busy}
            error={error}
            onClose={() => setPicking(false)}
            onConfirm={(ids) => { void handleCreatePrepared(ids) }}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function StockCountRowView({
  count, reasons, expanded, onToggle, onChanged, onStale, threshold, varianceTab, varianceSort, onVarianceTab, onVarianceSort, reasonCostRequired, costVisible,
}: {
  count: StockCountRow
  reasons: AdjustmentReasonOption[]
  reasonCostRequired: boolean
  costVisible: boolean
  expanded: boolean
  onToggle: () => void
  onChanged: (message?: string) => void
  /** Fetch the saved figures again without clearing this row's message. */
  onStale: () => void
  threshold: SmallVarianceThreshold
  varianceTab: VarianceTab
  varianceSort: VarianceSort
  onVarianceTab: (tab: VarianceTab) => void
  onVarianceSort: (sort: VarianceSort) => void
}) {
  const editable = count.status === 'DRAFT' || count.status === 'IN_PROGRESS'
  // What is typed, with the saved figure it was typed over. Fresh figures (after a refresh) replace every line the person did
  // not change; `replaced` names lines where an unsaved figure gave way to one saved elsewhere.
  const [fields, setFields] = useState(() => initialCountFields(count.lines))
  const [replaced, setReplaced] = useState<string[]>([])
  useRenderSync([count.lines], () => {
    const next = resyncCountFields(fields, count.lines)
    setFields(next.fields)
    if (next.replaced.length > 0) setReplaced(next.replaced)
  })
  const countsByLine = fields.typed
  const setCountsByLine = (update: (prev: Record<string, string>) => Record<string, string>) =>
    setFields((cur) => ({ ...cur, typed: update(cur.typed) }))
  const [reasonId, setReasonId] = useState('')
  // Floor counting: blind mode hides the book figure; unsaved counts survive a refresh in this browser.
  const [blind, setBlind] = useState(false)
  const [scanQuery, setScanQuery] = useState('')
  const [scanMessage, setScanMessage] = useState<string | null>(null)
  const [focusLineId, setFocusLineId] = useState<string | null>(null)
  const [restoredCount, setRestoredCount] = useState(0)
  const [draftChecked, setDraftChecked] = useState(false)
  const tableRef = useRef<HTMLDivElement>(null)
  const scanRef = useRef<HTMLInputElement>(null)
  const [adding, setAdding] = useState(false)
  const [addBusy, setAddBusy] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const [removeIds, setRemoveIds] = useState<string[]>([])
  const [pending, startTransition] = useTransition()
  const [localError, setLocalError] = useState<string | null>(null)
  // Lines whose on-hand moved since they were reconciled (the authorise refusal, or what a re-reconcile just refreshed).
  const [drift, setDrift] = useState<NonNullable<Awaited<ReturnType<typeof postStockCount>>['drift']>>([])

  // Restore typed-but-unsaved counts (localStorage, keyed by count id) once the count is open for counting.
  useEffect(() => {
    if (!expanded || !editable || draftChecked) return
    let draft: ReturnType<typeof parseCountDraft> = { restored: {}, dropped: [] }
    try { draft = parseCountDraft(window.localStorage.getItem(countDraftKey(count.id)), count.lines) } catch { /* storage unavailable: nothing to restore */ }
    const n = Object.keys(draft.restored).length
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-off hydration from browser storage, which does not exist on the server render
    if (n > 0) { setFields((cur) => ({ ...cur, typed: { ...cur.typed, ...draft.restored } })); setRestoredCount(n) }
    if (draft.dropped.length > 0) setReplaced(draft.dropped)
    setDraftChecked(true)
  }, [expanded, editable, draftChecked, count.id, count.lines])

  // Keep the draft in step with what is typed. It empties itself once the typed figures equal the saved ones (after Save counts, Reconcile or Post), or the count closes.
  useEffect(() => {
    if (!draftChecked) return
    try {
      const key = countDraftKey(count.id)
      const stored = editable ? serialiseCountDraft(unsavedCountEntries(fields, count.lines)) : null
      if (stored == null) window.localStorage.removeItem(key)
      else window.localStorage.setItem(key, stored)
    } catch { /* storage full or blocked: counting still works, it just is not kept */ }
  }, [draftChecked, fields, count.id, count.lines, editable])

  function run(fn: () => Promise<{ success?: boolean; message?: string; drift?: typeof drift; changedElsewhere?: boolean }>, okMsg?: string) {
    setLocalError(null)
    setDrift([])
    setReplaced([])
    startTransition(async () => {
      const res = await fn()
      if (res.success) {
        setDrift(res.drift ?? [])
        onChanged(okMsg)
      } else {
        setLocalError(res.message ?? 'Action failed.')
        if (res.changedElsewhere) onStale()
      }
    })
  }

  // 6oyu.3: posting against a WMS-synced (notification-only) warehouse returns
  // requiresWmsAcknowledgement — surface the warning and re-submit confirmed.
  function runPost(build: (acknowledgeWmsWarning: boolean) => Promise<{ success?: boolean; message?: string; requiresWmsAcknowledgement?: boolean; drift?: typeof drift; changedElsewhere?: boolean }>, okMsg: string) {
    setLocalError(null)
    setDrift([])
    setReplaced([])
    startTransition(async () => {
      let res = await build(false)
      if (res.requiresWmsAcknowledgement) {
        if (!confirm(`${res.message}\n\nPost anyway?`)) return
        res = await build(true)
      }
      if (res.success) onChanged(okMsg)
      else {
        const drifted = res.drift ?? []
        const base = res.message ?? 'Action failed.'
        setLocalError(drifted.length > 0 && !base.includes('Refresh reconciliation') ? base + RECONCILE_AGAIN_SUFFIX : base)
        setDrift(drifted)
        // A drift refusal saved what was typed, and a stale page was refused: either way, show what is saved now.
        if (drifted.length > 0 || res.changedElsewhere) onStale()
      }
    })
  }

  async function handleAdd(productIds: string[]) {
    setAddBusy(true); setAddError(null)
    const res = await addStockCountLines({ countId: count.id, productIds })
    setAddBusy(false)
    if (res.success) { setAdding(false); onChanged(`${productIds.length} product(s) added to ${count.reference}.`) }
    else setAddError(res.message ?? 'The products could not be added.')
  }

  function handleRemove() {
    setLocalError(null)
    startTransition(async () => {
      const res = await removeStockCountLines({ countId: count.id, lineIds: removeIds })
      if (res.success) { setRemoveIds([]); onChanged(`${removeIds.length} line(s) removed from ${count.reference}.`) }
      else setLocalError(res.message ?? 'The lines could not be removed.')
    })
  }

  // Triage runs on the figures as typed, against the line's book quantity. A bulk accept acts on the SAVED counts, re-validated by the server.
  const typedCount = (l: StockCountRow['lines'][number]): number | null => {
    const raw = countsByLine[l.id]
    return raw === '' || raw == null || !Number.isFinite(Number(raw)) ? null : Number(raw)
  }
  const triaged = count.lines.map((l) => triageLine({ id: l.id, sku: l.sku, expectedQty: l.expectedQty, countedQty: editable ? typedCount(l) : l.countedQty, unitCost: l.unitCost }, threshold))
  const lineById = new Map(count.lines.map((l) => [l.id, l]))
  const tabTotals = tabCounts(triaged)
  // Blind counting shows every line in the default order: the tabs and the sort would give the book figure away.
  const blindNow = blind && editable
  const shown = blindNow ? triaged : sortTriaged(filterByTab(triaged, varianceTab), !costVisible && varianceSort === 'VALUE' ? 'QTY' : varianceSort)
  const searchableLines = count.lines.map((l) => ({ id: l.id, sku: l.sku, productName: l.productName, barcode: l.barcode }))

  // After a scan: the line may only be on screen once the filter lets it through, so focus once it is rendered.
  useEffect(() => {
    if (!focusLineId) return
    const input = tableRef.current?.querySelector<HTMLInputElement>(`input[data-count-line="${focusLineId}"]`)
    if (!input) return
    input.scrollIntoView({ block: 'center' })
    input.focus()
    input.select()
    setFocusLineId(null)
  }, [focusLineId, shown.length])

  function handleScan() {
    const { line, matches } = findLineForScan(searchableLines, scanQuery)
    if (scanQuery.trim() === '') { setScanMessage(null); return }
    if (!line) {
      setScanMessage(matches === 0 ? `No line matches "${scanQuery.trim()}".` : `${matches} lines match "${scanQuery.trim()}". Scan the barcode or type more of the SKU.`)
      scanRef.current?.select()
      return
    }
    if (!blindNow && varianceTab !== 'ALL') onVarianceTab('ALL')
    setScanMessage(null)
    setScanQuery('')
    setFocusLineId(line.id)
  }
  const dirty = count.lines.some((l) => (typedCount(l) ?? null) !== l.countedQty)
  const [thresholdQty, setThresholdQty] = useState(String(threshold.qty || ''))
  const [thresholdPct, setThresholdPct] = useState(String(threshold.pct || ''))

  function handleBulkAccept(mode: 'NO_VARIANCE' | 'SMALL_VARIANCE') {
    // Each line goes with the counted quantity and book quantity on screen; the server accepts it only if both are still exactly those.
    const picked = shown.filter((t) => (mode === 'NO_VARIANCE' ? t.varianceClass === 'NONE' : t.varianceClass === 'SMALL'))
    const ids = picked.map((t) => t.line.id)
    const lines = picked.map((t) => ({ lineId: t.line.id, countedQty: t.line.countedQty as number, onHand: t.line.expectedQty }))
    if (ids.length === 0) return
    if (mode === 'SMALL_VARIANCE' && !confirm(
      `Accept ${ids.length} line(s) that DO have a variance, within your small-variance threshold? `
      + 'Accepting reconciles them against current stock. The differences are booked as stock adjustments when you authorise and post the count, exactly as for any other line.',
    )) return
    setLocalError(null)
    setDrift([])
    startTransition(async () => {
      const res = await bulkAcceptStockCountLines({ countId: count.id, mode, lines, ...(mode === 'SMALL_VARIANCE' ? { confirmSmallVariance: true, threshold } : {}) })
      if (res.success) {
        const skipped = res.excluded ?? 0
        onChanged(`${res.accepted ?? 0} line(s) accepted.${skipped > 0 ? ` ${skipped} line(s) no longer qualified (the count or the stock changed) and were left for you to review.` : ''}`)
      } else setLocalError(res.message ?? 'Action failed.')
    })
  }

  function handleSaveThreshold() {
    setLocalError(null)
    startTransition(async () => {
      const res = await saveStockCountSmallVarianceThreshold({ qty: thresholdQty, pct: thresholdPct })
      if (res.success) onChanged('Small-variance threshold saved.')
      else setLocalError(res.message ?? 'The threshold could not be saved.')
    })
  }

  // Only the lines the person changed, each with the figure the page loaded: a figure saved since (by the scanner) is never
  // overwritten by the one this page still shows.
  const buildCounts = () => changedCountLines(fields, count.lines)
  const buildShown = () => count.lines.map((l) => ({ lineId: l.id, countedQty: l.countedQty, reconciledQty: l.reconciledQty }))

  return (
    <>
      <TableRow className="cursor-pointer" onClick={onToggle}>
        <TableCell className="text-xs text-muted-foreground whitespace-nowrap">{count.createdAt.slice(0, 10)}</TableCell>
        <TableCell className="font-medium">{count.reference}</TableCell>
        <TableCell>{count.warehouseCode} — {count.warehouseName}</TableCell>
        <TableCell className="text-xs">{STOCK_COUNT_KIND_LABEL[count.kind]}</TableCell>
        <TableCell>
          <StatusBadge domain="stockCount" status={count.status} label={stockCountStatusLabel(count.status)} size="sm" />
          {isReadyToCheck(count) && <div className="text-xs font-medium text-amber-800 dark:text-amber-300 mt-1">Counted, ready to check</div>}
        </TableCell>
        <TableCell className="text-right font-mono text-xs">{count.lineCount}</TableCell>
        <TableCell className="text-right font-mono text-xs">{count.countedCount} / {count.lineCount}</TableCell>
        <TableCell className="w-8">{expanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}</TableCell>
      </TableRow>
      {expanded && (
        <TableRow>
          <TableCell colSpan={8} className="bg-muted/10 p-2 sm:p-4">
            {localError && <p className="text-sm text-destructive mb-2">{localError}</p>}
            {drift.length > 0 && (
              <div className="border border-border rounded-md overflow-x-auto mb-2">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-muted-foreground">
                      <th className="px-3 py-1">SKU</th>
                      <th className="px-3 py-1 text-right">Earlier on hand</th>
                      <th className="px-3 py-1 text-right">On hand now</th>
                      <th className="px-3 py-1 text-right">Counted</th>
                      <th className="px-3 py-1 text-right">Revised variance</th>
                    </tr>
                  </thead>
                  <tbody>
                    {drift.map((d) => (
                      <tr key={d.lineId} className="border-t border-border/50 font-mono">
                        <td className="px-3 py-1">{d.sku}</td>
                        <td className="px-3 py-1 text-right">{d.earlierOnHand ?? 'not reconciled'}</td>
                        <td className="px-3 py-1 text-right">{d.currentOnHand}</td>
                        <td className="px-3 py-1 text-right">{d.countedQty}</td>
                        <td className="px-3 py-1 text-right">{d.revisedVariance}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {restoredCount > 0 && (
              <p role="status" className="text-sm text-amber-800 dark:text-amber-300 mb-2">
                Restored {restoredCount} unsaved count{restoredCount === 1 ? '' : 's'} from this browser. Click <span className="font-medium">Save counts</span> to keep {restoredCount === 1 ? 'it' : 'them'}.
              </p>
            )}
            {editable && replaced.length > 0 && (
              <p role="status" className="text-sm text-amber-800 dark:text-amber-300 mb-2">
                Not kept, because the line was counted elsewhere since you typed: {count.lines.filter((l) => replaced.includes(l.id)).map((l) => l.sku).join(', ')}. The saved figure is shown; type yours again if it should replace it.
              </p>
            )}
            {editable && (
              <div className="flex flex-wrap items-end gap-3 mb-2">
                <div className="flex-1 min-w-[12rem]">
                  <label htmlFor={`scan-${count.id}`} className="block text-xs text-muted-foreground mb-1">Scan barcode or search SKU / product</label>
                  <Input
                    id={`scan-${count.id}`}
                    ref={scanRef}
                    type="search"
                    enterKeyHint="go"
                    autoComplete="off"
                    placeholder="Scan, then type the quantity"
                    value={scanQuery}
                    onChange={(e) => { setScanQuery(e.target.value); setScanMessage(null) }}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleScan() } }}
                    className="h-9"
                  />
                </div>
                <label className="flex items-center gap-2 text-sm h-9 cursor-pointer">
                  <input type="checkbox" checked={blind} onChange={(e) => setBlind(e.target.checked)} />
                  Blind count
                </label>
              </div>
            )}
            {scanMessage && <p role="status" className="text-xs text-destructive mb-2">{scanMessage}</p>}
            {blindNow && <p className="text-xs text-muted-foreground mb-2">Blind count is on: book quantities, variances and variance tabs are hidden so they do not influence what you count. Turn it off to review the variances.</p>}
            {!blindNow && <div className="flex flex-wrap items-center gap-2 mb-2">
              {VARIANCE_TABS.map((tab) => (
                <Button key={tab} size="sm" variant={varianceTab === tab ? 'default' : 'outline'} aria-pressed={varianceTab === tab} onClick={() => onVarianceTab(tab)}>
                  {TAB_LABEL[tab]} ({tabTotals[tab]})
                </Button>
              ))}
              <Select value={varianceSort} onChange={(e) => onVarianceSort(e.target.value as VarianceSort)} className="h-8 text-xs w-48" aria-label="Sort lines">
                {VARIANCE_SORTS.filter((o) => costVisible || o !== 'VALUE').map((o) => <option key={o} value={o}>{SORT_LABEL[o]}</option>)}
              </Select>
              {editable && varianceTab === 'NONE' && tabTotals.NONE > 0 && (
                <Button size="sm" disabled={pending || dirty} title={dirty ? 'Save counts first: only saved counts can be accepted' : undefined} onClick={() => handleBulkAccept('NO_VARIANCE')}>
                  Accept {tabTotals.NONE} line(s) with no variance
                </Button>
              )}
              {editable && varianceTab === 'SMALL' && tabTotals.SMALL > 0 && (
                <Button size="sm" variant="outline" disabled={pending || dirty} title={dirty ? 'Save counts first: only saved counts can be accepted' : undefined} onClick={() => handleBulkAccept('SMALL_VARIANCE')}>
                  Accept {tabTotals.SMALL} small-variance line(s)...
                </Button>
              )}
            </div>}
            {editable && !blindNow && (varianceTab === 'NONE' || varianceTab === 'SMALL') && (
              <p className="text-xs text-muted-foreground mb-2">
                {varianceTab === 'NONE'
                  ? 'Accepting reconciles lines whose count equals the stock on hand. Nothing is booked for them. Each line is checked again when you accept, and any that changed are left for review.'
                  : 'Small variance: the count differs from stock on hand by no more than the threshold below. Accepting reconciles the line; the difference is booked when you authorise and post the count.'}
              </p>
            )}
            {editable && !blindNow && (
              <div className="flex flex-wrap items-center gap-2 mb-2 text-xs">
                <span className="text-muted-foreground">Small variance is up to</span>
                <Input type="number" min={0} value={thresholdQty} onChange={(e) => setThresholdQty(e.target.value)} className="h-7 w-20 text-right text-xs font-mono" aria-label="Small variance quantity" placeholder="qty" />
                <span className="text-muted-foreground">units and/or</span>
                <Input type="number" min={0} max={100} value={thresholdPct} onChange={(e) => setThresholdPct(e.target.value)} className="h-7 w-20 text-right text-xs font-mono" aria-label="Small variance percent" placeholder="%" />
                <span className="text-muted-foreground">% of stock on hand (blank = not used; when both are set a line must meet both; with neither set no line is small)</span>
                <Button size="sm" variant="outline" disabled={pending} onClick={handleSaveThreshold}>Save threshold</Button>
              </div>
            )}
            <div ref={tableRef} className="border border-border rounded-md overflow-x-auto max-h-[420px] overflow-y-auto">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-background">
                  <tr className="text-left text-xs text-muted-foreground">
                    {editable && count.prepared && <th className="px-3 py-1.5 w-8"><span className="sr-only">Remove</span></th>}
                    <th className="px-2 sm:px-3 py-1.5">Product</th>
                    {!blindNow && <th className="px-2 sm:px-3 py-1.5 text-right">Book qty</th>}
                    <th className="px-2 sm:px-3 py-1.5 text-right">Counted</th>
                    {!blindNow && <th className="px-2 sm:px-3 py-1.5 text-right">Variance</th>}
                    {costVisible && !blindNow && <th className="px-2 sm:px-3 py-1.5 text-right">Est. value</th>}
                  </tr>
                </thead>
                <tbody>
                  {shown.map((t) => {
                    const l = lineById.get(t.line.id)!
                    const raw = countsByLine[l.id] ?? ''
                    const variance = raw === '' ? null : Number(raw) - l.expectedQty
                    return (
                      <tr key={l.id} className="border-t border-border/50">
                        {editable && count.prepared && (
                          <td className="px-2 sm:px-3 py-1">
                            <input
                              type="checkbox"
                              aria-label={`Select ${l.sku} to remove`}
                              checked={removeIds.includes(l.id)}
                              disabled={!l.removable || raw !== ''}
                              title={l.removable && raw === '' ? 'Tick to remove this line from the count' : 'Counted or reconciled lines cannot be removed'}
                              onChange={() => setRemoveIds((cur) => (cur.includes(l.id) ? cur.filter((x) => x !== l.id) : [...cur, l.id]))}
                            />
                          </td>
                        )}
                        <td className="px-2 sm:px-3 py-1">
                          <div className="flex items-center gap-2 min-w-0">
                            <ProductThumb productId={l.productId} imageUrl={l.imageUrl} name={l.productName ?? l.sku} />
                            <div className="min-w-0">
                              <ProductIdentity name={l.productName} sku={l.sku} />
                            </div>
                          </div>
                        </td>
                        {!blindNow && <td className="px-2 sm:px-3 py-1 text-right font-mono text-xs">{l.expectedQty}</td>}
                        <td className="px-2 sm:px-3 py-1 text-right">
                          {editable ? (
                            <Input
                              type="number"
                              inputMode="decimal"
                              data-count-line={l.id}
                              aria-label={`Counted qty for ${l.sku}${l.productName ? ` (${l.productName})` : ''}`}
                              value={raw}
                              onChange={(e) => setCountsByLine((prev) => ({ ...prev, [l.id]: e.target.value }))}
                              // Scanner flow: scan, type the quantity, Enter, back to the scan box for the next item.
                              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); scanRef.current?.focus(); scanRef.current?.select() } }}
                              className="h-9 sm:h-7 w-20 sm:w-24 text-right text-xs font-mono ml-auto"
                            />
                          ) : (
                            <span className="font-mono text-xs">{l.countedQty ?? '—'}</span>
                          )}
                        </td>
                        {!blindNow && <td className={`px-2 sm:px-3 py-1 text-right font-mono text-xs ${variance == null ? 'text-muted-foreground' : variance < 0 ? 'text-destructive' : variance > 0 ? 'text-green-700 dark:text-green-400' : ''}`}>
                          {(editable ? variance : l.variance) ?? '—'}
                        </td>}
                        {costVisible && !blindNow && (
                          <td className="px-2 sm:px-3 py-1 text-right font-mono text-xs text-muted-foreground">
                            {t.varianceValue == null ? '—' : formatMoney(t.varianceValue, '£')}
                          </td>
                        )}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>

            {editable && (
              <div className="flex flex-wrap items-center gap-2 mt-3">
                <Button size="sm" variant="outline" disabled={pending} onClick={() => { setAddError(null); setAdding(true) }}>Add products</Button>
                {count.prepared && <Button size="sm" variant="outline" disabled={pending || removeIds.length === 0} onClick={handleRemove}>Remove selected ({removeIds.length})</Button>}
                <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => saveStockCountCounts({ countId: count.id, counts: buildCounts() }), 'Counts saved.')}>
                  {pending ? <Loader2 className="h-3 w-3 animate-spin" /> : 'Save counts'}
                </Button>
                <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => reconcileStockCount({ countId: count.id, counts: buildCounts() }), 'Counts reconciled against current stock.')}>
                  {count.reconciledAt ? 'Refresh reconciliation' : 'Reconcile'}
                </Button>
                <Select value={reasonId} onChange={(e) => setReasonId(e.target.value)} className="h-8 text-xs w-48">
                  <option value="">{reasonCostRequired ? 'Variance reason (default: Stock count)' : 'Variance reason (optional)'}</option>
                  {reasons.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                </Select>
                <Button
                  size="sm"
                  disabled={!canAuthorisePost({ reconciledAt: count.reconciledAt, pending })}
                  onClick={() => {
                    if (!confirm('Post this stock count? Variances will be booked as stock adjustments (creating/consuming FIFO layers). This cannot be undone.')) return
                    // Atomic: the counts are persisted inside the post transaction.
                    runPost((acknowledgeWmsWarning) => postStockCount({ countId: count.id, reasonId: reasonId || undefined, counts: buildCounts(), shown: buildShown(), acknowledgeWmsWarning }), 'Stock count posted.')
                  }}
                >
                  Authorise and post variances
                </Button>
                {!count.reconciledAt && <span className="text-xs text-muted-foreground">{RECONCILE_FIRST_HINT}</span>}
                <Button
                  size="sm" variant="ghost" className="text-muted-foreground hover:text-destructive gap-1" disabled={pending}
                  onClick={() => { if (confirm('Cancel this stock count? No adjustments will be posted.')) run(() => cancelStockCount(count.id), 'Stock count cancelled.') }}
                >
                  <Ban className="h-3 w-3" /> Cancel count
                </Button>
              </div>
            )}
            {adding && (
              <ProductPickerDialog
                title={`Add products to ${count.reference}`}
                confirmLabel="Add to count"
                warehouseId={count.warehouseId}
                countId={count.id}
                busy={addBusy}
                error={addError}
                onClose={() => setAdding(false)}
                onConfirm={(ids) => { void handleAdd(ids) }}
              />
            )}
          </TableCell>
        </TableRow>
      )}
    </>
  )
}
