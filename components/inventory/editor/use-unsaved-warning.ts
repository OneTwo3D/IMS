'use client'

import { useEffect, useRef } from 'react'

import { createBackGuard, registerLeaveGuard } from '@/lib/navigation/leave-guard'

export const UNSAVED_MESSAGE = 'Changes on this page are not saved and will be lost. Leave the page?'

/**
 * Asks before the page is left while something is not saved: closing or reloading it, following any link on it (the pattern of leave-edit-link.tsx, for every link), leaving it by the search
 * or the menus in the top bar (lib/navigation/leave-guard.ts) and by the browser's Back. A link inside a text being edited is not followed by a click, and one that opens a new window or
 * downloads a file leaves nothing behind.
 */
export function useUnsavedWarning(unsaved: boolean) {
  const current = useRef(unsaved)
  const back = useRef<ReturnType<typeof createBackGuard> | null>(null)
  // For as long as the page is shown: Back has to be answered also after what was typed is saved, while the extra entry is there.
  useEffect(() => {
    const guard = createBackGuard({
      history: window.history,
      url: () => window.location.pathname + window.location.search,
      unsaved: () => current.current,
      ask: () => {
        const leave = window.confirm(UNSAVED_MESSAGE)
        // Asked once: where Back leads to another document the browser must not ask again.
        if (leave) current.current = false
        return leave
      },
    })
    back.current = guard
    const pop = (event: PopStateEvent) => guard.pop(event)
    // Capturing, so that it runs before the router's listener.
    window.addEventListener('popstate', pop, true)
    return () => window.removeEventListener('popstate', pop, true)
  }, [])
  useEffect(() => {
    current.current = unsaved
    if (!unsaved) return
    back.current?.arm()
    const unregister = registerLeaveGuard(() => window.confirm(UNSAVED_MESSAGE))
    const beforeUnload = (event: BeforeUnloadEvent) => { if (current.current) event.preventDefault() }
    const click = (event: MouseEvent) => {
      const link = (event.target as Element | null)?.closest?.('a[href]')
      if (!link || link.closest('[contenteditable="true"]') || link.hasAttribute('download') || link.getAttribute('target') === '_blank') return
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (window.confirm(UNSAVED_MESSAGE)) {
        // Asked once: the browser must not ask again while the page goes.
        window.removeEventListener('beforeunload', beforeUnload)
        return
      }
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener('beforeunload', beforeUnload)
    document.addEventListener('click', click, true)
    return () => {
      unregister()
      window.removeEventListener('beforeunload', beforeUnload)
      document.removeEventListener('click', click, true)
    }
  }, [unsaved])
}
