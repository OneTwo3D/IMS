'use client'

import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Search, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { SearchGroup } from '@/lib/shell/global-search'
import { buildPalette, enterAction, queuedEnterTarget } from '@/lib/shell/search-palette'
import { isSearchShortcut } from '@/lib/shell/search-shortcut'
import type { QuickEntry } from './nav-model'
import { autoRetryDelayMs, deriveSearchView, searchErrorView, settleFromResponse, type SearchSettled } from '@/lib/shell/search-view'
import { ORDER_LIST_MIN_SUBSTRING_LENGTH } from '@/lib/domain/lists/order-list-query'

// Same 3-character floor the order lists and the search API enforce.
const MIN_CHARS = ORDER_LIST_MIN_SUBSTRING_LENGTH

const LABEL = 'Search orders, products and customers, or go to a page'
const scrollIntoList = (node: HTMLElement | null) => node?.scrollIntoView({ block: 'nearest' })
const noSubscribe = () => () => {}
const isMac = () => /Mac|iPhone|iPad/.test(navigator.platform)

/**
 * Top-bar search (role=search; Ctrl/Cmd-K or "/" focuses it). A combobox over POST /api/shell/search (orders,
 * products, purchase orders, customers, suppliers) and over the menu's own "New" and "Go to" entries. Arrow keys move,
 * Enter opens (an exact barcode or number first, so a scanner can be used;
 * a "New" or "Go to" entry that is highlighted or named in full does not wait for the search), Escape closes and returns the focus.
 * Read-only navigation; nothing is changed from here. On a small screen (`compact:`) the field sits behind a search
 * button and opens over the top bar.
 */
export function GlobalSearch({ entries }: { entries: readonly QuickEntry[] }) {
  const router = useRouter()
  const inputRef = useRef<HTMLInputElement>(null)
  const boxRef = useRef<HTMLFormElement>(null)
  const listId = useId()
  const [query, setQuery] = useState('')
  const [settled, setSettled] = useState<SearchSettled | null>(null)
  const [open, setOpen] = useState(false)
  // Small screens only: the field is open over the top bar. It has no effect where CSS shows the field inline.
  const [expanded, setExpanded] = useState(false)
  const toggleRef = useRef<HTMLButtonElement>(null)
  // Where the focus was before it came to the search field, to give it back on Escape.
  const cameFrom = useRef<HTMLElement | null>(null)
  // Enter pressed before the answer arrived (a scanner types and sends Enter at once): open when it does.
  const enterFor = useRef<string | null>(null)
  const mac = useSyncExternalStore(noSubscribe, isMac, () => false)
  const [active, setActive] = useState(-1)
  // Bumped when the user edits the box after a failed answer, so the same query is fetched again (errors are never reused).
  const [attempt, setAttempt] = useState(0)

  const q = query.trim()
  // Results count only while they answer the query in the box; `loading` is derived, so it cannot stick.
  const { searchable, groups, loading, error } = deriveSearchView(q, MIN_CHARS, settled)
  const retryAfterSeconds = settled?.q === q ? settled.retryAfterSeconds : undefined
  const palette = useMemo(() => buildPalette(groups, entries, q), [groups, entries, q])
  const flat = useMemo(() => palette.flatMap((section) => section.options), [palette])

  useEffect(() => {
    if (!searchable) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const res = await fetch('/api/shell/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ q }),
          signal: controller.signal,
          cache: 'no-store',
        })
        // A 429 or server error is an error state, not "no results"; it is refetched on the next edit, never reused.
        const data = res.ok ? ((await res.json()) as { groups: SearchGroup[] }) : null
        if (controller.signal.aborted) return
        const answer = settleFromResponse(q, res.status, data ? data.groups : null, res.headers.get('Retry-After'))
        setSettled(answer)
        setActive(-1)
        const pressed = enterFor.current === q
        enterFor.current = null
        const href = pressed ? queuedEnterTarget(answer, entries, q) : null
        if (href) go(href)
      } catch (err) {
        if (controller.signal.aborted || (err as Error).name === 'AbortError') return
        // The Enter belonged to the request that failed: a later "Try again" must not open a result by itself.
        enterFor.current = null
        setSettled({ q, groups: [], error: 'failed' })
      }
    }, 250)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
    // `go` and `entries` are stable for the life of a query; refetching for them would repeat the search.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, searchable, attempt])

  // A rate-limited answer retries itself once its Retry-After has passed (at most MAX_AUTO_RETRIES per query, so it never polls forever).
  // `settled` is a dependency: every new busy answer is a new object, so the next retry is scheduled even when Retry-After is unchanged.
  const autoRetries = useRef({ q: '', n: 0 })
  useEffect(() => {
    if (error !== 'busy') return
    if (autoRetries.current.q !== q) autoRetries.current = { q, n: 0 }
    const delay = autoRetryDelayMs(autoRetries.current.n, retryAfterSeconds)
    if (delay === null) return
    const timer = setTimeout(() => {
      autoRetries.current.n += 1
      setAttempt((n) => n + 1)
    }, delay)
    return () => clearTimeout(timer)
  }, [error, q, retryAfterSeconds, settled])

  // Opens the field on a small screen (the search button is only rendered visible there) and focuses it.
  function focusSearch() {
    // flushSync: a hidden field cannot take focus, and a phone only raises the keyboard for focus inside the tap.
    if (toggleRef.current?.getClientRects().length) flushSync(() => setExpanded(true))
    inputRef.current?.focus()
    inputRef.current?.select()
    setOpen(true)
  }

  // Closes the list (and the field on a small screen) and gives the focus back to where it came from.
  function dismiss() {
    enterFor.current = null
    setOpen(false)
    const compact = Boolean(toggleRef.current?.getClientRects().length)
    flushSync(() => setExpanded(false))
    const previous = cameFrom.current
    cameFrom.current = null
    if (previous && previous.isConnected && previous.getClientRects().length) previous.focus()
    else if (compact) toggleRef.current?.focus()
  }

  // Ctrl/Cmd-K, and "/" when the user is not typing somewhere (lib/shell/search-shortcut.ts).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const t = e.target instanceof HTMLElement ? e.target : null
      const shortcut = isSearchShortcut(e, {
        tag: t?.tagName ?? '',
        editor: Boolean(t?.isContentEditable || t?.closest('.cm-editor, .monaco-editor, [data-own-ctrl-k]')),
        dialogOpen: Boolean(document.querySelector('[role="dialog"], [role="alertdialog"]')),
        mac: isMac(),
      })
      if (!shortcut) return
      e.preventDefault()
      focusSearch()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    function onDown(e: MouseEvent) {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) {
        setOpen(false)
        setExpanded(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [])

  function go(href: string) {
    enterFor.current = null
    cameFrom.current = null
    setOpen(false)
    setExpanded(false)
    setQuery('')
    setSettled(null)
    setActive(-1)
    inputRef.current?.blur()
    router.push(href)
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setOpen(true)
      setActive((i) => (flat.length ? (i + 1) % flat.length : -1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((i) => (flat.length ? (i <= 0 ? flat.length - 1 : i - 1) : -1))
    } else if (e.key === 'Escape') {
      e.preventDefault()
      dismiss()
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const action = enterAction({ selected: flat[active], query: q, entries, palette, loading, error })
      if (action.type === 'open') go(action.href)
      else if (action.type === 'wait') enterFor.current = q
      else if (action.type === 'retry') setAttempt((n) => n + 1)
    }
  }

  const panelOpen = open && (q.length > 0 || palette.length > 0)
  const showPanel = panelOpen && flat.length > 0
  const empty = searchable && !loading && !error && palette.length === 0
  const errorView = error ? searchErrorView(error) : null
  const errorText = errorView?.text ?? ''
  // Index of each section's first option within the flat list (for aria-activedescendant).
  const offsets = palette.map((_, si) => palette.slice(0, si).reduce((n, section) => n + section.options.length, 0))
  const results = flat.filter((option) => !option.more).length
  const announce = !panelOpen || loading
    ? ''
    : errorText || (results ? `${results} ${results === 1 ? 'result' : 'results'}` : 'No results')

  return (
    <>
      <Button
        ref={toggleRef}
        type="button"
        variant="ghost"
        size="icon"
        onClick={focusSearch}
        aria-label="Open search"
        aria-keyshortcuts="Control+K Meta+K"
        aria-expanded={expanded}
        aria-controls={`${listId}-search`}
        className="hidden size-9 compact:order-3 compact:inline-flex"
      >
        <Search aria-hidden="true" className="size-5" />
      </Button>
      <form
        ref={boxRef}
        id={`${listId}-search`}
        role="search"
        aria-label="Global"
        onSubmit={(e) => e.preventDefault()}
        // Tabbing out of the opened field closes it, so it does not sit over the control that now has focus.
        onBlur={(e) => {
          if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) {
            enterFor.current = null
            setOpen(false)
            setExpanded(false)
          }
        }}
        className={cn(
          'relative min-w-0 flex-1 basis-48 max-w-xl max-md:order-last max-md:basis-full max-md:max-w-none',
          'compact:absolute compact:inset-x-0 compact:top-0 compact:z-40 compact:max-w-none compact:items-center compact:gap-1 compact:border-b compact:bg-card compact:px-3 compact:py-2',
          expanded ? 'compact:flex' : 'compact:hidden',
        )}
      >
        <div className="relative compact:min-w-0 compact:flex-1">
          <label htmlFor={`${listId}-input`} className="sr-only">
            {LABEL}
          </label>
          <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 size-[18px] -translate-y-1/2 text-muted-foreground" />
          <input
            ref={inputRef}
            id={`${listId}-input`}
            type="search"
            role="combobox"
            aria-expanded={showPanel}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={showPanel && active >= 0 ? `${listId}-opt-${active}` : undefined}
            aria-keyshortcuts="Control+K Meta+K /"
            autoComplete="off"
            placeholder="Search or go to…"
            maxLength={80}
            onClick={() => setOpen(true)}
            value={query}
            onChange={(e) => {
              enterFor.current = null
              setQuery(e.target.value)
              if (error) setAttempt((n) => n + 1)
              setActive(-1)
              setOpen(true)
            }}
            // Expanded too: if the screen becomes small while typing (rotation, zoom, keyboard), the field must stay.
            onFocus={(e) => {
              const from = e.relatedTarget
              if (from instanceof HTMLElement && !boxRef.current?.contains(from)) cameFrom.current = from
              setOpen(true)
              setExpanded(true)
            }}
            onKeyDown={onKeyDown}
            className="min-h-11 w-full rounded-lg border-2 border-input bg-card pl-10 pr-20 text-base text-foreground placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
          />
          <kbd
            aria-hidden="true"
            className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 rounded-md border bg-muted px-2 py-0.5 text-sm font-semibold text-muted-foreground max-md:hidden"
          >
            {mac ? '⌘K' : 'Ctrl K'}
          </kbd>
        </div>
        <Button type="button" variant="ghost" size="icon" onClick={dismiss} onKeyDown={(e) => { if (e.key === 'Escape') dismiss() }} aria-label="Close search" className="hidden size-9 compact:inline-flex">
          <X aria-hidden="true" className="size-5" />
        </Button>
        <div role="status" aria-live="polite" className="sr-only">
          {announce}
        </div>
        <div
          hidden={!panelOpen}
          className="absolute left-0 right-0 top-full z-50 mt-2 max-h-[70vh] overflow-y-auto rounded-xl border bg-popover p-2 text-popover-foreground shadow-lg"
        >
          {!searchable && q.length > 0 && <p className="px-3 py-2 text-muted-foreground">Type at least {MIN_CHARS} characters to search records.</p>}
          {searchable && loading && groups.length === 0 && <p className="px-3 py-2 text-muted-foreground">Searching…</p>}
          {searchable && error && (
            <div className={`flex flex-wrap items-center gap-3 rounded-lg px-3 py-2 font-semibold ${errorView?.tone === 'warning' ? 'bg-warning-soft text-warning-ink' : 'text-destructive'}`}>
              <p>{errorText}</p>
              {errorView?.signIn && (
                <Link href="/login" className="min-h-11 inline-flex items-center rounded-lg border-2 border-current px-3 text-sm font-semibold">
                  Sign in
                </Link>
              )}
              {errorView?.canRetry && (
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setAttempt((n) => n + 1)}
                  className="min-h-11 rounded-lg border-2 border-current px-3 text-sm font-semibold"
                >
                  Try again
                </button>
              )}
            </div>
          )}
          {empty && <p className="px-3 py-2 text-muted-foreground">Nothing matches “{q}”.</p>}
          <div id={listId} role="listbox" aria-label="Search results" hidden={flat.length === 0}>
            {palette.map((section, si) => (
              <div key={section.key} role="group" aria-label={section.title}>
                <p aria-hidden="true" className="px-3 pb-1 pt-2 text-sm font-bold text-muted-foreground">
                  {section.title}
                </p>
                {section.options.map((option, oi) => {
                  const i = offsets[si] + oi
                  return (
                    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus -- combobox pattern: focus stays in the input (aria-activedescendant) and the keys are handled there
                    <div
                      key={option.id}
                      id={`${listId}-opt-${i}`}
                      role="option"
                      aria-selected={active === i}
                      ref={active === i ? scrollIntoList : undefined}
                      onMouseEnter={() => setActive(i)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => go(option.href)}
                      className={cn(
                        'flex min-h-11 cursor-pointer flex-col justify-center rounded-lg px-3 py-1.5',
                        active === i && 'bg-primary-tint text-primary-tint-foreground',
                      )}
                    >
                      <span className={cn('min-w-0 break-words', option.more ? 'text-sm font-semibold underline underline-offset-2' : 'font-semibold')}>{option.label}</span>
                      {option.detail && <span className={cn('min-w-0 break-words text-sm', active !== i && 'text-muted-foreground')}>{option.detail}</span>}
                    </div>
                  )
                })}
              </div>
            ))}
          </div>
        </div>
      </form>
    </>
  )
}
