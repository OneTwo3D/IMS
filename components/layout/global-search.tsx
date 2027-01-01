'use client'

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Search, X } from 'lucide-react'
import { mayLeave } from '@/lib/navigation/leave-guard'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { SearchGroup } from '@/lib/shell/global-search'
import { autoRetryDelayMs, deriveSearchView, searchErrorView, settleFromResponse, type SearchSettled } from '@/lib/shell/search-view'
import { ORDER_LIST_MIN_SUBSTRING_LENGTH } from '@/lib/domain/lists/order-list-query'

// Same 3-character floor the order lists and the search API enforce.
const MIN_CHARS = ORDER_LIST_MIN_SUBSTRING_LENGTH

/**
 * Top-bar search (role=search, "/" focuses it). A combobox over /api/shell/search: orders, products, customers and
 * purchase orders by number, SKU, name or e-mail. Arrow keys move through results, Enter opens one (or the first
 * group's full list when none is highlighted), Escape closes. Read-only navigation; nothing is changed from here.
 * On a small screen (`compact:`) the field sits behind a search button and opens over the top bar.
 */
export function GlobalSearch() {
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
  const [active, setActive] = useState(-1)
  // Bumped when the user edits the box after a failed answer, so the same query is fetched again (errors are never reused).
  const [attempt, setAttempt] = useState(0)

  const q = query.trim()
  // Results count only while they answer the query in the box; `loading` is derived, so it cannot stick.
  const { searchable, groups, loading, error } = deriveSearchView(q, MIN_CHARS, settled)
  const retryAfterSeconds = settled?.q === q ? settled.retryAfterSeconds : undefined
  const flat = useMemo(() => groups.flatMap((g) => g.hits), [groups])

  useEffect(() => {
    if (!searchable) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/shell/search?q=${encodeURIComponent(q)}`, { signal: controller.signal, cache: 'no-store' })
        // A 429 or server error is an error state, not "no results"; it is refetched on the next edit, never reused.
        const data = res.ok ? ((await res.json()) as { groups: SearchGroup[] }) : null
        if (controller.signal.aborted) return
        setSettled(settleFromResponse(q, res.status, data ? data.groups : null, res.headers.get('Retry-After')))
        setActive(-1)
      } catch (err) {
        if ((err as Error).name !== 'AbortError') setSettled({ q, groups: [], error: 'failed' })
      }
    }, 250)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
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
    setOpen(true)
  }

  function collapse() {
    setOpen(false)
    flushSync(() => setExpanded(false))
    toggleRef.current?.focus()
  }

  // "/" focuses the search unless the user is typing somewhere.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return
      const t = e.target as HTMLElement | null
      const tag = t?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t?.isContentEditable) return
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
    // A page with something unsaved asks first; staying leaves the search as it is.
    if (!mayLeave()) return
    setOpen(false)
    setExpanded(false)
    setQuery('')
    setSettled(null)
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
      if (expanded && !panelOpen && toggleRef.current?.getClientRects().length) {
        e.preventDefault()
        collapse()
      } else if (open) {
        e.preventDefault()
        setOpen(false)
      }
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (!searchable) return
      if (error) {
        if (searchErrorView(error).canRetry) setAttempt((n) => n + 1)
        return
      }
      if (active >= 0 && flat[active]) go(flat[active].href)
      else if (groups[0]) go(groups[0].moreHref)
    }
  }

  const panelOpen = open && q.length > 0
  const showPanel = panelOpen && searchable && groups.length > 0
  const empty = searchable && !loading && !error && groups.length === 0
  const errorView = error ? searchErrorView(error) : null
  const errorText = errorView?.text ?? ''
  // Index of each group's first option within the flat list (for aria-activedescendant).
  const offsets = groups.map((_, gi) => groups.slice(0, gi).reduce((n, g) => n + g.hits.length, 0))

  return (
    <>
      <Button
        ref={toggleRef}
        type="button"
        variant="ghost"
        size="icon"
        onClick={focusSearch}
        aria-label="Open search"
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
          if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setExpanded(false)
        }}
        className={cn(
          'relative min-w-0 flex-1 basis-48 max-w-xl max-md:order-last max-md:basis-full max-md:max-w-none',
          'compact:absolute compact:inset-x-0 compact:top-0 compact:z-40 compact:max-w-none compact:items-center compact:gap-1 compact:border-b compact:bg-card compact:px-3 compact:py-2',
          expanded ? 'compact:flex' : 'compact:hidden',
        )}
      >
        <div className="relative compact:min-w-0 compact:flex-1">
          <label htmlFor={`${listId}-input`} className="sr-only">
            Search orders, products and customers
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
            aria-keyshortcuts="/"
            autoComplete="off"
            placeholder="Search orders, products, customers…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              if (error) setAttempt((n) => n + 1)
              setActive(-1)
              setOpen(true)
            }}
            // Expanded too: if the screen becomes small while typing (rotation, zoom, keyboard), the field must stay.
            onFocus={() => {
              setOpen(true)
              setExpanded(true)
            }}
            onKeyDown={onKeyDown}
            className="min-h-11 w-full rounded-lg border-2 border-input bg-card pl-10 pr-12 text-base text-foreground placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
          />
          <kbd
            aria-hidden="true"
            className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 rounded-md border bg-muted px-2 py-0.5 text-sm font-semibold text-muted-foreground max-md:hidden"
          >
            /
          </kbd>
        </div>
        <Button type="button" variant="ghost" size="icon" onClick={collapse} onKeyDown={(e) => { if (e.key === 'Escape') collapse() }} aria-label="Close search" className="hidden size-9 compact:inline-flex">
          <X aria-hidden="true" className="size-5" />
        </Button>
        <div role="status" aria-live="polite" className="sr-only">
          {searchable && !loading ? (error ? errorText : flat.length ? `${flat.length} results` : 'No results') : ''}
        </div>
        <div
          hidden={!panelOpen}
          className="absolute left-0 right-0 top-full z-50 mt-2 max-h-[70vh] overflow-y-auto rounded-xl border bg-popover p-2 text-popover-foreground shadow-lg"
        >
          {!searchable && <p className="px-3 py-2 text-muted-foreground">Type at least {MIN_CHARS} characters to search.</p>}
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
          {empty && <p className="px-3 py-2 text-muted-foreground">No orders, products or customers match “{q}”.</p>}
          <div id={listId} role="listbox" aria-label="Search results" hidden={groups.length === 0 || !searchable}>
            {groups.map((group, gi) => (
              <div key={group.key} role="group" aria-label={group.title}>
                <p aria-hidden="true" className="px-3 pb-1 pt-2 text-sm font-bold text-muted-foreground">
                  {group.title}
                </p>
                {group.hits.map((hit, hi) => {
                  const i = offsets[gi] + hi
                  return (
                    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus -- combobox pattern: focus stays in the input (aria-activedescendant) and the keys are handled there
                    <div
                      key={hit.id}
                      id={`${listId}-opt-${i}`}
                      role="option"
                      aria-selected={active === i}
                      onMouseEnter={() => setActive(i)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => go(hit.href)}
                      className={`flex cursor-pointer items-baseline gap-3 rounded-lg px-3 py-2 ${active === i ? 'bg-primary-tint text-primary-tint-foreground' : ''}`}
                    >
                      <span className="min-w-0 break-words font-semibold">{hit.label}</span>
                      {hit.detail && <span className="truncate text-sm text-muted-foreground">{hit.detail}</span>}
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
