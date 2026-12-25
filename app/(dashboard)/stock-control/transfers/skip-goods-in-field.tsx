'use client'

import { useId } from 'react'
import type { TransferRow } from '@/app/actions/transfers'

export type SkipGoodsInPair = { fromWarehouseId: string; toWarehouseId: string }

export function qualifiesForSkipGoodsIn(pairs: SkipGoodsInPair[], fromId: string, toId: string): boolean {
  return pairs.some((pair) => pair.fromWarehouseId === fromId && pair.toWarehouseId === toId)
}

/**
 * "Book only, no goods-in notice". Rendered only when the chosen from/to pair is a warehouse system's returns warehouse into that system's
 * warehouse (the server refuses any other pair).
 */
export function SkipGoodsInField({
  pairs,
  fromId,
  toId,
  checked,
  onChange,
  disabled,
}: {
  pairs: SkipGoodsInPair[]
  fromId: string
  toId: string
  checked: boolean
  onChange: (value: boolean) => void
  disabled?: boolean
}) {
  const id = useId()
  if (!qualifiesForSkipGoodsIn(pairs, fromId, toId)) return null
  return (
    <div className="flex items-start gap-2 text-sm max-w-xl rounded-md border border-border bg-muted/30 p-3">
      <input
        id={id}
        type="checkbox"
        className="mt-0.5 h-4 w-4"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <div>
        <label htmlFor={id} className="font-medium">Book only, no goods-in notice</label>
        <p className="text-xs text-muted-foreground">
          Tick this when the warehouse has already moved these units out of the returns location into the destination warehouse. IMS books the
          stock move as usual, but no goods-in notice (ASN) is sent to the warehouse system for it.
        </p>
      </div>
    </div>
  )
}

/** Shown on the transfer detail when the transfer was booked without a goods-in notice. */
export function SkipGoodsInNote({ transfer }: { transfer: Pick<TransferRow, 'skipWmsGoodsIn' | 'skipWmsGoodsInByName'> }) {
  if (!transfer.skipWmsGoodsIn) return null
  return (
    <p className="text-xs text-muted-foreground">
      Booked without a goods-in notice: the units were already in the destination warehouse system, so no ASN is raised for this transfer.
      {transfer.skipWmsGoodsInByName ? ` Set by ${transfer.skipWmsGoodsInByName}.` : ''}
    </p>
  )
}
