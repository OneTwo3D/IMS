'use client'

import { useState, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { ArrowLeftRight, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { createTransfer } from '@/app/actions/transfers'
import { defaultWarehouseId as pickDefaultWarehouseId, formatWarehouseLabel } from '@/lib/warehouse-default'

type Warehouse = { id: string; code: string; name: string; isDefault?: boolean }
export type TransferStockLevel = { warehouseId: string; quantity: string; availableQty: string }

/** Keeps the stock transfer form out of the way until someone asks for it (same pattern as the Adjust stock button). */
export function TransferStockToggle({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
  if (!open) {
    return (
      <Button type="button" variant="outline" size="sm" className="w-full" onClick={() => setOpen(true)}>
        <ArrowLeftRight className="h-3.5 w-3.5 mr-1.5" />
        Transfer stock
      </Button>
    )
  }
  return (
    <Card className="p-4">
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-sm font-semibold flex items-center gap-2">
          <ArrowLeftRight className="h-4 w-4" />
          Transfer Stock
        </h2>
        <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
          Close
        </Button>
      </div>
      {children}
    </Card>
  )
}

/**
 * Transfers one product between two warehouses from the product page. It creates a draft transfer through the same
 * server action as the Transfers page (`createTransfer`, which enforces the permission and the warehouse rules); the
 * product is fixed, the person picks the warehouses and the quantity.
 */
export function StockTransferForm({ productId, sku, productName, warehouses, stockLevels }: {
  productId: string
  sku: string
  productName: string
  warehouses: Warehouse[]
  stockLevels: TransferStockLevel[]
}) {
  const router = useRouter()
  const [fromId, setFromId] = useState(() => pickDefaultWarehouseId(warehouses))
  const [toId, setToId] = useState(() => pickDefaultWarehouseId(warehouses, pickDefaultWarehouseId(warehouses)))
  const [qty, setQty] = useState('')
  const [notes, setNotes] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)

  const at = (warehouseId: string) => stockLevels.find((s) => s.warehouseId === warehouseId)
  const availableAtFrom = Number(at(fromId)?.availableQty ?? 0)

  async function handleSave() {
    setError(null)
    setDone(null)
    const quantity = Number(qty)
    if (!(quantity > 0)) { setError('Enter a quantity greater than zero.'); return }
    if (fromId === toId) { setError('Source and destination warehouses must be different.'); return }
    setSaving(true)
    const res = await createTransfer(fromId, toId, [{ productId, sku, productName, qty: quantity }], notes)
    setSaving(false)
    if (res.success && res.transfer) {
      setDone(`Draft transfer ${res.transfer.reference} created. Send it from the Transfers page.`)
      setQty('')
      setNotes('')
      router.refresh()
    } else {
      setError(res.message ?? 'Failed to create transfer.')
    }
  }

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3">
        <div className="space-y-1.5">
          <Label className="text-sm" htmlFor="stock-transfer-from">From warehouse</Label>
          <Select id="stock-transfer-from" value={fromId} onChange={(e) => setFromId(e.target.value)} className="h-9">
            {warehouses.map((w) => <option key={w.id} value={w.id}>{formatWarehouseLabel(w)}</option>)}
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label className="text-sm" htmlFor="stock-transfer-to">To warehouse</Label>
          <Select id="stock-transfer-to" value={toId} onChange={(e) => setToId(e.target.value)} className="h-9">
            {warehouses.map((w) => <option key={w.id} value={w.id}>{formatWarehouseLabel(w)}</option>)}
          </Select>
        </div>
      </div>

      <div className="rounded-md border border-border text-xs" aria-label="Stock by warehouse">
        {warehouses.map((w) => {
          const level = at(w.id)
          const total = Number(level?.quantity ?? 0)
          const available = Number(level?.availableQty ?? 0)
          return (
            <div key={w.id} className="flex justify-between px-3 py-1.5 border-b border-border/50 last:border-0">
              <span className="text-muted-foreground">{w.code}</span>
              <span className="font-mono">{total}{total !== available ? <span className="text-muted-foreground"> ({available} available)</span> : null}</span>
            </div>
          )
        })}
      </div>

      <div className="space-y-1.5">
        <Label className="text-sm" htmlFor="stock-transfer-qty">Quantity</Label>
        <Input
          id="stock-transfer-qty" type="number" min="1" step="1" value={qty} placeholder="0"
          onChange={(e) => setQty(e.target.value)}
          className={`h-9 font-mono ${Number(qty) > availableAtFrom && availableAtFrom > 0 ? 'border-destructive text-destructive' : ''}`}
        />
      </div>
      <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Notes (optional)" className="h-9" />

      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {done && <p role="status" className="text-sm text-green-600 dark:text-green-400">{done}</p>}
      <Button type="button" size="sm" className="w-full" onClick={handleSave} disabled={saving}>
        {saving ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}
        Save as Draft
      </Button>
    </div>
  )
}
