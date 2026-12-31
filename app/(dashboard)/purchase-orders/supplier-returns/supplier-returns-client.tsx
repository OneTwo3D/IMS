'use client'

import Link from 'next/link'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { markSupplierReturnsNotShipped, markSupplierReturnsShipped, updateSupplierReturnTracking } from '@/app/actions/supplier-returns'
import type { SupplierReturnGroup, SupplierReturnList, SupplierReturnListItem } from '@/lib/domain/purchasing/supplier-return-list'
import { formatDateTime } from '@/lib/format-datetime'

const day = (iso: string) => formatDateTime(iso, { day: 'numeric', month: 'short', year: 'numeric' })

const RECORD_ONLY = 'This only records that the parcel was sent. The stock left IMS when the return was booked: nothing is moved or posted now.'

/** `ids` are marked as shipped, or (`correct`) have their tracking replaced. */
type ShipDialog = { ids: string[]; supplierName: string; correct: boolean; carrier: string; trackingNumber: string }

export function SupplierReturnsClient({ list }: { list: SupplierReturnList }) {
  const router = useRouter()
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [dialog, setDialog] = useState<ShipDialog | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, start] = useTransition()

  const toggle = (id: string, on: boolean) => setSelected((previous) => {
    const next = new Set(previous)
    if (on) next.add(id)
    else next.delete(id)
    return next
  })

  const run = (action: () => Promise<{ success: boolean; error?: string }>, ids: string[]) => {
    setError(null)
    start(async () => {
      try {
        const result = await action()
        if (!result.success) {
          setError(result.error ?? 'The supplier return could not be updated.')
        } else {
          setSelected((previous) => new Set([...previous].filter((id) => !ids.includes(id))))
          setDialog(null)
        }
      } catch {
        setError('The supplier return could not be updated.')
      }
      router.refresh()
    })
  }

  const chosen = (group: SupplierReturnGroup) => group.returns.filter((r) => selected.has(r.id)).map((r) => r.id)
  const openNote = (ids: string[]) => window.open(`/api/supplier-returns/note?ids=${ids.map(encodeURIComponent).join(',')}`, '_blank')

  const renderReturn = (item: SupplierReturnListItem, shipped: boolean) => (
    <div key={item.id} className="space-y-1 border-t pt-3" data-testid="supplier-return">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" checked={selected.has(item.id)} onChange={(e) => toggle(item.id, e.target.checked)} aria-label={`Select ${item.reference}`} />
          <span className="font-mono text-xs">{item.reference}</span>
        </label>
        <Link href={`/purchase-orders/${item.poId}`} className="text-sm text-primary underline">{item.poReference}</Link>
        <span className="text-xs text-muted-foreground">Returned {day(item.returnedAt)}</span>
        {shipped && item.shippedAt && (
          <span className="text-xs text-muted-foreground">
            Shipped {day(item.shippedAt)} by {item.shippedBy ?? 'unknown'}
            {(item.carrier || item.trackingNumber) && ` · ${[item.carrier, item.trackingNumber].filter(Boolean).join(' ')}`}
          </span>
        )}
        {shipped && (
          <span className="ml-auto flex gap-2">
            <Button size="sm" variant="outline" disabled={pending} onClick={() => { setError(null); setDialog({ ids: [item.id], supplierName: '', correct: true, carrier: item.carrier ?? '', trackingNumber: item.trackingNumber ?? '' }) }}>Edit tracking</Button>
            <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => markSupplierReturnsNotShipped([item.id]), [item.id])}>Not shipped yet</Button>
          </span>
        )}
      </div>
      {item.asked && <p className="text-xs">{item.asked}</p>}
      {item.reason && <p className="text-xs"><span className="text-muted-foreground">Reason: </span>{item.reason}</p>}
      {item.notes && <p className="text-xs text-muted-foreground">{item.notes}</p>}
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <tbody>
            {item.lines.map((line) => (
              <tr key={line.id}>
                <td className="py-0.5 pr-3 break-words"><span className="text-sm font-semibold">{line.name}</span>{line.asked && <span className="text-muted-foreground"> ({line.asked})</span>}</td>
                <td className="w-40 py-0.5 pr-3 font-mono">{line.sku}</td>
                <td className="w-16 py-0.5 pr-3 text-right tabular-nums">{line.qty}</td>
                <td className="w-48 py-0.5 text-muted-foreground">{line.warehouse ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )

  const renderGroup = (group: SupplierReturnGroup, shipped: boolean) => {
    const ids = chosen(group)
    return (
      <Card key={group.supplierId} className="space-y-3 p-4" role="group" aria-label={`${group.supplierName}, ${shipped ? 'shipped' : 'waiting'}`}>
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="mr-auto text-sm font-semibold">{group.supplierName}</h3>
          {!shipped && (
            <Button size="sm" disabled={pending || ids.length === 0} onClick={() => { setError(null); setDialog({ ids, supplierName: group.supplierName, correct: false, carrier: '', trackingNumber: '' }) }}>
              Mark as shipped
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={ids.length === 0} onClick={() => openNote(ids)}>Returns note</Button>
        </div>
        {group.returns.map((item) => renderReturn(item, shipped))}
      </Card>
    )
  }

  return (
    <div className="max-w-6xl space-y-4">
      <p className="text-sm text-muted-foreground">
        Returns booked against purchase orders that have still to be posted to the supplier. Select the returns of one supplier to print the returns note for the parcel or to mark them as shipped. {RECORD_ONLY}
      </p>
      {error && !dialog && <p className="text-sm text-destructive" role="alert">{error}</p>}

      <h2 className="text-base font-semibold">Waiting to be shipped</h2>
      {list.waiting.length === 0 ? <p className="text-sm text-muted-foreground">No returns are waiting to be shipped.</p> : list.waiting.map((group) => renderGroup(group, false))}

      <h2 className="text-base font-semibold">Recently shipped</h2>
      {list.shipped.length === 0 ? <p className="text-sm text-muted-foreground">Nothing shipped recently.</p> : list.shipped.map((group) => renderGroup(group, true))}
      {list.shippedCapped && <p className="text-xs text-muted-foreground">Only the latest shipped returns are listed. Older ones are shown on their purchase order.</p>}

      <Dialog open={dialog !== null} onOpenChange={(open) => { if (!open && !pending) { setDialog(null); setError(null) } }}>
        {dialog && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{dialog.correct ? 'Edit tracking' : `Mark as shipped — ${dialog.supplierName}`}</DialogTitle>
              <DialogDescription>{dialog.correct ? 'Only the recorded carrier and tracking number change.' : `${dialog.ids.length} return(s). ${RECORD_ONLY}`}</DialogDescription>
            </DialogHeader>
            <div className="space-y-3">
              <div className="space-y-1">
                <Label htmlFor="supplierReturnCarrier">Carrier (optional)</Label>
                <Input id="supplierReturnCarrier" maxLength={100} value={dialog.carrier} onChange={(e) => setDialog({ ...dialog, carrier: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="supplierReturnTracking">Tracking number (optional)</Label>
                <Input id="supplierReturnTracking" maxLength={100} value={dialog.trackingNumber} onChange={(e) => setDialog({ ...dialog, trackingNumber: e.target.value })} />
              </div>
              {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
            </div>
            <DialogFooter>
              <Button variant="outline" disabled={pending} onClick={() => { setDialog(null); setError(null) }}>Cancel</Button>
              <Button
                disabled={pending}
                onClick={() => {
                  const details = { carrier: dialog.carrier, trackingNumber: dialog.trackingNumber }
                  run(() => dialog.correct ? updateSupplierReturnTracking(dialog.ids, details) : markSupplierReturnsShipped(dialog.ids, details), dialog.ids)
                }}
              >
                {dialog.correct ? 'Save' : 'Confirm shipped'}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </div>
  )
}
