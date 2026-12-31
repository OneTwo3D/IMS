'use client'

import { useEffect, useState, useTransition } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { bookReturnArrival, getBookArrivalContext, type BookArrivalContext } from '@/app/actions/returns-in-transit'
import { searchPickerProducts } from '@/app/actions/product-picker'
import { ProductIdentity } from '@/components/inventory/product-identity'

/**
 * BOOK ARRIVAL: a customer return has reached a returns warehouse (or goods-in) and nothing else books it. Opened from an order or from the
 * Returns in transit list: from a row, that product starts with its units still in transit; by order number, every product in transit does.
 */

type Context = Extract<BookArrivalContext, { ok: true }>
type FormLine = { key: string; productId: string; sku: string; name: string; qty: string; reasonId: string; shipped: string; returned: string; inTransit: string; onOrder: boolean }
type Extra = { productId: string; sku: string; quantity: string }

export function BookArrivalDialog({ order, prefillInTransit = false, prefillProductId, onClose, onDone }: {
  order: { orderId: string } | { orderNumber: string }
  prefillInTransit?: boolean
  /** Only this product starts with its units in transit (the row that was clicked); others of the order may still be on their way. */
  prefillProductId?: string
  onClose: () => void
  onDone: (message: string) => void
}) {
  // One key per opening of the dialog: a double click or a retried request books once.
  const [requestKey] = useState(() => crypto.randomUUID())
  const [target] = useState(order)
  const [context, setContext] = useState<Context | null>(null)
  const [lines, setLines] = useState<FormLine[]>([])
  const [warehouseId, setWarehouseId] = useState('')
  const [extras, setExtras] = useState<Extra[] | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [matches, setMatches] = useState<Array<{ id: string; sku: string; name: string }>>([])
  const [pending, start] = useTransition()

  useEffect(() => {
    let cancelled = false
    getBookArrivalContext(target).then((loaded) => {
      if (cancelled) return
      if (!loaded.ok) return setError(loaded.error)
      setContext(loaded)
      if (loaded.warehouses.length === 1) setWarehouseId(loaded.warehouses[0].id)
      setLines(loaded.lines.map((line) => ({
        key: line.productId,
        productId: line.productId,
        sku: line.sku,
        name: line.name,
        qty: prefillInTransit && (!prefillProductId || line.productId === prefillProductId) && Number(line.inTransit) > 0 ? line.inTransit : '',
        reasonId: loaded.reasons.length === 1 ? loaded.reasons[0].id : '',
        shipped: line.shipped,
        returned: line.returned,
        inTransit: line.inTransit,
        onOrder: true,
      })))
    }).catch((e: unknown) => { if (!cancelled) setError(e instanceof Error ? e.message : 'Could not load the order.') })
    return () => { cancelled = true }
  }, [target, prefillInTransit, prefillProductId])

  // Any change to what would be booked withdraws the confirmation of extra units.
  const changed = () => { setExtras(null); setConfirmed(false); setError(null) }
  const patch = (key: string, value: Partial<FormLine>) => { changed(); setLines((current) => current.map((line) => (line.key === key ? { ...line, ...value } : line))) }

  const search = () => {
    start(async () => {
      try {
        const result = await searchPickerProducts({ query, profile: 'stock-adjustment', excludeIds: lines.map((line) => line.productId), limit: 8 })
        setMatches(result.products.map((product) => ({ id: product.id, sku: product.sku, name: product.name })))
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Search failed.')
      }
    })
  }
  const add = (product: { id: string; sku: string; name: string }) => {
    changed()
    setLines((current) => [...current, { key: product.id, productId: product.id, sku: product.sku, name: product.name, qty: '1', reasonId: context?.reasons.length === 1 ? context.reasons[0].id : '', shipped: '0', returned: '0', inTransit: '0', onOrder: false }])
    setMatches([])
    setQuery('')
  }

  const chosen = lines.filter((line) => line.qty.trim() !== '' && Number(line.qty) !== 0)
  const ready = context !== null && warehouseId !== '' && chosen.length > 0 && chosen.every((line) => Number(line.qty) > 0 && line.reasonId !== '')

  const submit = () => {
    if (!context) return
    setError(null)
    start(async () => {
      try {
        const result = await bookReturnArrival({
          requestKey,
          orderId: context.orderId,
          warehouseId,
          lines: chosen.map((line) => ({ productId: line.productId, qty: Number(line.qty), reasonId: line.reasonId })),
          confirmedExtras: extras && confirmed ? extras.map((extra) => ({ productId: extra.productId, quantity: extra.quantity })) : undefined,
        })
        if (result.success) return onDone(result.message)
        setExtras(result.extras ?? null)
        setConfirmed(false)
        setError(result.error)
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Failed to book the arrival.')
      }
    })
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose() }}>
      <DialogContent className="max-w-3xl sm:max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{context ? `Book arrival: order ${context.orderNumber}` : 'Book arrival'}</DialogTitle>
          <DialogDescription>
            Book returned items that have physically arrived. They are added to stock in the chosen warehouse, and units a refund holds in transit are cleared. No refund is made and the customer is not told.
          </DialogDescription>
        </DialogHeader>
        {context === null && !error && <p className="text-sm text-muted-foreground">Loading...</p>}
        {context && (
          <div className="space-y-3">
            <div className="text-xs space-y-1 max-w-xs">
              <label htmlFor="arrival-warehouse" className="block text-muted-foreground">Arrived at warehouse</label>
              <Select id="arrival-warehouse" value={warehouseId} onChange={(e) => { changed(); setWarehouseId(e.target.value) }}>
                <option value="">Choose a warehouse</option>
                {context.warehouses.map((warehouse) => <option key={warehouse.id} value={warehouse.id}>{`${warehouse.code} (${warehouse.kind === 'goods_in' ? 'goods-in' : 'returns warehouse'})`}</option>)}
              </Select>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-muted-foreground">
                    <th className="py-1 pr-3">Product</th>
                    <th className="py-1 pr-3 text-right">Shipped</th>
                    <th className="py-1 pr-3 text-right">Already back</th>
                    <th className="py-1 pr-3 text-right">In transit</th>
                    <th className="py-1 pr-3">Arrived</th>
                    <th className="py-1">Return reason</th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((line) => (
                    <tr key={line.key} className="border-t align-top">
                      <td className="py-1 pr-3 min-w-40"><ProductIdentity name={line.onOrder ? line.name : `${line.name} (not on the order)`} sku={line.sku} /></td>
                      <td className="py-1 pr-3 text-right">{line.shipped}</td>
                      <td className="py-1 pr-3 text-right">{line.returned}</td>
                      <td className="py-1 pr-3 text-right">{line.inTransit}</td>
                      <td className="py-1 pr-3"><Input aria-label={`Quantity of ${line.sku} that arrived`} value={line.qty} onChange={(e) => patch(line.key, { qty: e.target.value })} inputMode="decimal" className="h-8 w-20" /></td>
                      <td className="py-1">
                        <Select aria-label={`Return reason for ${line.sku}`} value={line.reasonId} onChange={(e) => patch(line.key, { reasonId: e.target.value })}>
                          <option value="">Choose a reason</option>
                          {context.reasons.map((reason) => <option key={reason.id} value={reason.id}>{reason.name}</option>)}
                        </Select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="space-y-1">
              <div className="flex items-end gap-2">
                <div className="text-xs space-y-1">
                  <label htmlFor="arrival-search" className="block text-muted-foreground">Something else came back? Find a product not on the order</label>
                  <Input id="arrival-search" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); search() } }} className="h-8 w-64" />
                </div>
                <Button type="button" size="sm" variant="outline" onClick={search} disabled={pending || query.trim() === ''}>Find</Button>
              </div>
              {matches.map((product) => (
                <button key={product.id} type="button" className="block text-left text-sm underline underline-offset-2" onClick={() => add(product)}><ProductIdentity name={product.name} sku={product.sku} /></button>
              ))}
            </div>
          </div>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {extras && (
          <div className="rounded-lg border border-destructive p-3 space-y-2 text-sm">
            <p className="font-medium">Extra units, beyond what this order accounts for:</p>
            <ul className="list-disc pl-5">{extras.map((extra) => <li key={extra.productId}>{`${extra.quantity} x ${extra.sku}`}</li>)}</ul>
            <label className="flex items-start gap-2 text-xs">
              <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="mt-0.5" />
              These extra units really did arrive. Add them to stock and raise a task to check why.
            </label>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={pending}>Cancel</Button>
          <Button type="button" onClick={submit} disabled={pending || !ready || (extras !== null && !confirmed)}>{extras ? 'Book arrival with the extra units' : 'Book arrival'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
