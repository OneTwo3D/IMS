'use client'

import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { poTimelineEvents, type PoTimelineInput } from './po-timeline-events'

export function PoTimeline({ po }: { po: PoTimelineInput }) {
  const formatDateTime = useFormatDateTime()
  return (
    <section aria-labelledby="po-timeline-heading" className="rounded-md border p-4 text-sm" data-testid="po-timeline">
      <h2 id="po-timeline-heading" className="text-sm font-medium">Timeline</h2>
      <ol className="mt-3 space-y-3 border-l pl-4">
        {poTimelineEvents(po).map((event) => (
          <li key={event.key} className="relative">
            <span aria-hidden="true" className="absolute -left-[1.3rem] top-1.5 h-2 w-2 rounded-full bg-primary" />
            <p className="font-medium">
              {event.label}
              {event.detail && <span className="font-normal text-muted-foreground"> {event.detail}</span>}
            </p>
            <time dateTime={event.at} className="text-xs text-muted-foreground">
              {formatDateTime(event.at, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}
            </time>
          </li>
        ))}
      </ol>
    </section>
  )
}
