'use client'

import { useSavedColumns } from '@/lib/react/use-saved-columns'
import { SAVED_COLUMNS_KEYS, parseColumnList } from '@/lib/ui/saved-columns'
import { INVOICING_STATE_LABELS, INVOICING_STATES, type InvoicingState } from '@/lib/domain/sales/invoicing-state-labels'
import { useState, useEffect } from 'react'
import Link from 'next/link'
import { useRouter, usePathname, useSearchParams } from 'next/navigation'
import { summariseFulfilment, FULFILMENT_TONE_CLASS } from '@/lib/domain/sales/fulfilment-summary'
import type { SoListResult, SoRow, SoStatus } from '@/app/actions/sales'
import { PaginationBar } from '@/components/ui/pagination-bar'
import { ArchivedBadge, OrderListSummary } from '@/components/lists/order-list-summary'
import { orderListHref, shouldResyncSearchInput, withSearchQuery, type OrderListUrlState } from '@/lib/domain/lists/order-list-url'
import { WmsOrderStatusChip } from '@/components/sales/wms-order-status-chip'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuCheckboxItem } from '@/components/ui/dropdown-menu'
import { MobileRecordCard, MobileRecordField, MobileRecordList, ResponsiveTableLayout } from '@/components/ui/mobile-records'
import { ChevronRight, Search, Settings2, Filter, ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react'
import { DEFAULT_SO_SORT, normaliseSoSort, type SoSortField } from '@/lib/domain/lists/order-list-query'
import { useBaseCurrency } from '@/components/providers/base-currency-provider'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { formatMoney } from '@/lib/utils'
import { countryName } from '@/lib/countries'
import { SoBulkActionBar } from '@/components/sales/so-bulk-actions'
import { StatusBadge } from '@/components/ui/status-badge'
import { AwaitingPaymentBadge } from '@/components/sales/awaiting-payment-badge'

const STATUS_LABELS: Record<SoStatus, string> = {
  DRAFT: 'Draft',
  PENDING_PAYMENT: 'Pending Payment',
  ON_HOLD: 'On Hold',
  PROCESSING: 'Processing',
  ALLOCATED: 'Allocated',
  PICKING: 'Picking',
  PACKING: 'Packing',
  SHIPPED: 'Shipped',
  COMPLETED: 'Completed',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
}


const INVOICING_FILTERS: readonly InvoicingState[] = INVOICING_STATES
const FILTER_STATUSES: SoStatus[] = ['DRAFT', 'PENDING_PAYMENT', 'ON_HOLD', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING', 'SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED']

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime()
  const mins = Math.floor(diff / 60000)
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  const days = Math.floor(hrs / 24)
  return `${days}d ago`
}

// ---------------------------------------------------------------------------
// Column definitions
// ---------------------------------------------------------------------------

type ColKey = 'order' | 'customer' | 'status' | 'total' | 'warehouse' | 'created' | 'items'
  | 'source' | 'country' | 'payment' | 'shipping' | 'orderDate' | 'shippedDate'
  | 'deliveredDate' | 'invoiceStatus' | 'stockStatus' | 'cogs' | 'profit' | 'wms' | 'wmsPush'

type ColDef = { key: ColKey; label: string; align?: 'right' }

const ALL_COLUMNS: ColDef[] = [
  { key: 'order', label: 'Order' },
  { key: 'customer', label: 'Customer' },
  { key: 'status', label: 'Status' },
  { key: 'total', label: 'Total', align: 'right' },
  { key: 'warehouse', label: 'Warehouse' },
  { key: 'created', label: 'Created' },
  { key: 'items', label: 'Items' },
  { key: 'source', label: 'Source' },
  { key: 'country', label: 'Country' },
  { key: 'payment', label: 'Payment' },
  { key: 'shipping', label: 'Shipping' },
  { key: 'orderDate', label: 'Order Date' },
  { key: 'shippedDate', label: 'Shipped' },
  { key: 'deliveredDate', label: 'Delivered' },
  { key: 'invoiceStatus', label: 'Invoice' },
  { key: 'stockStatus', label: 'Stock Status' },
  { key: 'cogs', label: 'COGS', align: 'right' },
  { key: 'profit', label: 'Profit %', align: 'right' },
  { key: 'wms', label: 'WMS Status' },
  { key: 'wmsPush', label: 'WMS Dispatch' },
]

const WMS_PUSH_TONE: Record<string, string> = {
  SYNCED: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  PENDING_CREATE: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200',
  HELD: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  CANCELLED: 'bg-muted text-muted-foreground',
  DEAD_LETTER: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
  PRE_CUTOVER: 'bg-muted text-muted-foreground',
}
const WMS_PUSH_LABEL: Record<string, string> = {
  SYNCED: 'Pushed', PENDING_CREATE: 'Queued', PENDING_CANCEL: 'Cancelling', HELD: 'Held', CANCELLED: 'Cancelled', DEAD_LETTER: 'Failed', PRE_CUTOVER: 'Pre-cutover (bridge)',
  // o3d-92fu: the payload could not be built from this order's own data — no push was attempted.
  VALIDATION_FAILED: 'Payload invalid',
}

/** Columns the server can sort by (the sort runs in the database, across every order). */
const SORT_FIELD_BY_COL: Partial<Record<ColKey, SoSortField>> = {
  order: 'order', customer: 'customer', status: 'status', total: 'total', warehouse: 'warehouse',
  created: 'created', items: 'items', shippedDate: 'shippedDate', payment: 'payment', shipping: 'shipping',
}

const DEFAULT_VISIBLE: ColKey[] = ['order', 'customer', 'status', 'total', 'warehouse', 'created', 'items']
const COLUMN_KEYS = ALL_COLUMNS.map((c) => c.key)
const FIXED_COLS: ColKey[] = ['order']

// ---------------------------------------------------------------------------
// Derivations
// ---------------------------------------------------------------------------

function FulfilmentChip({ so }: { so: SoRow }) {
  const f = summariseFulfilment(so.status, so.shipmentStatuses, so.shipmentOutstandingQty)
  if (!f) return null
  return (
    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${FULFILMENT_TONE_CLASS[f.tone]}`}>
      {f.label}
    </span>
  )
}

/** A quote is a draft with a flag: the badges say so, and say when its validity date has passed. */
function QuoteBadges({ so }: { so: SoRow }) {
  return (
    <>
      <span className="inline-flex items-center rounded-full border border-blue-300 bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-800 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-200" title={so.quoteValidUntil ? `Valid until ${so.quoteValidUntil}` : undefined}>
        Quote
      </span>
      {so.quoteExpired && (
        <span className="inline-flex items-center rounded-full border border-red-300 bg-red-50 px-2 py-0.5 text-xs font-medium text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200" title={`Expired on ${so.quoteValidUntil}`}>
          Expired
        </span>
      )}
    </>
  )
}

function invoiceStatus(so: SoRow): { label: string; cls: string } {
  // Refund state is orthogonal to the lifecycle status now — read refundStatus.
  if (so.refundStatus === 'FULL') return { label: 'Refunded', cls: 'bg-red-100 text-red-800' }
  if (so.refundStatus === 'PARTIAL') return { label: 'Part. Refunded', cls: 'bg-orange-100 text-orange-800' }
  if (so.paidAt && so.paymentRemovedForeign) return { label: 'Part paid', cls: 'bg-amber-100 text-amber-800' }
  if (so.paidAt) return { label: 'Paid', cls: 'bg-green-100 text-green-800' }
  if (so.invoiceNumber) return { label: 'Invoiced', cls: 'bg-purple-100 text-purple-800' }
  return { label: 'Pending', cls: 'bg-gray-100 text-gray-800' }
}

function stockStatus(status: SoStatus): string {
  switch (status) {
    case 'DRAFT': case 'ON_HOLD': return '—'
    case 'PENDING_PAYMENT': return 'Awaiting Payment'
    case 'PROCESSING': return 'Unallocated'
    case 'ALLOCATED': case 'PICKING': case 'PACKING': return 'Allocated'
    case 'SHIPPED': return 'Shipped'
    case 'COMPLETED': case 'DELIVERED': return 'Fulfilled'
    default: return '—'
  }
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

type Props = {
  list: SoListResult
  currencySymbols?: Record<string, string>
  currencyPositions?: Record<string, 'PREFIX' | 'POSTFIX'>
  /** This browser's saved column choice, read from its cookie by the page. */
  savedColumns?: string | null
}

export function SoListClient({ list, currencySymbols = {}, currencyPositions = {}, savedColumns = null }: Props) {
  const baseCurrency = useBaseCurrency()
  const formatDateTime = useFormatDateTime()
  const fmtDate = (iso: string | null) => (iso ? formatDateTime(iso, { day: 'numeric', month: 'short', year: 'numeric' }) : '—')
  const sym = (code: string) => currencySymbols[code] ?? (code === baseCurrency.code ? baseCurrency.symbol : code)
  const symPos = (code: string) => currencyPositions[code] ?? (code === baseCurrency.code ? baseCurrency.symbolPosition : undefined)
  const fmtForeign = (value: number, code: string) => formatMoney(value, sym(code), symPos(code))
  const fmtBase = (value: number) => formatMoney(value, baseCurrency.symbol, baseCurrency.symbolPosition)
  // Search, status filter and page live in the URL and run in the database (all orders, not the newest 200).
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const urlState: OrderListUrlState = {
    q: searchParams.get('q') ?? '',
    statuses: (searchParams.get('status') ?? '').split(',').filter(Boolean),
    invoicing: (searchParams.get('invoicing') ?? '').split(',').filter(Boolean),
    page: list.page,
    showCompleted: searchParams.get('completed') === '1',
    includeArchived: searchParams.get('archived') === '1',
    invoiced: false,
    returned: false,
    quotes: searchParams.get('quotes') === '1',
    customFieldKey: list.appliedCustomField?.key,
    customFieldValue: list.appliedCustomField?.value,
    // Only a sort the user chose goes back into the address; the default stays out of it.
    sort: searchParams.get('sort') ?? undefined,
    dir: searchParams.get('dir') ?? undefined,
  }
  const activeSort = normaliseSoSort(urlState.sort, urlState.dir)
  const statusFilters = new Set(urlState.statuses as SoStatus[])
  const invoicingFilters = new Set((urlState.invoicing ?? []) as InvoicingState[])
  const [search, setSearch] = useState(urlState.q)
  const [lastPushedQ, setLastPushedQ] = useState(urlState.q)
  const [seenUrlQ, setSeenUrlQ] = useState(urlState.q)

  function navigate(patch: Partial<OrderListUrlState>) {
    router.push(orderListHref(pathname, { ...urlState, page: 1, ...patch }))
  }

  // Back/Forward (or a link) changed the address's q: show it in the box. Done during render (not in
  // an effect) and only for a change we did not make ourselves, so typing is never overwritten.
  if (urlState.q !== seenUrlQ) {
    setSeenUrlQ(urlState.q)
    if (shouldResyncSearchInput(urlState.q, lastPushedQ)) {
      setLastPushedQ(urlState.q)
      setSearch(urlState.q)
    }
  }

  // Debounced: push the search to the address so the server queries every order. The address is built
  // from the live query string when the timer fires, so a filter changed meanwhile is kept.
  useEffect(() => {
    const q = search.trim()
    if (q === lastPushedQ) return
    const t = setTimeout(() => {
      setLastPushedQ(q)
      router.push(withSearchQuery(pathname, window.location.search, q))
    }, 400)
    return () => clearTimeout(t)
  }, [search, lastPushedQ, router, pathname])

  // Column visibility
  const [storedCols, saveCols] = useSavedColumns(SAVED_COLUMNS_KEYS.salesOrders, savedColumns)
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

  function toggleSort(field: SoSortField) {
    const firstDir = field === DEFAULT_SO_SORT.sort ? DEFAULT_SO_SORT.dir : 'asc'
    navigate({ sort: field, dir: activeSort.sort === field ? (activeSort.dir === 'asc' ? 'desc' : 'asc') : firstDir })
  }

  function toggleStatus(s: SoStatus) {
    const next = new Set(statusFilters)
    if (next.has(s)) next.delete(s); else next.add(s)
    navigate({ statuses: [...next] })
  }

  function toggleInvoicing(s: InvoicingState) {
    const next = new Set(invoicingFilters)
    if (next.has(s)) next.delete(s); else next.add(s)
    navigate({ invoicing: [...next] })
  }

  const filtered = list.rows

  // Row selection for bulk actions. It is per page: ids that are no longer on the page (page change,
  // filter, refresh after an action) drop out of it.
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [seenRows, setSeenRows] = useState(list.rows)
  if (seenRows !== list.rows) {
    setSeenRows(list.rows)
    const onPage = new Set(list.rows.map((r) => r.id))
    const kept = [...selected].filter((id) => onPage.has(id))
    if (kept.length !== selected.size) setSelected(new Set(kept))
  }
  const selectedIds = filtered.filter((r) => selected.has(r.id)).map((r) => r.id)
  const allOnPageSelected = filtered.length > 0 && selectedIds.length === filtered.length
  function toggleRow(id: string) {
    setSelected((prev) => {
      const n = new Set(prev)
      if (n.has(id)) n.delete(id); else n.add(id)
      return n
    })
  }
  function toggleAllOnPage() {
    setSelected(allOnPageSelected ? new Set() : new Set(filtered.map((r) => r.id)))
  }
  const searching = urlState.q.trim().length > 0
  const hideNotices: string[] = []
  if (list.queryTooShort) hideNotices.push('Type at least 3 characters to search. Shorter text only matches an exact order number.')
  if (list.hides.completed && list.hiddenCompletedCount > 0) {
    hideNotices.push(`${list.hiddenCompletedCount.toLocaleString('en-GB')} completed and delivered orders are hidden. Untick "Hide completed" to see them. Searching always includes them.`)
  }
  if (list.hides.archived && list.hiddenArchivedCount > 0) {
    hideNotices.push(`${list.hiddenArchivedCount.toLocaleString('en-GB')} archived orders are hidden. Tick "Include archived" to see them. Searching always includes them.`)
  }
  const buildHref = (p: number) => orderListHref(pathname, { ...urlState, page: p })

  // ---------------------------------------------------------------------------
  // Cell renderers
  // ---------------------------------------------------------------------------

  function renderCell(key: ColKey, so: SoRow) {
    switch (key) {
      case 'order':
        return (
          <TableCell key={key} className="font-mono text-xs font-medium">
            <Link href={`/sales/${so.id}`} className="hover:underline">
              {so.displayOrderNumber}
            </Link>
            {so.archived && <ArchivedBadge />}
          </TableCell>
        )
      case 'customer':
        return (
          <TableCell key={key}>
            <div>{so.customerName ?? '—'}</div>
            {so.customerEmail && <div className="text-xs text-muted-foreground">{so.customerEmail}</div>}
          </TableCell>
        )
      case 'status':
        return (
          <TableCell key={key} className="space-x-1">
            <StatusBadge domain="salesOrder" status={so.status} size="sm" />
            {so.awaitingPayment && <AwaitingPaymentBadge compact />}
            {so.isQuote && <QuoteBadges so={so} />}
            <FulfilmentChip so={so} />
          </TableCell>
        )
      case 'total':
        return (
          <TableCell key={key} className="text-right tabular-nums">
            <span className="font-semibold">{fmtForeign(so.totalForeign, so.currency)}</span>
            {so.currency !== baseCurrency.code && (
              <span className="text-muted-foreground text-xs font-normal ml-1">({fmtBase(so.totalBase)})</span>
            )}
          </TableCell>
        )
      case 'warehouse':
        return <TableCell key={key} className="text-muted-foreground text-xs">{so.shipFromWarehouseName ?? '—'}</TableCell>
      case 'created':
        return <TableCell key={key} className="text-muted-foreground text-xs">{timeAgo(so.createdAt)}</TableCell>
      case 'items':
        return <TableCell key={key} className="text-muted-foreground text-xs">{so.lineCount}</TableCell>
      case 'source':
        return (
          <TableCell key={key} className="text-xs">
            <span className="text-muted-foreground">{so.sourceLabel}</span>
          </TableCell>
        )
      case 'country':
        return (
          <TableCell key={key} className="text-xs">
            {so.shippingCountryCode ? (
              <span className="inline-flex items-center gap-1">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={`https://flagcdn.com/16x12/${so.shippingCountryCode.toLowerCase()}.png`}
                  alt={so.shippingCountryCode}
                  className="h-3 w-4 object-cover"
                />
                <span className="text-muted-foreground">{countryName(so.shippingCountryCode)}</span>
              </span>
            ) : '—'}
          </TableCell>
        )
      case 'payment':
        return <TableCell key={key} className="text-muted-foreground text-xs">{so.paymentMethodTitle ?? '—'}</TableCell>
      case 'shipping':
        return <TableCell key={key} className="text-muted-foreground text-xs">{so.shippingService ?? '—'}</TableCell>
      case 'orderDate':
        return <TableCell key={key} className="text-muted-foreground text-xs">{fmtDate(so.externalOrderDate ?? so.createdAt)}</TableCell>
      case 'shippedDate':
        return <TableCell key={key} className="text-muted-foreground text-xs">{fmtDate(so.shippedAt)}</TableCell>
      case 'deliveredDate':
        return (
          <TableCell key={key} className="text-muted-foreground text-xs">
            {so.status === 'DELIVERED' || so.status === 'COMPLETED' ? 'Yes' : '—'}
          </TableCell>
        )
      case 'invoiceStatus': {
        const inv = invoiceStatus(so)
        return (
          <TableCell key={key}>
            <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${inv.cls}`}>
              {inv.label}
            </span>
          </TableCell>
        )
      }
      case 'stockStatus':
        return <TableCell key={key} className="text-muted-foreground text-xs">{stockStatus(so.status)}</TableCell>
      case 'cogs':
        return (
          <TableCell key={key} className="text-right tabular-nums text-xs">
            {so.cogsBase != null ? fmtBase(so.cogsBase) : '—'}
          </TableCell>
        )
      case 'profit': {
        const pct = so.profitMarginPercent
        return (
          <TableCell key={key} className={`text-right tabular-nums text-xs ${pct != null ? (pct >= 0 ? 'text-green-600' : 'text-red-600') : 'text-muted-foreground'}`}>
            {pct != null ? `${pct.toFixed(1)}%` : '—'}
          </TableCell>
        )
      }
      case 'wms':
        return (
          <TableCell key={key}>
            {so.wmsStatus ? <WmsOrderStatusChip status={so.wmsStatus} /> : <span className="text-muted-foreground text-xs">—</span>}
          </TableCell>
        )
      case 'wmsPush':
        return (
          <TableCell key={key}>
            {so.wmsPush ? (
              <span
                className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${WMS_PUSH_TONE[so.wmsPush.state] ?? 'bg-muted text-muted-foreground'}`}
                title={so.wmsPush.lastError ?? undefined}
              >
                {WMS_PUSH_LABEL[so.wmsPush.state] ?? so.wmsPush.state}
              </span>
            ) : (
              <span className="text-muted-foreground text-xs">—</span>
            )}
          </TableCell>
        )
    }
  }

  // Visible column defs (preserving order)
  const costsHidden = list.rows.some((r) => r.costsHidden)
  const isCostCol = (k: ColKey) => k === 'cogs' || k === 'profit'
  const visCols = ALL_COLUMNS.filter((c) => colSet.has(c.key) && !(costsHidden && isCostCol(c.key)))

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-1" role="tablist" aria-label="Order type">
        <Button role="tab" aria-selected={!urlState.quotes} variant={urlState.quotes ? 'outline' : 'default'} size="sm" className="h-8 text-xs" onClick={() => navigate({ quotes: false })}>
          All orders
        </Button>
        <Button role="tab" aria-selected={urlState.quotes} variant={urlState.quotes ? 'default' : 'outline'} size="sm" className="h-8 text-xs" onClick={() => navigate({ quotes: true })}>
          Quotes
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-48 max-w-xs">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder="Search order, customer, SKU, tracking…"
            aria-label="Search sales orders"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-8 h-8 text-sm"
          />
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="outline" size="sm" className="h-8 text-xs" />}>
            <Filter className="h-3.5 w-3.5 mr-1.5" />
            {statusFilters.size === 0 ? 'All Statuses' : statusFilters.size === 1 ? STATUS_LABELS[[...statusFilters][0]] : `${statusFilters.size} statuses`}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {FILTER_STATUSES.map((s) => (
              <DropdownMenuCheckboxItem key={s} checked={statusFilters.has(s)} onCheckedChange={() => toggleStatus(s)}>
                {STATUS_LABELS[s]}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="outline" size="sm" className="h-8 text-xs" />}>
            <Filter className="h-3.5 w-3.5 mr-1.5" />
            {invoicingFilters.size === 0 ? 'Invoicing: all' : invoicingFilters.size === 1 ? INVOICING_STATE_LABELS[[...invoicingFilters][0]] : `${invoicingFilters.size} invoicing states`}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {INVOICING_FILTERS.map((s) => (
              <DropdownMenuCheckboxItem key={s} checked={invoicingFilters.has(s)} onCheckedChange={() => toggleInvoicing(s)}>
                {INVOICING_STATE_LABELS[s]}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        {list.customFieldFilters.length > 0 && (
          <select
            aria-label="Filter by custom field"
            className="h-8 rounded-md border border-input bg-background px-2 text-xs"
            value={list.appliedCustomField ? `${list.appliedCustomField.key}:${list.appliedCustomField.value}` : ''}
            onChange={(e) => {
              // The key is a slug (no colon), so the first colon separates it from the chosen value.
              const at = e.target.value.indexOf(':')
              const key = at > 0 ? e.target.value.slice(0, at) : ''
              const value = at > 0 ? e.target.value.slice(at + 1) : ''
              navigate(key && value ? { customFieldKey: key, customFieldValue: value } : { customFieldKey: undefined, customFieldValue: undefined })
            }}
          >
            <option value="">Any custom field</option>
            {list.customFieldFilters.map((field) => (
              <optgroup key={field.key} label={field.label}>
                {field.choices.map((choice) => (
                  <option key={`${field.key}:${choice.value}`} value={`${field.key}:${choice.value}`}>{field.label}: {choice.label}</option>
                ))}
              </optgroup>
            ))}
          </select>
        )}
        <label
          className="flex items-center gap-1.5 text-xs"
          title={searching || statusFilters.size > 0 || invoicingFilters.size > 0 ? 'A search, a status pick or an invoicing pick always includes completed orders' : undefined}
        >
          <input
            type="checkbox"
            className="accent-primary h-3.5 w-3.5"
            checked={!urlState.showCompleted && !searching && statusFilters.size === 0 && invoicingFilters.size === 0}
            disabled={searching || statusFilters.size > 0 || invoicingFilters.size > 0}
            onChange={(e) => navigate({ showCompleted: !e.target.checked })}
          />
          Hide completed
        </label>
        <label className="flex items-center gap-1.5 text-xs" title={searching ? 'A search always includes archived orders' : undefined}>
          <input
            type="checkbox"
            className="accent-primary h-3.5 w-3.5"
            checked={searching || urlState.includeArchived}
            disabled={searching}
            onChange={(e) => navigate({ includeArchived: e.target.checked })}
          />
          Include archived
        </label>
        {/* Phone cards have no column headers, so the sort is a list here. */}
        <select
          aria-label="Sort orders"
          className="h-8 rounded-md border border-input bg-background px-2 text-xs md:hidden"
          value={`${activeSort.sort}:${activeSort.dir}`}
          onChange={(e) => {
            const [sort, dir] = e.target.value.split(':')
            navigate({ sort, dir })
          }}
        >
          {ALL_COLUMNS.flatMap((c) => {
            const field = SORT_FIELD_BY_COL[c.key]
            if (!field) return []
            return (['asc', 'desc'] as const).map((dir) => (
              <option key={`${field}:${dir}`} value={`${field}:${dir}`}>Sort: {c.label}, {dir === 'asc' ? 'ascending' : 'descending'}</option>
            ))
          })}
        </select>
        <Button variant="outline" size="sm" className="hidden h-8 md:inline-flex" onClick={openColPicker} title="Column settings">
          <Settings2 className="h-4 w-4" />
        </Button>
      </div>

      <OrderListSummary page={list.page} pageSize={list.pageSize} total={list.total} noun="sales orders" notices={hideNotices} />

      <SoBulkActionBar selectedIds={selectedIds} onClear={() => setSelected(new Set())} />

      {filtered.length === 0 ? (
        <p className="text-sm text-muted-foreground py-8 text-center">
          {searching ? `No sales orders match "${urlState.q.trim()}" in any order, including completed and archived.` : (urlState.quotes ? 'No quotes found.' : 'No sales orders found.')}
        </p>
      ) : (
        <ResponsiveTableLayout
          mobile={(
            <MobileRecordList>
              {filtered.map((so) => {
                const invoice = invoiceStatus(so)
                return (
                  <MobileRecordCard key={so.id}>
                    <div className="flex items-start justify-between gap-3">
                      <input
                        type="checkbox"
                        className="accent-primary mt-1 h-4 w-4"
                        aria-label={`Select order ${so.displayOrderNumber}`}
                        checked={selected.has(so.id)}
                        onChange={() => toggleRow(so.id)}
                      />
                      <div className="min-w-0 flex-1">
                        <Link href={`/sales/${so.id}`} className="font-mono text-sm font-medium text-primary hover:underline">
                          {so.displayOrderNumber}
                        </Link>
                        {so.archived && <ArchivedBadge />}
                        <p className="mt-1 text-sm font-medium leading-tight">{so.customerName ?? '—'}</p>
                        {so.customerEmail && (
                          <p className="mt-0.5 text-xs text-muted-foreground break-all">{so.customerEmail}</p>
                        )}
                      </div>
                      <div className="flex flex-col items-end gap-2">
                        <StatusBadge domain="salesOrder" status={so.status} size="sm" />
                        {so.awaitingPayment && <AwaitingPaymentBadge compact />}
            {so.isQuote && <QuoteBadges so={so} />}
                        <FulfilmentChip so={so} />
                        <span className="text-sm font-semibold tabular-nums">
                          {fmtForeign(so.totalForeign, so.currency)}
                        </span>
                      </div>
                    </div>

                    <div className="mt-3 grid grid-cols-2 gap-2">
                      <MobileRecordField label="Warehouse" value={so.shipFromWarehouseName ?? '—'} />
                      <MobileRecordField label="Created" value={timeAgo(so.createdAt)} />
                      <MobileRecordField label="Items" value={so.lineCount} />
                      <MobileRecordField label="Invoice" value={invoice.label} />
                    </div>

                    <div className="mt-3 flex items-center justify-between gap-3 border-t border-border pt-3">
                      <div className="min-w-0 text-xs text-muted-foreground">
                        <span>{so.shippingCountryCode ? countryName(so.shippingCountryCode) : 'No country'}</span>
                        <span className="mx-1.5">·</span>
                        <span>{stockStatus(so.status)}</span>
                      </div>
                      <Link href={`/sales/${so.id}`} className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline">
                        View
                        <ChevronRight className="h-4 w-4" />
                      </Link>
                    </div>
                  </MobileRecordCard>
                )
              })}
            </MobileRecordList>
          )}
          desktop={(
            <Table containerClassName="max-h-[calc(100vh-16rem)] rounded-md border" className="min-w-[700px]">
              <TableHeader className="bg-muted/50">
                <TableRow>
                  <TableHead className="w-8">
                    <input
                      type="checkbox"
                      className="accent-primary h-3.5 w-3.5"
                      aria-label="Select all orders on this page"
                      checked={allOnPageSelected}
                      ref={(el) => { if (el) el.indeterminate = selectedIds.length > 0 && !allOnPageSelected }}
                      onChange={toggleAllOnPage}
                    />
                  </TableHead>
                  {visCols.map((c) => {
                    const field = SORT_FIELD_BY_COL[c.key]
                    const sorted = field !== undefined && activeSort.sort === field
                    const Arrow = !sorted ? ArrowUpDown : activeSort.dir === 'asc' ? ArrowUp : ArrowDown
                    return (
                      <TableHead
                        key={c.key}
                        className={c.align === 'right' ? 'text-right' : undefined}
                        aria-sort={sorted ? (activeSort.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                      >
                        {field ? (
                          <button
                            type="button"
                            className={`inline-flex min-h-6 items-center gap-1 hover:text-foreground ${c.align === 'right' ? 'flex-row-reverse' : ''}`}
                            onClick={() => toggleSort(field)}
                          >
                            {c.label}
                            <Arrow aria-hidden="true" className={`h-3 w-3 ${sorted ? '' : 'opacity-40'}`} />
                          </button>
                        ) : c.label}
                      </TableHead>
                    )
                  })}
                  <TableHead className="w-8" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((so) => (
                  <TableRow key={so.id} data-state={selected.has(so.id) ? 'selected' : undefined}>
                    <TableCell className="w-8">
                      <input
                        type="checkbox"
                        className="accent-primary h-3.5 w-3.5"
                        aria-label={`Select order ${so.displayOrderNumber}`}
                        checked={selected.has(so.id)}
                        onChange={() => toggleRow(so.id)}
                      />
                    </TableCell>
                    {visCols.map((c) => renderCell(c.key, so))}
                    <TableCell>
                      <Link href={`/sales/${so.id}`} aria-label={`Open order ${so.orderNumber ?? so.id}`}>
                        <ChevronRight aria-hidden="true" className="h-4 w-4 text-muted-foreground" />
                      </Link>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        />
      )}

      <PaginationBar page={list.page} totalPages={list.pageCount} buildHref={buildHref} />

      {/* Column picker dialog */}
      <Dialog open={showColPicker} onOpenChange={setShowColPicker}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Visible Columns</DialogTitle>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-1 py-2">
            {ALL_COLUMNS.filter((c) => !(costsHidden && isCostCol(c.key))).map((c) => {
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
                  <span className={fixed ? 'text-muted-foreground' : ''}>{c.label}</span>
                </label>
              )
            })}
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setShowColPicker(false)}>Cancel</Button>
            <Button size="sm" onClick={applyColPicker}>Apply</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
