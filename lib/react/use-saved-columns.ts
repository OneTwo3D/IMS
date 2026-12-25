'use client'

import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { savedColumnsCookieName, type SavedColumnsKey } from '@/lib/ui/saved-columns'

// The one way a table reads and saves its column choice. Never read the choice in a useState initialiser: the server
// has no localStorage, so its markup differs from the browser's and React raises a hydration error.
// The server render and hydration use `serverValue` (the cookie the page read); after that the browser's own copy wins.

const listeners = new Set<() => void>()
/** Choices localStorage refused to take (blocked or full), so the picker still works for this visit. */
const unsaved = new Map<SavedColumnsKey, string>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function readCookie(key: SavedColumnsKey): string | null {
  if (typeof document === 'undefined' || typeof document.cookie !== 'string') return null
  const prefix = `${savedColumnsCookieName(key)}=`
  const hit = document.cookie.split('; ').find((part) => part.startsWith(prefix))
  if (!hit) return null
  try { return decodeURIComponent(hit.slice(prefix.length)) } catch { return null }
}

function writeCookie(key: SavedColumnsKey, value: string): void {
  if (typeof document === 'undefined') return
  document.cookie = `${savedColumnsCookieName(key)}=${encodeURIComponent(value)}; Path=/; Max-Age=31536000; SameSite=Lax`
}

function readSaved(key: SavedColumnsKey): string | null {
  const pending = unsaved.get(key)
  if (pending !== undefined) return pending
  try {
    const stored = localStorage.getItem(key)
    if (stored !== null) return stored
  } catch { /* storage unavailable */ }
  return readCookie(key)
}

/** The stored choice (raw JSON, or null when none) and a function that saves a new one. */
export function useSavedColumns(key: SavedColumnsKey, serverValue: string | null): [string | null, (choice: unknown) => void] {
  const stored = useSyncExternalStore(subscribe, () => readSaved(key), () => serverValue)

  // A choice saved before there was a cookie: copy it across, so the next page load renders it from the server.
  useEffect(() => {
    const current = readSaved(key)
    if (current !== null && readCookie(key) !== current) writeCookie(key, current)
  }, [key, stored])

  const save = useCallback((choice: unknown) => {
    const value = JSON.stringify(choice)
    try {
      localStorage.setItem(key, value)
      unsaved.delete(key)
    } catch {
      unsaved.set(key, value)
    }
    writeCookie(key, value)
    for (const listener of listeners) listener()
  }, [key])

  return [stored, save]
}
