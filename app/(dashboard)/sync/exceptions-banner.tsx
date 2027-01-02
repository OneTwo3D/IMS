'use client'

import Link from 'next/link'
import { AlertTriangle, ArrowRight } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button-variants'
import type { ExceptionInboxSummary } from '@/app/actions/sync-exceptions'
import { exceptionCategories } from '@/lib/domain/sync/exception-sections'

/**
 * q66in.4.2: surfaces the exception-inbox total at the top of the Integrations
 * page (next to the failed-sync and orphan banners) so dead-lettered work is
 * noticed without knowing where to look. Details + replay live on
 * /sync/exceptions.
 */
export function ExceptionsBanner({ summary }: { summary: ExceptionInboxSummary }) {
  if (summary.total === 0) return null

  // The same list of categories the inbox's contents use, so the two cannot name or count differently; the counts add up to the total.
  const parts = exceptionCategories(summary).map((category) => `${category.title} (${category.count})`)

  return (
    <div className="rounded-md bg-warning-soft p-3 text-sm text-warning-ink">
      <div className="flex gap-2">
        <AlertTriangle aria-hidden="true" className="h-4 w-4 mt-0.5 shrink-0" />
        <div className="space-y-2 min-w-0">
          <p className="font-medium">
            {summary.total === 1 ? '1 sync exception needs' : `${summary.total} sync exceptions need`} attention: {parts.join(', ')}.
          </p>
          <Link href="/sync/exceptions" className={buttonVariants({ variant: 'outline', size: 'sm' })}>
            Open the exception inbox
            <ArrowRight aria-hidden="true" className="h-3 w-3 ml-1" />
          </Link>
        </div>
      </div>
    </div>
  )
}
