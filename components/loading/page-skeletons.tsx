import { Skeleton } from '@/components/ui/skeleton'

/** Placeholder for a list page: a toolbar and table rows. The animation stops under prefers-reduced-motion (globals.css). */
export function ListSkeleton() {
  return (
    <div className="space-y-3">
      <p className="sr-only">Loading list…</p>
      <div aria-hidden="true" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Skeleton className="h-8 w-full max-w-xs" />
          <Skeleton className="h-8 w-28" />
        </div>
        <TableRows />
      </div>
    </div>
  )
}

/** Placeholder for a report: filters, summary tiles and table rows. */
export function ReportSkeleton() {
  return (
    <div className="space-y-4">
      <p className="sr-only">Loading report…</p>
      <div aria-hidden="true" className="space-y-4">
        <Skeleton className="h-8 w-48 max-w-full" />
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-16" />
          ))}
        </div>
        <TableRows />
      </div>
    </div>
  )
}

function TableRows() {
  return (
    <div className="space-y-2 rounded-md border p-3">
      {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
        <Skeleton key={i} className="h-8 w-full" />
      ))}
    </div>
  )
}
