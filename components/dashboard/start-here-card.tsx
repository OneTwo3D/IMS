import Link from 'next/link'
import { Card } from '@/components/ui/card'
import { ToneBadge } from '@/components/ui/status-badge'
import type { StartHereItem } from '@/lib/domain/dashboard/start-here'

export function StartHereCard({ items }: { items: StartHereItem[] }) {
  return (
    <Card className="p-4">
      <h2 className="text-lg font-semibold">Start here</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Sales figures and charts appear here after your first purchase order or sales order.
      </p>
      <ol className="mt-3 divide-y">
        {items.map((item, i) => (
          <li key={item.key} className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 py-3">
            <div className="min-w-0 flex-1 basis-52">
              {item.href ? (
                <Link href={item.href} className="inline-block py-1 font-medium text-primary underline">{i + 1}. {item.label}</Link>
              ) : (
                <p className="py-1 font-medium">{i + 1}. {item.label}</p>
              )}
              <p className="text-sm text-muted-foreground">{item.detail}</p>
            </div>
            <ToneBadge tone={item.done ? 'success' : 'neutral'} size="sm" className="mt-1">{item.done ? 'Done' : 'To do'}</ToneBadge>
          </li>
        ))}
      </ol>
    </Card>
  )
}
