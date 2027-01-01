import { AlertTriangle } from 'lucide-react'
import { TableCell, TableRow } from '@/components/ui/table'

/** Warnings about an order form line, in words under the line (a hover title is invisible on touch and to the keyboard). */
export function OrderLineNotes({ notes, colSpan }: { notes: ReadonlyArray<string | null>; colSpan: number }) {
  const shown = notes.filter((note): note is string => !!note)
  if (shown.length === 0) return null
  return (
    <TableRow data-testid="order-line-notes">
      <TableCell colSpan={colSpan} className="pt-0 whitespace-normal">
        {shown.map((note) => (
          <p key={note} className="flex items-start gap-1 text-xs text-amber-700 dark:text-amber-300">
            <AlertTriangle aria-hidden="true" className="h-3 w-3 mt-0.5 shrink-0" />
            <span>{note}</span>
          </p>
        ))}
      </TableCell>
    </TableRow>
  )
}
