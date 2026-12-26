import Link from 'next/link'
import type { ReturnCaseSummary } from '@/lib/domain/returns/list'

/** The dashboard's one line about return cases. Drawn only when something is there. */
export function ReturnsSummaryLine({ summary }: { summary: ReturnCaseSummary }) {
  if (summary.toDecide + summary.toPay + summary.late === 0) return null
  return (
    <p className="rounded-lg border p-3 text-sm">
      <Link href="/sales/returns" className="underline-offset-2 hover:underline">
        <span className="font-medium">Returns:</span> {summary.toDecide} to decide, {summary.toPay} to pay, {summary.late} late
      </Link>
    </p>
  )
}
