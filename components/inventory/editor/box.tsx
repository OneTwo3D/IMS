'use client'

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'

/**
 * A BOX OF THE WEBSHOP TAB: a heading that is a real button, and what is under it. A closed box keeps its content in the document (what is typed in it stays, and a jump to a field finds
 * it), and says in its heading what it holds that needs the person. It stays as it was left, per browser; the server and the first render on the client have every box in its default state.
 */

/** Sent by `reveal` from the field wanted: every box and tab around it opens. */
export const REVEAL = 'editor-reveal'

/** Opens what hides the element with this id, then puts the focus on it. */
export function reveal(id: string): void {
  const element = document.getElementById(id)
  if (!element) return
  element.dispatchEvent(new CustomEvent(REVEAL, { bubbles: true }))
  // After the boxes and tabs have drawn themselves open.
  window.setTimeout(() => {
    element.scrollIntoView({ block: 'center' })
    element.focus()
  }, 50)
}

const KEY = 'ims.product-editor.box.'

const never = () => () => {}

function stored(id: string): string | null {
  try {
    return window.localStorage.getItem(KEY + id)
  } catch {
    // Storage that cannot be read leaves the default.
    return null
  }
}

export function useBoxState(id: string, defaultOpen: boolean): [boolean, (open: boolean) => void] {
  // What was left in this browser is read after the first render, which is the server's.
  const left = useSyncExternalStore(never, () => stored(id), () => null)
  const [chosen, setChosen] = useState<boolean | null>(null)
  const open = chosen ?? (left === 'open' ? true : left === 'closed' ? false : defaultOpen)
  const set = useCallback((next: boolean) => {
    setChosen(next)
    try {
      window.localStorage.setItem(KEY + id, next ? 'open' : 'closed')
    } catch {
      // Not remembered, then.
    }
  }, [id])
  return [open, set]
}

export function Box({ id, title, count, notes = [], defaultOpen = true, className = '', children }: {
  id: string
  title: string
  count?: number
  /** What the box holds that needs the person, said in the heading while it is closed. */
  notes?: readonly string[]
  defaultOpen?: boolean
  className?: string
  children: ReactNode
}) {
  const [open, setOpen] = useBoxState(id, defaultOpen)
  const box = useRef<HTMLElement>(null)
  useEffect(() => {
    const element = box.current
    if (!element) return
    const show = () => setOpen(true)
    element.addEventListener(REVEAL, show)
    return () => element.removeEventListener(REVEAL, show)
  }, [setOpen])
  const Chevron = open ? ChevronUp : ChevronDown
  return (
    <section ref={box} aria-labelledby={`box-${id}-title`} className={`rounded-lg border bg-card ${className}`}>
      <h2 className="text-sm font-semibold">
        <button type="button" id={`box-${id}-title`} aria-expanded={open} aria-controls={`box-${id}-content`} onClick={() => setOpen(!open)} className="flex min-h-11 w-full items-center gap-2 rounded-lg px-3 py-2 text-left">
          <span>{title}</span>
          {count === undefined ? null : <span className="rounded-full bg-muted px-2 text-xs font-normal">{count}</span>}
          {!open && notes.length > 0 ? <span className="min-w-0 rounded-md bg-warning-soft px-2 text-xs font-normal text-warning-ink">{notes.join(', ')}</span> : null}
          <Chevron aria-hidden="true" className="ml-auto h-4 w-4 shrink-0" />
        </button>
      </h2>
      <div id={`box-${id}-content`} hidden={!open} className="border-t p-3">
        {children}
      </div>
    </section>
  )
}
