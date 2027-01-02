'use client'

import Link from 'next/link'
import { useState, useTransition } from 'react'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { BookArrivalDialog } from '@/components/returns/book-arrival-dialog'
import {
  getReturnsInTransit,
  writeOffReturnInTransit,
  type ReturnsInTransitOverview,
  type ReturnsInTransitRow,
} from '@/app/actions/returns-in-transit'

type Filters = { query: string; minAgeDays: string; overdueOnly: boolean; includeProven: boolean }

export function ReturnsInTransitClient({ initial }: { initial: ReturnsInTransitOverview }) {
  const [overview, setOverview] = useState(initial)
  const [filters, setFilters] = useState<Filters>({ query: '', minAgeDays: '', overdueOnly: false, includeProven: false })
  const [pending, start] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [target, setTarget] = useState<ReturnsInTransitRow | null>(null)
  const [orderNumber, setOrderNumber] = useState('')
  const [arrival, setArrival] = useState<{ order: { orderId: string } | { orderNumber: string }; prefill: boolean; productId?: string } | null>(null)

  const reload = (next: Filters) => {
    setError(null)
    start(async () => {
      try {
        setOverview(await getReturnsInTransit({
          query: next.query.trim() || undefined,
          minAgeDays: next.minAgeDays.trim() === '' ? undefined : Number(next.minAgeDays),
          overdueOnly: next.overdueOnly || undefined,
          includeProven: next.includeProven || undefined,
        }))
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not load the list.')
      }
    })
  }
  const update = (patch: Partial<Filters>) => {
    const next = { ...filters, ...patch }
    setFilters(next)
    reload(next)
  }

  return (
    <div className="space-y-4">
      <Card className="p-4 space-y-3">
        <div>
          <h1 className="text-lg font-semibold">Returns in transit</h1>
          <p className="text-sm text-muted-foreground">
            Goods a refund sent back whose parcel has not arrived. Their cost sits in Stock in Transit until the parcel is booked in (from the returns inbox, the scanner or Book arrival), or until you write the units off here.
            A return counts as arrived once its units are booked into a quarantine warehouse or a Restock-type warehouse, or logged as a Fulfillable return that was not dismissed: those units are not shown as in transit and cannot be written off.
            A return still in transit after {overview.alertDays} days raises an alert.
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-xs space-y-1">
            <span className="block text-muted-foreground">Order, credit note or SKU</span>
            <Input value={filters.query} onChange={(e) => setFilters({ ...filters, query: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter') reload(filters) }} className="h-8 w-56" />
          </label>
          <label className="text-xs space-y-1">
            <span className="block text-muted-foreground">At least (days old)</span>
            <Input type="number" min={0} value={filters.minAgeDays} onChange={(e) => setFilters({ ...filters, minAgeDays: e.target.value })} onBlur={() => reload(filters)} className="h-8 w-28" />
          </label>
          <label className="text-xs flex items-center gap-2">
            <input type="checkbox" checked={filters.overdueOnly} onChange={(e) => update({ overdueOnly: e.target.checked })} />
            {`Overdue only (${overview.alertDays}+ days)`}
          </label>
          <label className="text-xs flex items-center gap-2">
            <input type="checkbox" checked={filters.includeProven} onChange={(e) => update({ includeProven: e.target.checked })} />
            Show returns already proven back (awaiting booking)
          </label>
          <Button size="sm" variant="outline" disabled={pending} onClick={() => reload(filters)}>Refresh</Button>
        </div>
        {overview.canBookArrival && (
          <div className="flex flex-wrap items-end gap-3">
            <label className="text-xs space-y-1">
              <span className="block text-muted-foreground">A return has arrived: order number or RMA</span>
              <Input value={orderNumber} onChange={(e) => setOrderNumber(e.target.value)} className="h-8 w-56" />
            </label>
            <Button size="sm" disabled={orderNumber.trim() === ''} onClick={() => { setNotice(null); setArrival({ order: { orderNumber: orderNumber.trim() }, prefill: true }) }}>Book arrival</Button>
          </div>
        )}
        {error && <p className="text-sm text-destructive">{error}</p>}
        {notice && <p className="text-sm">{notice}</p>}
        <p className="text-xs text-muted-foreground">
          {`${overview.totals.lines} line(s) · ${overview.totals.qtyInTransit} unit(s) · value at cost ${overview.totals.valueInTransit} · ${overview.totals.overdueLines} overdue`}
        </p>
      </Card>
      <Card className="p-4">
        {overview.rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">No returns in transit.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-muted-foreground">
                  <th className="py-1 pr-3">Order</th>
                  <th className="py-1 pr-3">Return</th>
                  <th className="py-1 pr-3">SKU</th>
                  <th className="py-1 pr-3 text-right">Expected</th>
                  <th className="py-1 pr-3 text-right">Received</th>
                  <th className="py-1 pr-3 text-right">Written off</th>
                  <th className="py-1 pr-3 text-right">Proven back</th>
                  <th className="py-1 pr-3 text-right">In transit</th>
                  <th className="py-1 pr-3 text-right">Value at cost</th>
                  <th className="py-1 pr-3 text-right">Age (days)</th>
                  <th className="py-1 pr-3"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {overview.rows.map((row) => (
                  <tr key={row.lineId} className="border-t align-top">
                    <td className="py-1 pr-3"><Link className="underline underline-offset-2" href={`/sales/${row.orderId}`}>{row.orderReference}</Link></td>
                    <td className="py-1 pr-3">{row.reference}{!row.valued && <span className="text-xs text-muted-foreground"> (not valued yet)</span>}</td>
                    <td className="py-1 pr-3">{row.sku}</td>
                    <td className="py-1 pr-3 text-right">{row.qty}</td>
                    <td className="py-1 pr-3 text-right">{row.qtyReceived}</td>
                    <td className="py-1 pr-3 text-right">{row.qtyWrittenOff}</td>
                    <td className="py-1 pr-3 text-right">{row.qtyProvenReturned}</td>
                    <td className="py-1 pr-3 text-right font-medium">{row.qtyInTransit}</td>
                    <td className="py-1 pr-3 text-right">{row.valueInTransit}</td>
                    <td className={`py-1 pr-3 text-right ${row.overdue ? 'text-destructive font-medium' : ''}`}>{row.ageDays}</td>
                    <td className="py-1 pr-3 whitespace-nowrap space-x-2">
                      {overview.canBookArrival && Number(row.qtyInTransit) > 0 && (
                        <Button size="sm" variant="outline" onClick={() => { setNotice(null); setArrival({ order: { orderId: row.orderId }, prefill: true, productId: row.productId }) }}>Book arrival</Button>
                      )}
                      {overview.canWriteOff && Number(row.qtyInTransit) > 0 && (
                        <Button size="sm" variant="outline" disabled={!row.valued} title={row.valued ? undefined : 'Valued once the refund accounting has run'} onClick={() => { setNotice(null); setTarget(row) }}>Write off</Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {overview.truncated && <p className="text-xs text-muted-foreground mt-2">The list is cut off; narrow the filters to see the rest.</p>}
      </Card>
      {arrival && (
        <BookArrivalDialog
          order={arrival.order}
          prefillInTransit={arrival.prefill}
          prefillProductId={arrival.productId}
          onClose={() => setArrival(null)}
          onDone={(message) => { setArrival(null); setOrderNumber(''); setNotice(message); reload(filters) }}
        />
      )}
      {target && (
        <WriteOffDialog
          row={target}
          onClose={() => setTarget(null)}
          onDone={(message) => { setTarget(null); setNotice(message); reload(filters) }}
        />
      )}
    </div>
  )
}

function WriteOffDialog({ row, onClose, onDone }: { row: ReturnsInTransitRow; onClose: () => void; onDone: (message: string) => void }) {
  // One token per opening of the dialog: a double click or a retried request is the same confirmation, not a second write-off.
  const [requestKey] = useState(() => crypto.randomUUID())
  const [qty, setQty] = useState(row.qtyInTransit)
  const [reason, setReason] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pending, start] = useTransition()

  const submit = () => {
    setError(null)
    start(async () => {
      const res = await writeOffReturnInTransit({ expectationId: row.expectationId, requestKey, reason, confirm: confirmed, lines: [{ lineId: row.lineId, qty }] })
      if (res.success) onDone(res.message ?? 'Written off.')
      else setError(res.error ?? 'The write-off failed.')
    })
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{`Write off ${row.sku} on ${row.reference}`}</DialogTitle>
          <DialogDescription>
            The parcel never arrived. This closes the units and posts DR Cost of goods sold / CR Stock in Transit at their cost ({row.valueInTransit} for all {row.qtyInTransit} in transit). It cannot be undone.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <label className="text-xs space-y-1 block">
            <span className="block text-muted-foreground">{`Units to write off (up to ${row.qtyInTransit}; a smaller number is a partial write-off)`}</span>
            <Input value={qty} onChange={(e) => setQty(e.target.value)} className="h-8 w-32" inputMode="decimal" />
          </label>
          <label className="text-xs space-y-1 block">
            <span className="block text-muted-foreground">Reason (required, recorded in the audit trail; do not enter customer details)</span>
            <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} maxLength={500} />
          </label>
          <label className="text-xs flex items-start gap-2">
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="mt-0.5" />
            I understand this posts to the ledger and cannot be undone.
          </label>
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={pending}>Cancel</Button>
          <Button onClick={submit} disabled={pending || !confirmed || reason.trim().length < 5 || qty.trim() === ''}>Write off</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
