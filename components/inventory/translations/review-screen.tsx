'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'

import type { ReviewList, TranslationReview } from '@/lib/domain/product-master/translate/review'

import { ReviewItem } from './review-item'
import { ReviewFilters, ReviewRows } from './review-list'
import { languageName, nextAfter, screenAddress, type ListFilter } from './review-model'

export const ITEM_TITLE = 'review-item-title'

/** The list, or one copy of it. What is said after a copy is dealt with is held here, so that it is still there when the next one is open. */
export function ReviewScreen({ list, filter, item, gone }: { list: ReviewList; filter: ListFilter; item: TranslationReview | null; gone: boolean }) {
  const router = useRouter()
  const [announcement, setAnnouncement] = useState('')
  /** Set where the screen itself moves on: the focus then goes to the heading of what opens. */
  const moving = useRef(false)
  const key = item ? `${item.editor.product.id} ${item.locale}` : ''
  useEffect(() => {
    if (!moving.current) return
    moving.current = false
    document.getElementById(key ? ITEM_TITLE : 'review-list-title')?.focus()
  }, [key])

  function dealtWith(said: string) {
    if (!item) return
    const current = { productId: item.editor.product.id, locale: item.locale }
    const next = nextAfter(list.rows, current)
    const other = next && (next.productId !== current.productId || next.locale !== current.locale) ? next : null
    setAnnouncement(`${said} ${other ? `Now open: ${other.name}, ${languageName(other.locale)}.` : 'No other translation is on this page of the list.'}`)
    moving.current = true
    router.push(screenAddress(filter, other ?? undefined))
  }

  return (
    <div className="space-y-4">
      <p role="status" aria-live="polite" className="text-sm empty:sr-only">{announcement}</p>
      {gone ? <p role="alert" className="text-sm text-destructive">That translation is not there any more.</p> : null}
      {item ? (
        <>
          <p><Link className="text-sm underline" href={screenAddress(filter)}>Back to the list</Link></p>
          <ReviewItem key={key} review={item} onDone={dealtWith} />
        </>
      ) : (
        <>
          <h2 id="review-list-title" tabIndex={-1} className="sr-only">List of translations</h2>
          <ReviewFilters filter={filter} />
          <ReviewRows list={list} filter={filter} />
        </>
      )}
    </div>
  )
}
