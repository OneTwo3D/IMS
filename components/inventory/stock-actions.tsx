'use client'

import { useState, type ReactNode } from 'react'
import { ArrowLeftRight, SlidersHorizontal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'

type Action = 'adjust' | 'transfer'

/**
 * The product page's stock actions: Adjust stock and Transfer stock sit side by side in one row. Clicking one opens
 * its form in place of the row; Close returns to the row. Pass null for an action that is not available.
 */
export function StockActions({ adjustForm, transferForm }: { adjustForm: ReactNode | null; transferForm: ReactNode | null }) {
  const [open, setOpen] = useState<Action | null>(null)
  const both = !!adjustForm && !!transferForm
  if (!adjustForm && !transferForm) return null

  const active = open === 'adjust' && adjustForm ? 'adjust' : open === 'transfer' && transferForm ? 'transfer' : null
  if (active) {
    const Icon = active === 'adjust' ? SlidersHorizontal : ArrowLeftRight
    return (
      <Card className="p-4">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-semibold flex items-center gap-2">
            <Icon className="h-4 w-4" />
            {active === 'adjust' ? 'Stock Adjustment' : 'Transfer Stock'}
          </h2>
          <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(null)}>
            Close
          </Button>
        </div>
        {active === 'adjust' ? adjustForm : transferForm}
      </Card>
    )
  }

  return (
    <div className={both ? 'grid grid-cols-2 gap-2' : 'grid grid-cols-1 gap-2'}>
      {adjustForm && (
        <Button type="button" variant="outline" size="sm" className="w-full" onClick={() => setOpen('adjust')}>
          <SlidersHorizontal className="h-3.5 w-3.5 mr-1.5" />
          Adjust stock
        </Button>
      )}
      {transferForm && (
        <Button type="button" variant="outline" size="sm" className="w-full" onClick={() => setOpen('transfer')}>
          <ArrowLeftRight className="h-3.5 w-3.5 mr-1.5" />
          Transfer stock
        </Button>
      )}
    </div>
  )
}
