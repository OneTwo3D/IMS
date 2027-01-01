'use client'

import { useState } from 'react'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

import { Textarea } from '@/components/ui/textarea'
import type { SectionProps } from './section-description'

/** Label and value rows, in the order shown; moved with buttons, so that the keyboard can do it. */
export function SectionSpecs({ fields, onChange, readOnly, disabled = false, narrow = false }: SectionProps & {
  /** In half a column: the name and the value of a row stand under each other, so that both are seen whole. */
  narrow?: boolean
}) {
  const off = disabled || readOnly.has('specs')
  const { specs } = fields
  const [announcement, setAnnouncement] = useState('')
  const set = (next: typeof specs) => onChange({ ...fields, specs: next })
  const move = (from: number, to: number) => {
    const next = [...specs]
    next.splice(to, 0, ...next.splice(from, 1))
    set(next)
    setAnnouncement(`Row moved to position ${to + 1} of ${next.length}.`)
  }
  return (
    <section aria-label="Specifications" className="space-y-3">
      {specs.length === 0 ? <p className="text-sm text-muted-foreground">No specifications.</p> : (
        <ol className="space-y-2">
          {specs.map((row, index) => (
            <li key={index} className="flex flex-wrap items-center gap-2">
              <Input aria-label={`Label of row ${index + 1}`} className={narrow ? 'w-full' : 'w-full sm:w-56'} value={row.label} disabled={off} onChange={(event) => set(specs.map((each, at) => (at === index ? { ...each, label: event.target.value } : each)))} />
              {narrow
                // A long value wraps, so that the whole of it is seen. It stays one line of text.
                ? <Textarea aria-label={`Value of row ${index + 1}`} rows={1} className="field-sizing-content min-h-9 w-full" value={row.value} disabled={off} onKeyDown={(event) => { if (event.key === 'Enter') event.preventDefault() }} onChange={(event) => set(specs.map((each, at) => (at === index ? { ...each, value: event.target.value.replace(/[\r\n]+/g, ' ') } : each)))} />
                : <Input aria-label={`Value of row ${index + 1}`} className="min-w-0 flex-1" value={row.value} disabled={off} onChange={(event) => set(specs.map((each, at) => (at === index ? { ...each, value: event.target.value } : each)))} />}
              <Button type="button" size="icon" variant="ghost" aria-label={`Move row ${index + 1} up`} disabled={off || index === 0} onClick={() => move(index, index - 1)}><ArrowUp className="h-4 w-4" /></Button>
              <Button type="button" size="icon" variant="ghost" aria-label={`Move row ${index + 1} down`} disabled={off || index === specs.length - 1} onClick={() => move(index, index + 1)}><ArrowDown className="h-4 w-4" /></Button>
              <Button type="button" size="icon" variant="ghost" aria-label={`Remove row ${index + 1}`} disabled={off} onClick={() => set(specs.filter((_, at) => at !== index))}><Trash2 className="h-4 w-4" /></Button>
            </li>
          ))}
        </ol>
      )}
      <p aria-live="polite" className="sr-only">{announcement}</p>
      <Button type="button" size="sm" variant="outline" disabled={off} onClick={() => set([...specs, { label: '', value: '' }])}><Plus className="mr-1 h-3.5 w-3.5" />Add a row</Button>
    </section>
  )
}
