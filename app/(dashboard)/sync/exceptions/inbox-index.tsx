import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { WMS_CONNECTOR_LABELS } from '@/lib/connectors/wms/labels'
import { OUTBOUND_CONNECTOR_LABEL } from '@/lib/security/outbound-write-hold-constants'
import { EXCEPTION_SECTIONS } from '@/lib/domain/sync/exception-sections'
import { inboxFiltersActive, type InboxFilters } from '@/lib/domain/sync/exception-filter'

export type InboxIndexEntry = {
  id: string
  /** How many the section holds; null when it has no count. */
  count: number | null
  /** A short remark after the count. */
  note?: string
  /** False when the filters hide the section. */
  shown: boolean
}

const connectorName = (id: string): string =>
  (WMS_CONNECTOR_LABELS as Record<string, string>)[id] ?? (OUTBOUND_CONNECTOR_LABEL as Record<string, string>)[id] ?? id

const SELECT = 'h-9 w-full rounded-lg border border-input bg-background px-2 text-sm'

/** The contents list (a count per section, each a jump link) and the filters. The filters live in the address, so a view can be bookmarked. */
export function InboxIndex({ total, entries, connectors, filters, matches }: {
  total: number
  entries: InboxIndexEntry[]
  connectors: string[]
  filters: InboxFilters
  /** Loaded rows that match, when a filter is set. */
  matches: number
}) {
  const active = inboxFiltersActive(filters)
  const titles = new Map<string, string>(EXCEPTION_SECTIONS.map((section) => [section.id, section.title]))
  const options = [...new Set([...connectors, filters.connector].filter(Boolean))].sort()
  return (
    <Card className="p-4 space-y-3">
      {entries.length > 0 ? (
        <nav aria-label="Exception sections">
          <h2 className="text-sm font-semibold">{`What needs attention (${total})`}</h2>
          <ul className="mt-2 grid gap-1.5 text-sm sm:grid-cols-2 lg:grid-cols-3">
            {entries.map((entry) => (
              <li key={entry.id}>
                {/* A section the filters hide is reached by dropping them. */}
                <Link className="inline-flex min-h-6 items-baseline gap-2 underline underline-offset-2" href={entry.shown ? `#${entry.id}` : `/sync/exceptions#${entry.id}`}>
                  {entry.count === null ? null : <span className="min-w-8 text-right font-semibold tabular-nums">{entry.count}</span>}
                  <span>{titles.get(entry.id)}</span>
                </Link>
                {entry.note ? <span className="ml-1 text-xs text-muted-foreground">{entry.note}</span> : null}
              </li>
            ))}
          </ul>
        </nav>
      ) : null}
      <form method="get" action="/sync/exceptions" role="search" aria-label="Filter the exceptions" className="flex flex-wrap items-end gap-2">
        <div className="w-full space-y-1 sm:w-64">
          <Label htmlFor="inbox-type">Type</Label>
          <select id="inbox-type" name="type" defaultValue={filters.type} key={`type-${filters.type}`} className={SELECT}>
            <option value="">All types</option>
            {EXCEPTION_SECTIONS.map((section) => <option key={section.id} value={section.id}>{section.title}</option>)}
          </select>
        </div>
        <div className="w-full space-y-1 sm:w-44">
          <Label htmlFor="inbox-connector">Connector</Label>
          <select id="inbox-connector" name="connector" defaultValue={filters.connector} key={`connector-${filters.connector}`} className={SELECT}>
            <option value="">All connectors</option>
            {options.map((id) => <option key={id} value={id}>{connectorName(id)}</option>)}
          </select>
        </div>
        <div className="w-full space-y-1 sm:w-64">
          <Label htmlFor="inbox-q">Search</Label>
          <Input id="inbox-q" name="q" type="search" defaultValue={filters.q} key={`q-${filters.q}`} maxLength={100} placeholder="Order number, SKU, error text" />
        </div>
        <Button type="submit" className="h-9">Apply</Button>
        {active ? <Link className="inline-flex h-9 items-center text-sm underline underline-offset-2" href="/sync/exceptions">Clear filters</Link> : null}
      </form>
      {active ? (
        <p role="status" className="text-xs text-muted-foreground">
          {matches === 0 ? 'No loaded rows match these filters. ' : `${matches} loaded row${matches === 1 ? '' : 's'} match. `}
          Filters and search look only at the rows loaded on this page; a long section loads part of its rows. The list of entries being posted by hand has its own search.
        </p>
      ) : null}
    </Card>
  )
}
