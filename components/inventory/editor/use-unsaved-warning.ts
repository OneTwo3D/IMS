'use client'

import { useEffect } from 'react'

export const UNSAVED_MESSAGE = 'Changes on this page are not saved and will be lost. Leave the page?'

/**
 * Asks before the page is left while something is not saved: closing or reloading it, and following any link on it (the pattern of leave-edit-link.tsx, for every link). A link inside a
 * text being edited is not followed by a click, and one that opens a new window or downloads a file leaves nothing behind.
 */
export function useUnsavedWarning(unsaved: boolean) {
  useEffect(() => {
    if (!unsaved) return
    const beforeUnload = (event: BeforeUnloadEvent) => event.preventDefault()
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
      window.removeEventListener('beforeunload', beforeUnload)
      document.removeEventListener('click', click, true)
    }
  }, [unsaved])
}
