'use client'

import { useState, useTransition } from 'react'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { saveGoodsInWarehouse, saveScannedReturnReason } from '@/app/actions/goods-in'
import { savePoShortWriteOffReason } from '@/app/actions/po-short-closing'

type Props = {
  warehouses: Array<{ id: string; code: string; name: string }>
  currentId: string | null
}

export function GoodsInWarehouseSetting({ warehouses, currentId }: Props) {
  const [value, setValue] = useState(currentId ?? '')
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const [pending, startTransition] = useTransition()

  function save() {
    setMessage(null)
    startTransition(async () => {
      const result = await saveGoodsInWarehouse(value || null)
      setMessage(result.ok ? { ok: true, text: 'Saved.' } : { ok: false, text: result.message ?? 'Could not save.' })
    })
  }

  return (
    <div className="space-y-2">
      <Label htmlFor="goods-in-warehouse" className="text-xs">Goods-in warehouse</Label>
      <div className="flex items-center gap-2 max-w-md">
        <Select id="goods-in-warehouse" value={value} onChange={(e) => setValue(e.target.value)}>
          <option value="">Not set</option>
          {warehouses.map((w) => (
            <option key={w.id} value={w.id}>{w.code} — {w.name}</option>
          ))}
        </Select>
        <Button type="button" size="sm" onClick={save} disabled={pending}>Save</Button>
      </div>
      {message ? (
        <p role="status" className={`text-xs ${message.ok ? 'text-muted-foreground' : 'text-destructive'}`}>{message.text}</p>
      ) : null}
    </div>
  )
}

/** The adjustment reason whose GL account takes the value of a scanned return or booked arrival that no refund covers. */
export function ScannedReturnReasonSetting({ reasons, currentId }: { reasons: Array<{ id: string; name: string }>; currentId: string | null }) {
  const [value, setValue] = useState(currentId ?? '')
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const [pending, startTransition] = useTransition()

  function save() {
    setMessage(null)
    startTransition(async () => {
      const result = await saveScannedReturnReason(value || null)
      setMessage(result.ok ? { ok: true, text: 'Saved.' } : { ok: false, text: result.message ?? 'Could not save.' })
    })
  }

  return (
    <div className="space-y-2">
      <Label htmlFor="scanned-return-reason" className="text-xs">Adjustment reason for scanned returns and booked arrivals</Label>
      <div className="flex items-center gap-2 max-w-md">
        <Select id="scanned-return-reason" value={value} onChange={(e) => setValue(e.target.value)}>
          <option value="">Not set (scanner returns and Book arrival are off)</option>
          {reasons.map((r) => (
            <option key={r.id} value={r.id}>{r.name}</option>
          ))}
        </Select>
        <Button type="button" size="sm" onClick={save} disabled={pending}>Save</Button>
      </div>
      {message ? (
        <p role="status" className={`text-xs ${message.ok ? 'text-muted-foreground' : 'text-destructive'}`}>{message.text}</p>
      ) : null}
    </div>
  )
}

export function PoShortWriteOffReasonSetting({ reasons, currentId }: { reasons: Array<{ id: string; name: string }>; currentId: string | null }) {
  const [value, setValue] = useState(currentId ?? '')
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const [pending, startTransition] = useTransition()

  function save() {
    setMessage(null)
    startTransition(async () => {
      const result = await savePoShortWriteOffReason(value || null)
      setMessage(result.ok ? { ok: true, text: 'Saved.' } : { ok: false, text: result.message ?? 'Could not save.' })
    })
  }

  return (
    <div className="space-y-2">
      <Label htmlFor="po-short-write-off-reason" className="text-xs">Write-off reason for missing purchase order units</Label>
      <div className="flex items-center gap-2 max-w-md">
        <Select id="po-short-write-off-reason" value={value} onChange={(e) => setValue(e.target.value)}>
          <option value="">Not set (missing units cannot be written off)</option>
          {reasons.map((r) => (
            <option key={r.id} value={r.id}>{r.name}</option>
          ))}
        </Select>
        <Button type="button" size="sm" onClick={save} disabled={pending}>Save</Button>
      </div>
      {message ? (
        <p role="status" className={`text-xs ${message.ok ? 'text-muted-foreground' : 'text-destructive'}`}>{message.text}</p>
      ) : null}
    </div>
  )
}
