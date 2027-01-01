'use client'

import Link from 'next/link'

import { ProductIdentity } from '@/components/inventory/product-identity'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { Flag } from '@/components/ui/flag'
import { ToneBadge } from '@/components/ui/status-badge'
import type { ReviewList } from '@/lib/domain/product-master/translate/review'
import { TARGET_LOCALES } from '@/lib/domain/product-master/translate/glossary'

import { languageName, screenAddress, type ListFilter } from './review-model'

const CHOICE = 'inline-flex min-h-9 items-center gap-2 rounded-md border px-3 text-sm aria-[current=true]:border-primary aria-[current=true]:bg-info-soft aria-[current=true]:font-semibold'

/** The filter by language, each with its drawn flag; none chosen is all of them. */
export function ReviewFilters({ filter }: { filter: ListFilter }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <nav aria-label="Language" className="flex flex-wrap gap-2">
        <Link className={CHOICE} aria-current={filter.locale === null ? 'true' : undefined} href={screenAddress({ ...filter, locale: null, page: 1 })}>All languages</Link>
        {TARGET_LOCALES.map((locale) => (
          <Link key={locale} className={CHOICE} aria-current={filter.locale === locale ? 'true' : undefined} href={screenAddress({ ...filter, locale, page: 1 })}>
            <Flag locale={locale} />
            {languageName(locale)}
          </Link>
        ))}
      </nav>
      <nav aria-label="Which translations" className="flex flex-wrap gap-2">
        <Link className={CHOICE} aria-current={filter.view === 'in_review' ? 'true' : undefined} href={screenAddress({ ...filter, view: 'in_review', page: 1 })}>Waiting for review</Link>
        <Link className={CHOICE} aria-current={filter.view === 'sent_back' ? 'true' : undefined} href={screenAddress({ ...filter, view: 'sent_back', page: 1 })}>Sent back</Link>
      </nav>
    </div>
  )
}

/** The translations, by the English name of the product. No translated text stands here (R304). */
export function ReviewRows({ list, filter }: { list: ReviewList; filter: ListFilter }) {
  const formatDateTime = useFormatDateTime()
  if (list.total === 0) return <p className="rounded-lg border p-4 text-sm text-muted-foreground">{filter.view === 'sent_back' ? 'No translation has been sent back.' : 'No translation is waiting for review.'}</p>
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">{list.total} {list.total === 1 ? 'translation' : 'translations'}</p>
      <ul className="divide-y rounded-lg border bg-card">
        {list.rows.map((row) => (
          <li key={`${row.productId} ${row.locale}`}>
            <Link href={screenAddress(filter, row)} className="grid gap-2 p-3 hover:bg-muted sm:grid-cols-[minmax(0,1fr)_8rem_9rem_11rem] sm:items-center">
              <ProductIdentity name={row.name} sku={row.sku} />
              <span className="flex items-center gap-2 text-sm"><Flag locale={row.locale} />{languageName(row.locale)}</span>
              <span className="text-sm">
                {row.findings > 0 ? <ToneBadge tone="warning">{row.findings} {row.findings === 1 ? 'finding' : 'findings'}</ToneBadge> : <span className="text-muted-foreground">No findings</span>}
              </span>
              <span className="text-sm text-muted-foreground">{filter.view === 'sent_back' ? 'Sent back' : 'Waiting since'} {formatDateTime(row.waitingSince, { day: 'numeric', month: 'short', year: 'numeric' })}</span>
            </Link>
          </li>
        ))}
      </ul>
      {list.pages > 1 ? (
        <nav aria-label="Pages" className="flex items-center gap-3 text-sm">
          {list.page > 1 ? <Link className="underline" href={screenAddress({ ...filter, page: list.page - 1 })}>Previous page</Link> : null}
          <span>Page {list.page} of {list.pages}</span>
          {list.page < list.pages ? <Link className="underline" href={screenAddress({ ...filter, page: list.page + 1 })}>Next page</Link> : null}
        </nav>
      ) : null}
    </div>
  )
}
