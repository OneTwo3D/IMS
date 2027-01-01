'use client'

import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'

import type { differences } from './editor-model'

/** The stored copy moved under an edit: both texts, side by side, and the person says which is kept. Nothing is thrown away unasked. */
export function ConflictPanel({ rows, onKeep, onTakeStored }: { rows: ReturnType<typeof differences>; onKeep: () => void; onTakeStored: () => void }) {
  const [asking, setAsking] = useState(false)
  return (
    <div role="alert" className="space-y-3 rounded-lg border border-destructive p-3">
      <p className="font-medium">The stored text has changed since you started editing. Nothing of yours was saved, and nothing of yours is lost.</p>
      {rows.length === 0 ? <p className="text-sm">The stored text is now the same as yours.</p> : rows.map((row) => (
        <div key={row.field} className="grid gap-2 sm:grid-cols-2">
          <label className="text-sm">
            {row.label}, yours
            <textarea readOnly className="mt-1 min-h-16 w-full rounded-md border bg-background p-2 font-mono text-xs" value={row.mine} />
          </label>
          <label className="text-sm">
            {row.label}, stored now
            <textarea readOnly className="mt-1 min-h-16 w-full rounded-md border bg-background p-2 font-mono text-xs" value={row.stored} />
          </label>
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={onKeep}>Keep mine, to save over the stored text</Button>
        <Button type="button" variant="outline" onClick={() => setAsking(true)}>Use the stored text</Button>
      </div>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title="Use the stored text?"
        description={<p>What you typed in this language is discarded.</p>}
        confirmLabel="Discard mine"
        destructive
        onConfirm={() => { setAsking(false); onTakeStored() }}
      />
    </div>
  )
}
