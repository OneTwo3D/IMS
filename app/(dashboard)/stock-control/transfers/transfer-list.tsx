'use client'

import { useEffect, useState, useTransition } from 'react'
import { useResyncedState } from '@/lib/react/use-render-sync'
import { useRouter, useSearchParams } from 'next/navigation'
import { ChevronDown, ChevronUp, Pencil, X, Truck, PackageCheck, Ban, Loader2, Upload } from 'lucide-react'
import { createWmsTransferAsn } from '@/app/actions/wms-asn'
import { ForeignAsnMarksPanel } from '@/components/wms/foreign-asn-marks'
import { AsnBookedInRecheck } from '@/components/wms/asn-booked-in-recheck'
import { AsnReservationRetire } from '@/components/wms/asn-reservation-retire'
import type {
  WmsCreateAsnInput,
  WmsTransferAsnState,
} from '@/lib/connectors/wms/asn-types'
import { isConfirmedOpenAsn } from '@/lib/connectors/wms/asn-types'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Card } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { MobileRecordCard, MobileRecordField, MobileRecordList, ResponsiveTableLayout } from '@/components/ui/mobile-records'
import {
  dispatchTransfer,
  receiveTransfer,
  receiveTransferPartial,
  cancelTransfer,
  cancelDispatchedTransfer,
  updateTransferDraft,
  type TransferRow,
  type TransferLine,
} from '@/app/actions/transfers'
import type { PickerProduct } from '@/app/actions/product-picker'
import { useProductPickerSearch } from '@/components/inventory/use-product-picker-search'
import type { StockLevelEntry } from '@/lib/domain/inventory/stock-level-map'
import { ProductLink } from '@/components/inventory/product-link'
import { SkipGoodsInField, SkipGoodsInNote, qualifiesForSkipGoodsIn, type SkipGoodsInPair } from './skip-goods-in-field'
import { ScannerParcelNote } from './scanner-parcel-note'
import { ProductThumb } from '@/components/inventory/product-thumb'
import { ReservedStockDialog, confirmedReleasesOf } from '@/components/inventory/reserved-stock-dialog'
import type { ConfirmedRelease, ReservedStockWarning } from '@/lib/domain/inventory/transfer-reserved-types'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { StatusBadge } from '@/components/ui/status-badge'



const DATE_TIME_OPTS: Intl.DateTimeFormatOptions = {
  day: '2-digit', month: 'short', year: 'numeric',
  hour: '2-digit', minute: '2-digit',
}

function formatAsnStatus(status: string) {
  return status.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (char) => char.toUpperCase())
}

type Warehouse = { id: string; code: string; name: string }
type StockLevels = Record<string, Record<string, StockLevelEntry>>

function stockAt(stockLevels: StockLevels, productId: string, warehouseId: string): StockLevelEntry {
  return stockLevels[productId]?.[warehouseId] ?? { total: 0, available: 0 }
}

function StockCell({ entry, dim }: { entry: StockLevelEntry; dim?: boolean }) {
  const { total, available } = entry
  return (
    <span className={`font-mono text-xs text-right ${dim ? 'text-muted-foreground' : available <= 0 ? 'text-destructive' : 'text-foreground'}`}>
      {total}{total !== available ? <span className="text-muted-foreground"> ({available})</span> : null}
    </span>
  )
}

// ---------------------------------------------------------------------------
// Edit draft inline
// ---------------------------------------------------------------------------

function EditDraftForm({
  transfer,
  warehouses,
  stockLevels: initialStockLevels,
  skipGoodsInPairs,
  onSaved,
  onCancel,
}: {
  transfer: TransferRow
  warehouses: Warehouse[]
  stockLevels: StockLevels
  skipGoodsInPairs: SkipGoodsInPair[]
  onSaved: (t: TransferRow) => void
  onCancel: () => void
}) {
  const [fromId, setFromId] = useState(transfer.fromWarehouseId)
  const [toId, setToId] = useState(transfer.toWarehouseId)
  const [notes, setNotes] = useState(transfer.notes ?? '')
  const [skipGoodsIn, setSkipGoodsIn] = useState(transfer.skipWmsGoodsIn)
  const [lines, setLines] = useState<(TransferLine & { key: number })[]>(
    transfer.lines.map((l, i) => ({ key: i, ...l }))
  )
  const [nextKey, setNextKey] = useState(transfer.lines.length)
  const [search, setSearch] = useState('')
  const [searchFocused, setSearchFocused] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reserved, setReserved] = useState<ReservedStockWarning | null>(null)

  // The search runs on the server (debounced); the stock of each match arrives with it and is kept for the lines.
  const picker = useProductPickerSearch('stock-transfer', search, { stockLevels: initialStockLevels, limit: 8, excludeIds: lines.map((l) => l.productId) })
  const stockLevels = picker.stockLevels
  const searchResults = picker.results.filter((p) => !lines.some((l) => l.productId === p.id))

  function addProduct(p: PickerProduct) {
    setLines((prev) => [...prev, { key: nextKey, productId: p.id, sku: p.sku, productName: p.name, qty: 0 }])
    setNextKey((k) => k + 1)
    setSearch('')
  }

  async function handleSave(confirmReservedReleases?: ConfirmedRelease[]) {
    setError(null)
    const valid = lines.filter((l) => l.qty > 0)
    if (valid.length === 0) { setError('Add at least one product with qty > 0.'); return }
    if (fromId === toId) { setError('Warehouses must be different.'); return }
    setSaving(true)
    const res = await updateTransferDraft(transfer.id, fromId, toId, valid, notes, { skipWmsGoodsIn: skipGoodsIn && qualifiesForSkipGoodsIn(skipGoodsInPairs, fromId, toId), confirmReservedReleases })
    setSaving(false)
    setReserved(res.needsReservedConfirm ?? null)
    if (res.needsReservedConfirm) return
    if (res.success && res.transfer) { onSaved(res.transfer) }
    else { setError(res.message ?? 'Failed to save.') }
  }

  return (
    <div className="p-4 space-y-4 border-t border-border bg-muted/10">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 max-w-lg">
        <div>
          <p className="text-xs text-muted-foreground mb-1">From</p>
          <Select value={fromId} onChange={(e) => setFromId(e.target.value)} className="h-8 text-xs">
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}
          </Select>
        </div>
        <div>
          <p className="text-xs text-muted-foreground mb-1">To</p>
          <Select value={toId} onChange={(e) => setToId(e.target.value)} className="h-8 text-xs">
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}
          </Select>
        </div>
      </div>

      <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Notes (optional)" className="h-8 text-sm max-w-lg" />

      <SkipGoodsInField pairs={skipGoodsInPairs} fromId={fromId} toId={toId} checked={skipGoodsIn} onChange={setSkipGoodsIn} />

      {/* Product search */}
      <div className="relative max-w-md">
        <Input
          placeholder="Add product…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onFocus={() => setSearchFocused(true)}
          onBlur={() => setTimeout(() => setSearchFocused(false), 150)}
          autoComplete="off"
          className="h-8 text-sm"
        />
        {searchFocused && searchResults.length > 0 && (
          <div className="absolute z-20 top-full mt-1 w-full bg-background border border-border rounded-lg shadow-lg overflow-hidden">
            {searchResults.map((p) => (
              <button key={p.id} type="button"
                className="w-full text-left px-3 py-1.5 text-sm hover:bg-muted flex items-center gap-3 border-b border-border/50 last:border-0"
                onMouseDown={() => addProduct(p)}>
                <span className="font-mono text-xs w-24 shrink-0 truncate">{p.sku}</span>
                <span className="text-muted-foreground truncate text-xs flex-1">{p.name}</span>
                {(() => { const s = stockAt(stockLevels, p.id, fromId); return <span className="text-xs font-mono text-muted-foreground shrink-0">{s.total === s.available ? s.total : `${s.total} (${s.available})`}</span> })()}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Lines */}
      {lines.length > 0 && (
        <div className="border border-border rounded-md overflow-x-auto">
          <div className="min-w-[500px]">
          <div className="grid grid-cols-[2fr_auto_auto_auto_auto] gap-2 px-3 py-1.5 bg-muted/30 text-xs font-medium text-muted-foreground border-b border-border">
            <span>Product</span>
            <span className="w-24 text-right">From {warehouses.find((w) => w.id === fromId)?.code ?? ''}</span>
            <span className="w-24 text-right">To {warehouses.find((w) => w.id === toId)?.code ?? ''}</span>
            <span className="w-16 text-right">Qty</span>
            <span className="w-6" />
          </div>
          {lines.map((line) => {
            const from = stockAt(stockLevels, line.productId, fromId)
            const to = stockAt(stockLevels, line.productId, toId)
            return (
              <div key={line.key} className="grid grid-cols-[2fr_auto_auto_auto_auto] gap-2 px-3 py-1.5 items-center border-b border-border/40 last:border-0">
                <div className="min-w-0">
                  <ProductLink productId={line.productId} sku={line.sku} name={line.productName} skuClassName="font-mono text-xs font-medium" />
                </div>
                <div className="w-24 text-right"><StockCell entry={from} /></div>
                <div className="w-24 text-right"><StockCell entry={to} dim /></div>
                <Input
                  type="number" min="1" step="1"
                  value={line.qty === 0 ? '' : line.qty}
                  onChange={(e) => setLines((prev) => prev.map((l) => l.key === line.key ? { ...l, qty: Number(e.target.value) || 0 } : l))}
                  placeholder="0"
                  className={`h-7 w-16 text-right text-xs font-mono ${line.qty > from.available && from.available > 0 ? 'border-destructive' : ''}`}
                />
                <Button type="button" variant="ghost" size="icon" className="h-6 w-6 text-muted-foreground hover:text-destructive"
                  title="Remove line" aria-label="Remove line"
                  onClick={() => setLines((prev) => prev.filter((l) => l.key !== line.key))}>
                  <X className="h-3 w-3" />
                </Button>
              </div>
            )
          })}
          </div>
        </div>
      )}

      <div className="flex items-center gap-3">
        <ReservedStockDialog warning={reserved} confirmLabel="Save draft" pending={saving} onCancel={() => setReserved(null)} onConfirm={(w) => { void handleSave(confirmedReleasesOf(w)) }} />
        <Button size="sm" onClick={() => { void handleSave() }} disabled={saving}>{saving ? 'Saving…' : 'Save Changes'}</Button>
        <Button size="sm" variant="outline" onClick={onCancel} disabled={saving}>Cancel</Button>
        {error && <p className="text-xs text-destructive">{error}</p>}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// WMS ASN dialog
// ---------------------------------------------------------------------------

function WmsTransferAsnDialog({
  transfer,
  wmsAsnState,
  onClose,
}: {
  transfer: TransferRow
  wmsAsnState: WmsTransferAsnState
  onClose: () => void
}) {
  const router = useRouter()
  const formatDateTime = useFormatDateTime()
  const formatDate = (iso: string) => formatDateTime(iso, DATE_TIME_OPTS)
  const [isPending, startTransition] = useTransition()
  const [packagingType, setPackagingType] = useState<NonNullable<WmsCreateAsnInput['packagingType']>>('PARCEL')
  const [packageCount, setPackageCount] = useState('1')
  const [eta, setEta] = useState('')
  const [supplierReference, setSupplierReference] = useState(transfer.reference)
  const [carrier, setCarrier] = useState('')
  const [autoCallback, setAutoCallback] = useState(true)
  const [error, setError] = useState('')
  const [markableAsnIds, setMarkableAsnIds] = useState<string[]>([])

  const outstandingLines = transfer.lines.filter((line) => line.outstandingQty > 0)
  const hasOpenAsn = wmsAsnState.existingAsns.some(isConfirmedOpenAsn)
  const showAsnActions = wmsAsnState.canManage || wmsAsnState.existingAsns.some((asn) => asn.canRetireReservation)

  function handleConfirm() {
    setError('')

    const parsedPackageCount = Number.parseInt(packageCount, 10)
    if (!Number.isFinite(parsedPackageCount) || parsedPackageCount <= 0) {
      setError('Enter a valid package count.')
      return
    }

    startTransition(async () => {
      const result = await createWmsTransferAsn(transfer.id, {
        packagingType,
        packageCount: parsedPackageCount,
        eta: eta || null,
        supplierReference: supplierReference || null,
        carrier: carrier || null,
        autoCallback,
      } satisfies WmsCreateAsnInput)

      if (result.success) {
        router.refresh()
        onClose()
        return
      }

      setMarkableAsnIds(result.markableAsnIds ?? [])
      setError(result.error ?? `Failed to create ${wmsAsnState.connectorLabel} ASN`)
    })
  }

  return (
    <Dialog open onOpenChange={(open) => {
      if (!open && !isPending) onClose()
    }}>
      <DialogContent showCloseButton={false} className="max-w-3xl sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{wmsAsnState.connectorLabel} ASN</DialogTitle>
          <DialogDescription>
            Create or review the {wmsAsnState.connectorLabel} ASN for this in-transit warehouse transfer. {wmsAsnState.connectorLabel} receives the remaining quantities in base stock units.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {wmsAsnState.existingAsns.length > 0 && (
            <div className="space-y-2 rounded-md border p-3">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-sm font-medium">Existing {wmsAsnState.connectorLabel} ASNs</h3>
                {hasOpenAsn && (
                  <span className="text-xs text-amber-700 dark:text-amber-400">
                    An open ASN already exists for this transfer.
                  </span>
                )}
              </div>
              <Table className="min-w-[520px]">
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-xs">ASN</TableHead>
                    <TableHead className="text-xs">Status</TableHead>
                    <TableHead className="text-xs text-right">Expected</TableHead>
                    <TableHead className="text-xs text-right">Received</TableHead>
                    <TableHead className="text-xs">Created</TableHead>
                    {/*
                      o3d-hl8l r4: a transfer ASN goes through the SAME booked-in callback processor
                      and the same maintenance-mode 503 fence as a purchase-order one, and this table
                      was the half with no recovery control — so a refused callback here left the
                      transfer IN_TRANSIT with destination stock unapplied and nothing an operator
                      could press. Same component as the purchase-order table, so the two cannot
                      drift apart again.
                    */}
                    {showAsnActions && <TableHead className="text-xs text-right">Booked in</TableHead>}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {wmsAsnState.existingAsns.map((asn) => (
                    <TableRow key={asn.id}>
                      <TableCell className="font-mono text-xs">
                        {asn.externalAsnId}
                        {asn.connectorLabel && <div className="font-sans text-muted-foreground">{asn.connectorLabel}</div>}
                      </TableCell>
                      <TableCell className="text-xs">{formatAsnStatus(asn.status)}</TableCell>
                      <TableCell className="text-right tabular-nums text-xs">{asn.totalExpectedQty}</TableCell>
                      <TableCell className="text-right tabular-nums text-xs">{asn.totalReceivedQty}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{formatDate(asn.createdAt)}</TableCell>
                      {showAsnActions && (
                        <TableCell className="text-right">
                          {asn.canRetireReservation ? (
                            <AsnReservationRetire
                              asnMapId={asn.id}
                              connectorLabel={asn.connectorLabel ?? wmsAsnState.connectorLabel}
                              isAdmin={asn.canConfirmRetirement === true}
                              source="transfer"
                            />
                          ) : asn.connectorLabel || !wmsAsnState.canManage ? null : (
                            <AsnBookedInRecheck
                              externalAsnId={asn.externalAsnId}
                              lastCallbackAt={asn.lastCallbackAt}
                              closed={Boolean(asn.closedAt)}
                              connectorLabel={wmsAsnState.connectorLabel}
                            />
                          )}
                        </TableCell>
                      )}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}

          <Table className="min-w-[600px]">
            <TableHeader>
              <TableRow>
                <TableHead className="text-xs">Product</TableHead>
                <TableHead className="text-xs text-right w-32">Outstanding Qty</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {outstandingLines.map((line) => (
                <TableRow key={line.id}>
                  <TableCell>
                    <ProductLink productId={line.productId} sku={line.sku} name={line.productName} />
                  </TableCell>
                  <TableCell className="text-right tabular-nums font-medium">{line.outstandingQty}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>

          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="wmsTransferPackagingType">Packaging Type</Label>
              <select
                id="wmsTransferPackagingType"
                value={packagingType}
                onChange={(event) => setPackagingType(event.target.value as typeof packagingType)}
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
              >
                <option value="PARCEL">Parcel</option>
                <option value="PALLET">Pallet</option>
                <option value="CONTAINER">Container</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wmsTransferPackageCount">Package Count</Label>
              <Input
                id="wmsTransferPackageCount"
                type="number"
                min={1}
                step={1}
                value={packageCount}
                onChange={(event) => setPackageCount(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wmsTransferEta">ETA</Label>
              <Input
                id="wmsTransferEta"
                type="date"
                value={eta}
                onChange={(event) => setEta(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wmsTransferCarrier">Carrier</Label>
              <Input
                id="wmsTransferCarrier"
                value={carrier}
                onChange={(event) => setCarrier(event.target.value)}
                placeholder="e.g. DPD, DHL Freight"
              />
            </div>
            <div className="space-y-1.5 md:col-span-2">
              <Label htmlFor="wmsTransferReference">Shipment Reference</Label>
              <Input
                id="wmsTransferReference"
                value={supplierReference}
                onChange={(event) => setSupplierReference(event.target.value)}
                placeholder="Optional shipment or transfer reference"
              />
            </div>
          </div>

          <label className="flex items-start gap-2 rounded-md border p-3 text-sm">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={autoCallback}
              onChange={(event) => setAutoCallback(event.target.checked)}
            />
            <span>
              <span className="font-medium">Enable booked-in callback</span>
              <span className="block text-muted-foreground">
                When enabled, IMS expects a booked-in callback so the transfer receipt can be reconciled automatically. The callback URL cannot be sent on the ASN &mdash; {wmsAsnState.connectorLabel} has no such field &mdash; so it must be configured in {wmsAsnState.connectorLabel} itself; this only checks that IMS is ready to receive it.
              </span>
            </span>
          </label>

          {wmsAsnState.blockedReason && (
            <p className="text-sm text-muted-foreground">{wmsAsnState.blockedReason}</p>
          )}
          {error && <p className="text-sm text-destructive">{error}</p>}
          <ForeignAsnMarksPanel
            sourceType="STOCK_TRANSFER"
            sourceId={transfer.id}
            markableAsnIds={markableAsnIds}
            marks={wmsAsnState.foreignAsnMarks ?? []}
            canManage={wmsAsnState.canManage}
            connectorLabel={wmsAsnState.connectorLabel}
          />
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isPending}>Close</Button>
          <Button onClick={handleConfirm} disabled={isPending || !wmsAsnState.canCreate}>
            {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Create {wmsAsnState.connectorLabel} ASN
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Partial receive dialog
// ---------------------------------------------------------------------------

function PartialReceiveDialog({
  transfer,
  onClose,
  onReceived,
}: {
  transfer: TransferRow
  onClose: () => void
  /** `notice` is set when the server took less than was entered. */
  onReceived: (notice?: string) => void
}) {
  const outstanding = transfer.lines.filter((line) => line.outstandingQty > 0)
  const [qtys, setQtys] = useState<Record<string, string>>(() =>
    Object.fromEntries(outstanding.map((line) => [line.id, String(line.outstandingQty)])),
  )
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit() {
    setError(null)
    for (const line of outstanding) {
      const remaining = line.outstandingQty
      const entered = Number(qtys[line.id])
      if (Number.isFinite(entered) && entered > remaining) {
        setError(`${line.sku}: cannot receive more than the ${remaining} remaining.`)
        return
      }
    }
    const lineDeltas = outstanding
      .map((line) => ({ lineId: line.id, qty: Number(qtys[line.id]) }))
      .filter((delta) => Number.isFinite(delta.qty) && delta.qty > 0)
    if (lineDeltas.length === 0) {
      setError('Enter a quantity for at least one line.')
      return
    }
    setSubmitting(true)
    // One token per submit makes a network retry of this exact call idempotent.
    const res = await receiveTransferPartial(transfer.id, lineDeltas, crypto.randomUUID())
    setSubmitting(false)
    if (res.success) {
      onReceived(res.message)
      onClose()
    } else {
      setError(res.message ?? 'Failed to receive.')
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Receive part of {transfer.reference}</DialogTitle>
          <DialogDescription>
            Enter how many of each line have physically arrived. The transfer stays in transit until every line is fully received.
          </DialogDescription>
        </DialogHeader>
        {outstanding.length === 0 ? (
          <p className="text-sm text-muted-foreground">All lines are already received.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="text-xs">Product</TableHead>
                <TableHead className="text-xs text-right">Remaining</TableHead>
                <TableHead className="text-xs text-right w-32">Receive now</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {outstanding.map((line) => {
                const remaining = line.outstandingQty
                return (
                  <TableRow key={line.id}>
                    <TableCell className="text-xs">{line.sku} — {line.productName}</TableCell>
                    <TableCell className="text-xs text-right tabular-nums">{remaining}</TableCell>
                    <TableCell className="text-right">
                      <Input
                        type="number"
                        min={0}
                        max={remaining}
                        step="any"
                        value={qtys[line.id] ?? ''}
                        onChange={(e) => setQtys((prev) => ({ ...prev, [line.id]: e.target.value }))}
                        className="h-8 text-right"
                      />
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        )}
        {error && <p className="text-xs text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose} disabled={submitting}>Cancel</Button>
          <Button size="sm" onClick={submit} disabled={submitting || outstanding.length === 0}>
            {submitting ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <PackageCheck className="h-3 w-3 mr-1" />}
            Receive selected
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Single transfer row
// ---------------------------------------------------------------------------

function TransferCard({
  transfer: initial,
  warehouses,
  productImages,
  wmsAsnState,
  stockLevels,
  skipGoodsInPairs,
  onUpdated,
}: {
  transfer: TransferRow
  warehouses: Warehouse[]
  productImages: Record<string, string | null>
  wmsAsnState: WmsTransferAsnState | null
  stockLevels: StockLevels
  skipGoodsInPairs: SkipGoodsInPair[]
  onUpdated: (t: TransferRow) => void
}) {
  const router = useRouter()
  const formatDateTime = useFormatDateTime()
  const formatDate = (iso: string) => formatDateTime(iso, DATE_TIME_OPTS)
  const imageMap = new Map(Object.entries(productImages))
  const [transfer, setTransfer] = useResyncedState(initial)
  const [expanded, setExpanded] = useState(false)
  const [editing, setEditing] = useState(false)
  const [showWmsDialog, setShowWmsDialog] = useState(false)
  const [showPartialDialog, setShowPartialDialog] = useState(false)
  const [actioning, setActioning] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [confirmKind, setConfirmKind] = useState<'cancel' | 'cancelDispatch' | null>(null)
  const [reserved, setReserved] = useState<ReservedStockWarning | null>(null)

  async function handleDispatch() {
    // bgoq: dispatch irreversibly books stock OUT of the source warehouse and
    // consumes FIFO cost layers — confirm before this destructive action.
    if (!confirm('Dispatch this transfer? This books stock out of the source warehouse and consumes FIFO cost layers. It can only be undone with a separate "cancel dispatch".')) return
    await dispatch()
  }

  // With reserved stock in the way the server answers with a warning; confirming sends back exactly what was shown.
  async function dispatch(confirmReservedReleases?: ConfirmedRelease[]) {
    setActioning(true); setActionError(null)
    const res = await dispatchTransfer(transfer.id, undefined, { confirmReservedReleases })
    setActioning(false)
    setReserved(res.needsReservedConfirm ?? null)
    if (res.needsReservedConfirm) return
    if (res.success) {
      const next = { ...transfer, status: 'IN_TRANSIT' as const }
      setTransfer(next)
      onUpdated(next)
      router.refresh()
    }
    else setActionError(res.message ?? 'Failed.')
  }

  async function handleReceive() {
    setActioning(true); setActionError(null)
    const res = await receiveTransfer(transfer.id)
    setActioning(false)
    if (res.success) {
      const next = { ...transfer, status: 'RECEIVED' as const }
      setTransfer(next)
      onUpdated(next)
      router.refresh()
    }
    else setActionError(res.message ?? 'Failed.')
  }

  async function handleCancel() {
    // Confirmation is the ConfirmDialog opened by the cancel button.
    setConfirmKind(null)
    setActioning(true); setActionError(null)
    const res = await cancelTransfer(transfer.id)
    setActioning(false)
    if (res.success) {
      const next = { ...transfer, status: 'CANCELLED' as const }
      setTransfer(next)
      onUpdated(next)
      router.refresh()
    }
    else setActionError(res.message ?? 'Failed.')
  }

  async function handleCancelDispatch() {
    setConfirmKind(null)
    setActioning(true); setActionError(null)
    const res = await cancelDispatchedTransfer(transfer.id)
    setActioning(false)
    if (res.success) {
      const next = { ...transfer, status: 'CANCELLED' as const }
      setTransfer(next)
      onUpdated(next)
      router.refresh()
      // Dispatch cancelled; the message, when present, tells the operator to ask the warehouse to cancel the ASN IMS closed.
      if (res.message) setActionError(res.message)
    }
    else setActionError(res.message ?? 'Failed.')
  }

  const COL_COUNT = 6

  return (
    <>
      <ReservedStockDialog warning={reserved} confirmLabel="Release and dispatch" pending={actioning} onCancel={() => setReserved(null)} onConfirm={(w) => { void dispatch(confirmedReleasesOf(w)) }} />
      <ConfirmDialog
        open={confirmKind === 'cancel'}
        onOpenChange={(o) => { if (!o) setConfirmKind(null) }}
        title="Cancel transfer"
        destructive
        confirmLabel="Cancel transfer"
        cancelLabel="Keep transfer"
        pending={actioning}
        description="Cancel this draft transfer? No stock has moved yet."
        onConfirm={() => { void handleCancel() }}
      />
      <ConfirmDialog
        open={confirmKind === 'cancelDispatch'}
        onOpenChange={(o) => { if (!o) setConfirmKind(null) }}
        title="Cancel dispatch"
        destructive
        confirmLabel="Cancel dispatch"
        cancelLabel="Keep dispatch"
        pending={actioning}
        description="Cancel this dispatch and return the stranded stock to the source warehouse? Use this only if the transfer will never be received."
        onConfirm={() => { void handleCancelDispatch() }}
      />
      {/* Summary row */}
      <TableRow id={`transfer-${transfer.id}`} className="group cursor-pointer scroll-mt-4" onClick={() => { setExpanded((v) => !v); setEditing(false) }}>
        <TableCell className="font-mono text-xs font-medium whitespace-nowrap">{transfer.reference}</TableCell>
        <TableCell className="text-sm text-muted-foreground whitespace-nowrap">
          {transfer.fromWarehouseCode} → {transfer.toWarehouseCode}
          <span className="ml-2 text-xs">({transfer.lines.length} line{transfer.lines.length !== 1 ? 's' : ''})</span>
        </TableCell>
        <TableCell>
          <StatusBadge domain="transfer" status={transfer.status} size="sm" />
        </TableCell>
        <TableCell className="text-xs text-muted-foreground whitespace-nowrap">{formatDate(transfer.createdAt)}</TableCell>
        <TableCell onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center gap-1">
            {transfer.status === 'DRAFT' && (
              <>
                <Button size="sm" variant="outline" className="h-7 text-xs gap-1" onClick={handleDispatch} disabled={actioning}>
                  <Truck className="h-3 w-3" /> Dispatch
                </Button>
                <Button size="icon" variant="ghost" className="h-7 w-7"
                  title="Edit transfer" aria-label="Edit transfer" onClick={() => { setEditing((v) => !v); setExpanded(true) }}>
                  <Pencil className="h-3 w-3" />
                </Button>
                <Button size="icon" variant="ghost" className="h-7 w-7 text-muted-foreground hover:text-destructive"
                  title="Cancel transfer" aria-label="Cancel transfer" onClick={() => setConfirmKind('cancel')} disabled={actioning}>
                  <Ban className="h-3 w-3" />
                </Button>
              </>
            )}
            {transfer.status === 'IN_TRANSIT' && (
              <>
                {!transfer.skipWmsGoodsIn && (
                  <Button size="sm" variant="outline" className="h-7 text-xs gap-1"
                    onClick={() => setShowWmsDialog(true)}
                    disabled={!wmsAsnState}>
                    <Upload className="h-3 w-3" /> {wmsAsnState?.connectorLabel ?? 'WMS'} ASN
                  </Button>
                )}
                <Button size="sm" variant="outline" className="h-7 text-xs gap-1"
                  onClick={() => setShowPartialDialog(true)} disabled={actioning}>
                  <PackageCheck className="h-3 w-3" /> Receive Partial
                </Button>
                <Button size="sm" variant="outline" className="h-7 text-xs gap-1 text-green-700 border-green-300 hover:bg-green-50 dark:text-green-400 dark:border-green-700 dark:hover:bg-green-950"
                  onClick={handleReceive} disabled={actioning}>
                  <PackageCheck className="h-3 w-3" /> Mark Received
                </Button>
                {/* 6oyu.19 (Codex r6): LANDED, not qtyReceived — a line the WMS stock-sync
                    alignment brought in has a qtyReceived of zero, and offering to cancel
                    its dispatch is what let the same units be layered twice. Mirrors the
                    server-side precondition in cancelDispatchedTransfer. */}
                {!transfer.lines.some((l) => Number(l.landedQty ?? 0) > 0) && (
                  <Button size="icon" variant="ghost" className="h-7 w-7 text-muted-foreground hover:text-destructive"
                    title="Cancel dispatch (return stranded stock to source)" aria-label="Cancel dispatch" onClick={() => setConfirmKind('cancelDispatch')} disabled={actioning}>
                    <Ban className="h-3 w-3" />
                  </Button>
                )}
              </>
            )}
            {actionError && <p className="text-xs text-destructive whitespace-nowrap">{actionError}</p>}
          </div>
        </TableCell>
        <TableCell className="w-8">
          {expanded ? <ChevronUp className="h-3.5 w-3.5 text-muted-foreground" /> : <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />}
        </TableCell>
      </TableRow>

      {/* Expanded detail */}
      {expanded && !editing && (
        <TableRow className="hover:bg-transparent">
          <TableCell colSpan={COL_COUNT} className="bg-muted/5 p-4">
            <div className="space-y-2">
              {transfer.notes && (
                <p className="text-xs text-muted-foreground italic">{transfer.notes}</p>
              )}
              <Table className="rounded-md border min-w-[400px]">
                <TableHeader className="bg-muted/30">
                  <TableRow>
                    <TableHead className="w-9 text-xs" />
                    <TableHead className="text-xs">Product</TableHead>
                    <TableHead className="text-xs text-right w-16">Qty</TableHead>
                    <TableHead className="text-xs text-right w-16">Received</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {transfer.lines.map((line) => (
                    <TableRow key={line.id}>
                      <TableCell className="w-9 p-1.5 pl-3"><ProductThumb productId={line.productId} imageUrl={imageMap.get(line.productId) ?? null} name={line.productName} /></TableCell>
                      <TableCell className="p-1.5">
                        <ProductLink productId={line.productId} sku={line.sku} name={line.productName} skuClassName="font-mono text-xs font-medium" />
                      </TableCell>
                      <TableCell className="font-mono text-xs text-right w-16 p-1.5">{line.qty}</TableCell>
                      <TableCell className={`font-mono text-xs text-right w-16 p-1.5 ${line.qtyReceived >= line.qty ? 'text-green-600' : 'text-muted-foreground'}`}>
                        {line.qtyReceived}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <SkipGoodsInNote transfer={transfer} />
              <ScannerParcelNote transfer={transfer} />
              {transfer.status === 'IN_TRANSIT' && (
                <p className="text-xs text-blue-600 dark:text-blue-400">
                  Stock has been booked out of <strong>{transfer.fromWarehouseCode}</strong> and is in transit to <strong>{transfer.toWarehouseCode}</strong>. Not available for sale.
                </p>
              )}
            </div>
          </TableCell>
        </TableRow>
      )}

      {/* Edit form */}
      {editing && transfer.status === 'DRAFT' && (
        <TableRow className="hover:bg-transparent">
          <TableCell colSpan={COL_COUNT} className="p-0">
            <EditDraftForm
              transfer={transfer}
              warehouses={warehouses}
              stockLevels={stockLevels}
              skipGoodsInPairs={skipGoodsInPairs}
              onSaved={(updated) => { setTransfer(updated); onUpdated(updated); setEditing(false) }}
              onCancel={() => setEditing(false)}
            />
          </TableCell>
        </TableRow>
      )}

      {showWmsDialog && wmsAsnState && transfer.status === 'IN_TRANSIT' && (
        <WmsTransferAsnDialog
          transfer={transfer}
          wmsAsnState={wmsAsnState}
          onClose={() => setShowWmsDialog(false)}
        />
      )}

      {showPartialDialog && transfer.status === 'IN_TRANSIT' && (
        <PartialReceiveDialog
          transfer={transfer}
          onClose={() => setShowPartialDialog(false)}
          onReceived={(notice) => { setActionError(notice ?? null); router.refresh() }}
        />
      )}
    </>
  )
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

type ListProps = {
  transfers: TransferRow[]
  warehouses: Warehouse[]
  productImages: Record<string, string | null>
  wmsAsnStates: Record<string, WmsTransferAsnState>
  stockLevels: StockLevels
  skipGoodsInPairs: SkipGoodsInPair[]
  onTransferUpdated: (t: TransferRow) => void
}

/** Its own id: the table row and the card of one transfer are both in the page, and only one of them is displayed. */
const mobileTransferCardId = (transferId: string) => `transfer-card-${transferId}`

export function TransferList({
  transfers,
  warehouses,
  productImages,
  wmsAsnStates,
  stockLevels,
  skipGoodsInPairs,
  onTransferUpdated,
}: ListProps) {
  const [collapsed, setCollapsed] = useState(false)

  // A link to one transfer (transferHref) scrolls to its table row by fragment. On a narrow screen that row is not displayed, so
  // bring the matching card into view instead: once per linked transfer, as soon as it is in the list.
  const linkedId = useSearchParams()?.get('transfer') ?? null
  const linkedIsListed = linkedId !== null && transfers.some((transfer) => transfer.id === linkedId)
  useEffect(() => {
    if (!linkedId || !linkedIsListed) return
    const card = document.getElementById(mobileTransferCardId(linkedId))
    if (card && card.offsetParent !== null) card.scrollIntoView({ block: 'start' })
  }, [linkedId, linkedIsListed])

  if (transfers.length === 0) {
    return (
      <Card className="px-4 py-8 flex items-center justify-center text-sm text-muted-foreground">
        No transfers yet. Create one with the button above.
      </Card>
    )
  }

  const visible = collapsed ? transfers.slice(0, 10) : transfers

  return (
    <Card className="overflow-hidden">
      <div className="flex items-center justify-between px-4 py-3 border-b border-border bg-muted/30">
        <h2 className="text-sm font-semibold">Transfer History</h2>
        {transfers.length > 10 && (
          <button type="button"
            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => setCollapsed((v) => !v)}>
            {collapsed
              ? <><ChevronDown className="h-3.5 w-3.5" />Show all {transfers.length}</>
              : <><ChevronUp className="h-3.5 w-3.5" />Collapse</>}
          </button>
        )}
      </div>

      <ResponsiveTableLayout
        breakpoint="xl"
        mobile={(
          <MobileRecordList className="p-3">
            {visible.map((transfer) => (
              <div key={transfer.id} id={mobileTransferCardId(transfer.id)} className="scroll-mt-4">
                <MobileTransferCard
                  transfer={transfer}
                  warehouses={warehouses}
                  productImages={productImages}
                  wmsAsnState={wmsAsnStates[transfer.id] ?? null}
                  stockLevels={stockLevels}
                  skipGoodsInPairs={skipGoodsInPairs}
                  onUpdated={onTransferUpdated}
                />
              </div>
            ))}
          </MobileRecordList>
        )}
        desktop={(
          <Table className="min-w-[700px]">
            <TableHeader className="bg-muted/20">
              <TableRow>
                <TableHead className="text-xs">Reference</TableHead>
                <TableHead className="text-xs">Route</TableHead>
                <TableHead className="text-xs">Status</TableHead>
                <TableHead className="text-xs">Date</TableHead>
                <TableHead className="text-xs">Actions</TableHead>
                <TableHead className="w-8" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((t) => (
                <TransferCard
                  key={t.id}
                  transfer={t}
                  warehouses={warehouses}
                  productImages={productImages}
                  wmsAsnState={wmsAsnStates[t.id] ?? null}
                  stockLevels={stockLevels}
                  skipGoodsInPairs={skipGoodsInPairs}
                  onUpdated={onTransferUpdated}
                />
              ))}
            </TableBody>
          </Table>
        )}
      />

      {collapsed && transfers.length > 10 && (
        <div className="px-4 py-2 text-center">
          <button type="button" className="text-xs text-muted-foreground hover:text-foreground underline"
            onClick={() => setCollapsed(false)}>
            Show {transfers.length - 10} more…
          </button>
        </div>
      )}
    </Card>
  )
}

function MobileTransferCard({
  transfer: initial,
  warehouses,
  productImages,
  wmsAsnState,
  stockLevels,
  skipGoodsInPairs,
  onUpdated,
}: {
  transfer: TransferRow
  warehouses: Warehouse[]
  productImages: Record<string, string | null>
  wmsAsnState: WmsTransferAsnState | null
  stockLevels: StockLevels
  skipGoodsInPairs: SkipGoodsInPair[]
  onUpdated: (t: TransferRow) => void
}) {
  const router = useRouter()
  const formatDateTime = useFormatDateTime()
  const formatDate = (iso: string) => formatDateTime(iso, DATE_TIME_OPTS)
  const imageMap = new Map(Object.entries(productImages))
  const [transfer, setTransfer] = useResyncedState(initial)
  const [expanded, setExpanded] = useState(false)
  const [editing, setEditing] = useState(false)
  const [showWmsDialog, setShowWmsDialog] = useState(false)
  const [showPartialDialog, setShowPartialDialog] = useState(false)
  const [actioning, setActioning] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [confirmKind, setConfirmKind] = useState<'cancel' | 'cancelDispatch' | null>(null)
  const [reserved, setReserved] = useState<ReservedStockWarning | null>(null)

  async function handleDispatch() {
    // bgoq: dispatch irreversibly books stock OUT of the source warehouse and
    // consumes FIFO cost layers — confirm before this destructive action.
    if (!confirm('Dispatch this transfer? This books stock out of the source warehouse and consumes FIFO cost layers. It can only be undone with a separate "cancel dispatch".')) return
    await dispatch()
  }

  // With reserved stock in the way the server answers with a warning; confirming sends back exactly what was shown.
  async function dispatch(confirmReservedReleases?: ConfirmedRelease[]) {
    setActioning(true); setActionError(null)
    const res = await dispatchTransfer(transfer.id, undefined, { confirmReservedReleases })
    setActioning(false)
    setReserved(res.needsReservedConfirm ?? null)
    if (res.needsReservedConfirm) return
    if (res.success) {
      const next = { ...transfer, status: 'IN_TRANSIT' as const }
      setTransfer(next)
      onUpdated(next)
      router.refresh()
    } else setActionError(res.message ?? 'Failed.')
  }

  async function handleReceive() {
    setActioning(true); setActionError(null)
    const res = await receiveTransfer(transfer.id)
    setActioning(false)
    if (res.success) {
      const next = { ...transfer, status: 'RECEIVED' as const }
      setTransfer(next)
      onUpdated(next)
      router.refresh()
    } else setActionError(res.message ?? 'Failed.')
  }

  async function handleCancel() {
    // Confirmation is the ConfirmDialog opened by the cancel button.
    setConfirmKind(null)
    setActioning(true); setActionError(null)
    const res = await cancelTransfer(transfer.id)
    setActioning(false)
    if (res.success) {
      const next = { ...transfer, status: 'CANCELLED' as const }
      setTransfer(next)
      onUpdated(next)
      router.refresh()
    } else setActionError(res.message ?? 'Failed.')
  }

  return (
    <MobileRecordCard>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="font-mono text-sm font-medium">{transfer.reference}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {transfer.fromWarehouseCode} → {transfer.toWarehouseCode}
          </p>
        </div>
        <StatusBadge domain="transfer" status={transfer.status} size="sm" />
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2">
        <MobileRecordField label="Date" value={formatDate(transfer.createdAt)} />
        <MobileRecordField label="Lines" value={`${transfer.lines.length}`} />
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        {transfer.status === 'DRAFT' && (
          <>
            <Button size="sm" variant="outline" className="h-8 text-xs gap-1" onClick={handleDispatch} disabled={actioning}>
              <Truck className="h-3 w-3" /> Dispatch
            </Button>
            <Button size="sm" variant="outline" className="h-8 text-xs gap-1" onClick={() => { setEditing((v) => !v); setExpanded(true) }}>
              <Pencil className="h-3 w-3" /> Edit
            </Button>
            <Button size="sm" variant="ghost" className="h-8 text-xs text-destructive" onClick={() => setConfirmKind('cancel')} disabled={actioning}>
              <Ban className="h-3 w-3" /> Cancel
            </Button>
          </>
        )}
        {transfer.status === 'IN_TRANSIT' && (
          <>
            {!transfer.skipWmsGoodsIn && (
              <Button size="sm" variant="outline" className="h-8 text-xs gap-1" onClick={() => setShowWmsDialog(true)} disabled={!wmsAsnState}>
                <Upload className="h-3 w-3" /> {wmsAsnState?.connectorLabel ?? 'WMS'} ASN
              </Button>
            )}
            <Button size="sm" variant="outline" className="h-8 text-xs gap-1" onClick={() => setShowPartialDialog(true)} disabled={actioning}>
              <PackageCheck className="h-3 w-3" /> Receive Partial
            </Button>
            <Button size="sm" variant="outline" className="h-8 text-xs gap-1 text-green-700 border-green-300 hover:bg-green-50 dark:text-green-400 dark:border-green-700 dark:hover:bg-green-950" onClick={handleReceive} disabled={actioning}>
              <PackageCheck className="h-3 w-3" /> Mark Received
            </Button>
          </>
        )}
        <Button size="sm" variant="ghost" className="h-8 text-xs" onClick={() => { setExpanded((v) => !v); if (editing) setEditing(false) }}>
          {expanded ? <ChevronUp className="h-3.5 w-3.5 mr-1" /> : <ChevronDown className="h-3.5 w-3.5 mr-1" />}
          {expanded ? 'Hide Lines' : 'Show Lines'}
        </Button>
      </div>

      {actionError && <p className="mt-2 text-xs text-destructive">{actionError}</p>}
      <ReservedStockDialog warning={reserved} confirmLabel="Release and dispatch" pending={actioning} onCancel={() => setReserved(null)} onConfirm={(w) => { void dispatch(confirmedReleasesOf(w)) }} />
      <ConfirmDialog
        open={confirmKind === 'cancel'}
        onOpenChange={(o) => { if (!o) setConfirmKind(null) }}
        title="Cancel transfer"
        destructive
        confirmLabel="Cancel transfer"
        cancelLabel="Keep transfer"
        pending={actioning}
        description="Cancel this draft transfer? No stock has moved yet."
        onConfirm={() => { void handleCancel() }}
      />

      {expanded && !editing && (
        <div className="mt-3 space-y-2 border-t border-border pt-3">
          {transfer.notes && <p className="text-xs text-muted-foreground italic">{transfer.notes}</p>}
          <SkipGoodsInNote transfer={transfer} />
          <ScannerParcelNote transfer={transfer} />
          {transfer.lines.map((line) => (
            <div key={line.id} className="flex items-center gap-3 rounded-md bg-muted/40 px-2.5 py-2">
              <ProductThumb productId={line.productId} imageUrl={imageMap.get(line.productId) ?? null} name={line.productName} />
              <div className="min-w-0 flex-1">
                <ProductLink productId={line.productId} sku={line.sku} name={line.productName} skuClassName="font-mono text-xs font-medium" />
              </div>
              <div className="text-right text-xs font-mono">
                <div>{line.qty}</div>
                <div className={line.qtyReceived >= line.qty ? 'text-green-600' : 'text-muted-foreground'}>{line.qtyReceived} rec</div>
              </div>
            </div>
          ))}
        </div>
      )}

      {editing && transfer.status === 'DRAFT' && (
        <div className="mt-3 border-t border-border pt-3">
          <EditDraftForm
            transfer={transfer}
            warehouses={warehouses}
            stockLevels={stockLevels}
            skipGoodsInPairs={skipGoodsInPairs}
            onSaved={(updated) => { setTransfer(updated); onUpdated(updated); setEditing(false) }}
            onCancel={() => setEditing(false)}
          />
        </div>
      )}

      {showWmsDialog && wmsAsnState && transfer.status === 'IN_TRANSIT' && (
        <WmsTransferAsnDialog
          transfer={transfer}
          wmsAsnState={wmsAsnState}
          onClose={() => setShowWmsDialog(false)}
        />
      )}

      {showPartialDialog && transfer.status === 'IN_TRANSIT' && (
        <PartialReceiveDialog
          transfer={transfer}
          onClose={() => setShowPartialDialog(false)}
          onReceived={(notice) => { setActionError(notice ?? null); router.refresh() }}
        />
      )}
    </MobileRecordCard>
  )
}
