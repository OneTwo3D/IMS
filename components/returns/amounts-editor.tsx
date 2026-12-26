'use client'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'

export type AmountDraft = { kind: 'SHIPPING' | 'FEE' | 'GOODWILL'; salesOrderLineId: string; agreedNet: string; note: string }

export const AMOUNT_KIND_LABELS: Record<AmountDraft['kind'], string> = { SHIPPING: 'Shipping', GOODWILL: 'Goodwill', FEE: 'Fee' }

/** Rows with no figure typed are left out; a half-filled row is sent and refused by the server with its own sentence. */
export const amountsToSend = (rows: AmountDraft[]) => rows
  .filter((row) => row.agreedNet.trim() !== '')
  .map((row) => ({ kind: row.kind, salesOrderLineId: row.kind === 'FEE' ? row.salesOrderLineId || null : null, agreedNet: row.agreedNet.trim(), note: row.note.trim() || null }))

/** Refunds without an item: shipping, goodwill, a fee of the order. Figures are without VAT. */
export function AmountsEditor({ rows, onChange, feeLines, currency }: {
  rows: AmountDraft[]
  onChange: (rows: AmountDraft[]) => void
  feeLines: Array<{ id: string; description: string }>
  currency: string
}) {
  const set = (index: number, patch: Partial<AmountDraft>) => onChange(rows.map((row, at) => (at === index ? { ...row, ...patch } : row)))
  return (
    <div className="space-y-2">
      {rows.map((row, index) => (
        <div key={index} className="grid gap-2 sm:grid-cols-[9rem_12rem_8rem_1fr_auto]">
          <Select aria-label={`Amount ${index + 1}: what for`} value={row.kind} onChange={(event) => set(index, { kind: event.target.value as AmountDraft['kind'] })}>
            {(['SHIPPING', 'GOODWILL', 'FEE'] as const).filter((kind) => kind !== 'FEE' || feeLines.length > 0).map((kind) => <option key={kind} value={kind}>{AMOUNT_KIND_LABELS[kind]}</option>)}
          </Select>
          {row.kind === 'FEE' ? (
            <Select aria-label={`Amount ${index + 1}: which fee`} value={row.salesOrderLineId} onChange={(event) => set(index, { salesOrderLineId: event.target.value })}>
              <option value="">Choose the fee</option>
              {feeLines.map((fee) => <option key={fee.id} value={fee.id}>{fee.description}</option>)}
            </Select>
          ) : <span className="hidden sm:block" />}
          <Input aria-label={`Amount ${index + 1}: ${currency} without VAT`} inputMode="decimal" placeholder={`${currency} ex VAT`} value={row.agreedNet} onChange={(event) => set(index, { agreedNet: event.target.value })} />
          <Input aria-label={`Amount ${index + 1}: note`} placeholder="Note" value={row.note} onChange={(event) => set(index, { note: event.target.value })} />
          <Button type="button" variant="outline" size="sm" onClick={() => onChange(rows.filter((_, at) => at !== index))}>Remove</Button>
        </div>
      ))}
      <Button type="button" variant="outline" size="sm" onClick={() => onChange([...rows, { kind: 'SHIPPING', salesOrderLineId: '', agreedNet: '', note: '' }])}>Add an amount</Button>
    </div>
  )
}
