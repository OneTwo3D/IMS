"use client"

import { useTimeZone } from '@/components/providers/timezone-provider'

/**
 * In-page header for the legacy statistics pages: a visible title and the period the figures
 * cover, with the time zone the page's dates are displayed in. Display only: it reads nothing
 * from the data and changes no query, figure or export.
 */
export function StatPageHeader({ title, period }: { title: string; period: string }) {
  const timeZone = useTimeZone()
  return (
    <div className="space-y-0.5">
      <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
      <p className="text-xs text-muted-foreground">
        Period: {period}. Dates are shown in {timeZone.replace(/_/g, ' ')} time.
      </p>
    </div>
  )
}

/**
 * Empty-state message for a statistics table: says there is nothing for the period and what to
 * change. `filtered` is true when the table has source rows that the current filter rules hide.
 */
export function StatEmptyState({ filtered }: { filtered: boolean }) {
  return (
    <p className="py-8 text-center text-sm text-muted-foreground" data-testid="stat-empty-state">
      {filtered
        ? 'No data for this period matches the current filters. Remove a filter rule to see more rows.'
        : 'No data for this period. Rows appear here once matching activity has been recorded.'}
    </p>
  )
}
