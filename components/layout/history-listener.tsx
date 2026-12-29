'use client'

import { useEffect } from 'react'

import { popped } from '@/lib/navigation/leave-guard'

/**
 * The application's one `popstate` listener for pages that ask before they are left (lib/navigation/leave-guard.ts `onPop`). It is in the root layout because an effect there runs before the
 * router's own, which is above it, and the browser runs the listeners in that order. With no page registered it does nothing.
 */
export function HistoryListener() {
  useEffect(() => {
    window.addEventListener('popstate', popped)
    return () => window.removeEventListener('popstate', popped)
  }, [])
  return null
}
