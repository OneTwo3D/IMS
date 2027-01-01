'use client'

import { useEffect, useState, useSyncExternalStore } from 'react'
import { usePathname, useSearchParams } from 'next/navigation'
import { finishNavigation, pendingNavigation, subscribeNavigation } from '@/lib/ui/navigation-progress'

/** Quick navigations show nothing, so the bar does not flash. */
export const NAVIGATION_PROGRESS_DELAY_MS = 150

/** A thin bar along the top while the next page is on its way, announced politely to screen readers. */
export function NavigationProgress() {
  const pathname = usePathname()
  const search = useSearchParams().toString()
  const pending = useSyncExternalStore(subscribeNavigation, pendingNavigation, () => 0)
  const [shown, setShown] = useState(0)

  // The address changes when the next page (or its skeleton) is on screen.
  useEffect(() => {
    finishNavigation()
  }, [pathname, search])

  useEffect(() => {
    if (pending === 0) return
    const timer = setTimeout(() => setShown(pending), NAVIGATION_PROGRESS_DELAY_MS)
    return () => clearTimeout(timer)
  }, [pending])

  const visible = pending !== 0 && shown === pending

  return (
    <>
      <p role="status" aria-live="polite" className="sr-only">
        {visible ? 'Loading page…' : ''}
      </p>
      {visible && (
        <div aria-hidden="true" data-testid="navigation-progress" className="pointer-events-none fixed inset-x-0 top-0 z-[100] h-1 animate-pulse bg-primary motion-reduce:animate-none" />
      )}
    </>
  )
}
