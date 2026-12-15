import type { Metadata } from 'next'
import Link from 'next/link'
import { Card } from '@/components/ui/card'
import { listStoreCreditWarnings } from '@/app/actions/refused-actions'
import { formatDateTime } from '@/lib/format-datetime'
import { getDisplayTimeZone } from '@/lib/display-timezone'
import { StoreCreditHandledAction } from '../../sync/exceptions/store-credit-handled-action'

export const metadata: Metadata = { title: 'Store-credit warnings' }
export const dynamic = 'force-dynamic'

/**
 * Store-credit warnings for the people who act on them (Admin, Manager, Finance: sales.refund). The same rows as Sync > Exceptions, which Finance cannot open:
 * a credit note that may still be unapplied in the ledger. Check it in Xero, apply it by hand if needed, then press Mark handled.
 */
export default async function StoreCreditWarningsPage() {
  const { rows, total, shown } = await listStoreCreditWarnings()
  const tz = await getDisplayTimeZone()
  const when = (value: string | number | Date) => `${formatDateTime(value, undefined, tz)} (${tz})`
  return (
    <div className="space-y-4">
      <div>
        <p className="text-sm text-muted-foreground">
          A store-credit invoice whose credit note may not have been applied in Xero. IMS never applies it for you: check the invoice in Xero, apply the credit note named for it if it is not applied, then press Mark handled.
        </p>
      </div>
      {total === 0 ? (
        <Card className="p-4 text-sm text-muted-foreground">Nothing needs checking.</Card>
      ) : (
        <Card className="p-4 space-y-3">
          {rows.map((row) => (
            <div key={row.id} className="rounded-lg border p-3 space-y-1">
              <div className="text-sm font-medium">
                {'Order '}
                {row.orderId ? <Link className="underline underline-offset-2" href={`/sales/${row.orderId}`}>{row.subject}</Link> : row.subject}
              </div>
              {row.detail && <p className="text-xs text-muted-foreground">{row.detail}</p>}
              <StoreCreditHandledAction id={row.id} version={row.version} />
              <p className="text-xs text-muted-foreground">
                {`First seen ${when(row.firstSeenAt)}, last seen ${when(row.lastSeenAt)}.${row.alerted ? ' An alert was raised.' : ''}`}
              </p>
            </div>
          ))}
          {total > shown && <p className="text-xs text-muted-foreground">{`Showing the first ${shown} of ${total}, oldest first.`}</p>}
        </Card>
      )}
    </div>
  )
}
