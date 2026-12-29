'use client'

import { useState, type ReactNode } from 'react'

import { Input } from '@/components/ui/input'

/** A searchable list of things to tick. What is ticked when the list is first drawn stands first, and nothing moves afterwards, so that a tick does not jump away under the pointer. */
export function TickList({ label, items, selected, onToggle, extra }: {
  /** What the search box is called. */
  label: string
  items: readonly { id: string; name: string }[]
  selected: readonly string[]
  onToggle: (id: string, ticked: boolean) => void
  extra?: (item: { id: string; name: string }) => ReactNode
}) {
  const [query, setQuery] = useState('')
  const [first] = useState(() => new Set(selected))
  const wanted = query.trim().toLowerCase()
  const shown = [...items.filter((item) => first.has(item.id)), ...items.filter((item) => !first.has(item.id))].filter((item) => !wanted || item.name.toLowerCase().includes(wanted))
  return (
    <div className="space-y-2">
      <Input type="search" aria-label={label} placeholder={label} value={query} onChange={(event) => setQuery(event.target.value)} />
      <p aria-live="polite" className="sr-only">{wanted ? `${shown.length} found` : ''}</p>
      {shown.length === 0 ? <p className="text-sm text-muted-foreground">Nothing found.</p> : (
        <ul className="max-h-64 overflow-y-auto">
          {shown.map((item) => (
            <li key={item.id} className="flex min-h-8 flex-wrap items-center gap-x-2 text-sm">
              <label className="flex min-w-0 items-center gap-2 py-1">
                <input type="checkbox" className="h-4 w-4 shrink-0" checked={selected.includes(item.id)} onChange={(event) => onToggle(item.id, event.target.checked)} />
                <span className="min-w-0 break-words">{item.name}</span>
              </label>
              {extra?.(item)}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
