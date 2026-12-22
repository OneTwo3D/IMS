'use client'

import { useEffect, useState } from 'react'
import { searchPickerProducts, type PickerProduct, type PickerSearchResult } from '@/app/actions/product-picker'
import type { StockLevelMap } from '@/lib/domain/inventory/stock-level-map'
import type { ProductPickerProfile } from '@/lib/products/picker-search'

/** How long the typing has to pause before a search is sent. */
export const PICKER_SEARCH_DEBOUNCE_MS = 250

export type ProductPickerSearch = {
  /** The matches for the CURRENT query; empty while the query is blank or its search has not come back yet. */
  results: PickerProduct[]
  /** True from the first keystroke until the search for the current query has answered: the "no results" text waits for it. */
  searching: boolean
  /** Stock per warehouse: what the page loaded for the document's lines plus every product a search has returned so far. */
  stockLevels: StockLevelMap
  /** Weighted-average cost per product, merged the same way; null when the page reported that the role may not see unit costs. */
  avgCogs: Record<string, number> | null
}

type Settled = { query: string; excluded: string; result: PickerSearchResult | null }

/**
 * Debounced server-side product search for a picker. The search runs on the server (SKU, name, barcode, MPN, the profile's
 * own type and status rules, a short capped list), so no page has to load the catalogue. Stock and cost for the matches
 * arrive with them and are kept, so a product added to a line still shows its figures after the search box is cleared.
 */
export function useProductPickerSearch(
  profile: ProductPickerProfile,
  query: string,
  initial: { stockLevels?: StockLevelMap; avgCogs?: Record<string, number> | null; limit?: number; excludeIds?: string[] } = {},
): ProductPickerSearch {
  const trimmed = query.trim()
  const [settled, setSettled] = useState<Settled>({ query: '', excluded: '', result: null })
  const [seenStock, setSeenStock] = useState<StockLevelMap>({})
  const [seenCogs, setSeenCogs] = useState<Record<string, number>>({})
  const limit = initial.limit
  // A string, so a caller may build the array on every render without restarting the debounce.
  const excluded = (initial.excludeIds ?? []).join(',')

  useEffect(() => {
    if (!trimmed) return
    let cancelled = false
    const timer = setTimeout(() => {
      searchPickerProducts({ query: trimmed, profile, limit, excludeIds: excluded ? excluded.split(',') : [] })
        .then((result) => {
          if (cancelled) return
          setSettled({ query: trimmed, excluded, result })
          setSeenStock((prev) => ({ ...prev, ...result.stockLevels }))
          if (result.avgCogs) setSeenCogs((prev) => ({ ...prev, ...result.avgCogs }))
        })
        .catch(() => { if (!cancelled) setSettled({ query: trimmed, excluded, result: { products: [], stockLevels: {}, avgCogs: null } }) })
    }, PICKER_SEARCH_DEBOUNCE_MS)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [trimmed, profile, limit, excluded])

  const answered = trimmed !== '' && settled.query === trimmed
  // The last answer stays on screen while a changed exclusion is searched again, without the products chosen since.
  const excludedNow = new Set(excluded.split(','))
  return {
    results: answered ? (settled.result?.products ?? []).filter((product) => !excludedNow.has(product.id)) : [],
    searching: trimmed !== '' && (!answered || settled.excluded !== excluded),
    stockLevels: { ...initial.stockLevels, ...seenStock },
    // A page that read the costs and found the role may not see them passes null: the figure stays hidden whatever a search returns.
    avgCogs: initial.avgCogs ? { ...initial.avgCogs, ...seenCogs } : null,
  }
}
