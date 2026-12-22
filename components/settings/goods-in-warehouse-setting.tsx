'use client'

import { useState, useTransition } from 'react'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { saveGoodsInWarehouse } from '@/app/actions/goods-in'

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
