import { AlertTriangle } from 'lucide-react'

/**
 * Warnings about an order form line, in words under its product (a hover title is invisible on touch and to the keyboard).
 * Inside the line's own row: one row per line.
 */
export function OrderLineNotes({ notes }: { notes: ReadonlyArray<string | null> }) {
  const shown = notes.filter((note): note is string => !!note)
  if (shown.length === 0) return null
  return (
    <div className="mt-1 max-w-sm whitespace-normal" data-testid="order-line-notes">
      {shown.map((note) => (
        <p key={note} className="flex items-start gap-1 text-xs text-amber-700 dark:text-amber-300">
          <AlertTriangle aria-hidden="true" className="h-3 w-3 mt-0.5 shrink-0" />
          <span>{note}</span>
        </p>
      ))}
    </div>
  )
}
