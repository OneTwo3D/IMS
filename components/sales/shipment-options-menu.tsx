'use client'

import { EllipsisVertical, Loader2, Undo2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { TOUCH } from '@/components/sales/so-detail-layout'

/** A shipment's overflow menu. It holds Reopen for repack, which undoes a pick or pack, away from the forward actions. */
export function ShipmentOptionsMenu({ label, pending, onReopen }: { label: string; pending: boolean; onReopen: () => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="outline" size="sm" className={`h-7 min-w-7 ${TOUCH} max-lg:min-w-10 pointer-coarse:min-w-10`} aria-label={`Shipment options for ${label}`} disabled={pending} />}
      >
        {pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <EllipsisVertical className="h-4 w-4" aria-hidden="true" />}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto">
        <DropdownMenuItem variant="destructive" className="min-h-10 whitespace-nowrap" onClick={onReopen} disabled={pending}>
          <Undo2 className="h-4 w-4" aria-hidden="true" />Reopen for repack
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
