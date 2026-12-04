'use client'

import { useState, type ReactNode } from 'react'
import { SlidersHorizontal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'

/** Keeps the stock adjustment form out of the way until someone asks for it. */
export function AdjustStockToggle({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
  if (!open) {
    return (
      <Button type="button" variant="outline" size="sm" className="w-full" onClick={() => setOpen(true)}>
        <SlidersHorizontal className="h-3.5 w-3.5 mr-1.5" />
        Adjust stock
      </Button>
    )
  }
  return (
    <Card className="p-4">
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-sm font-semibold flex items-center gap-2">
          <SlidersHorizontal className="h-4 w-4" />
          Stock Adjustment
        </h2>
        <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
          Close
        </Button>
      </div>
      {children}
    </Card>
  )
}
