import type { SearchGroup } from '@/lib/shell/global-search'
import type { QuickEntry } from '@/components/layout/nav-model'

/** One block of the search box's list: record results from the server, or the local "New" and "Go to" entries. */
export type PaletteSection = { key: string; title: string; options: PaletteOption[] }
export type PaletteOption = { id: string; label: string; detail: string; href: string; exact?: boolean; more?: boolean }

const MAX_LOCAL = 5

/** Every word typed must appear in the entry's label or menu section ("go to" and "new" are words of it). */
export function matchEntries(entries: readonly QuickEntry[], query: string): QuickEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  return entries.filter((entry) => {
    const text = `${entry.kind === 'page' ? 'go to' : ''} ${entry.section} ${entry.label}`.toLowerCase()
    return words.every((word) => text.includes(word))
  })
}

/** Records first, each with its "See all" line, then the "New" actions, then the pages. An empty box shows the actions. */
export function buildPalette(groups: readonly SearchGroup[], entries: readonly QuickEntry[], query: string): PaletteSection[] {
  const matching = matchEntries(entries, query)
  const local = (kind: QuickEntry['kind'], title: string, limit: number): PaletteSection => ({
    key: kind,
    title,
    options: matching.filter((e) => e.kind === kind).slice(0, limit).map((e) => ({ id: e.href, label: e.label, detail: e.section, href: e.href })),
  })
  return [
    ...groups.map((g) => ({
      key: g.key,
      title: g.title,
      options: [...g.hits, { id: 'more', label: `See all in ${g.title}`, detail: '', href: g.moreHref, more: true }],
    })),
    local('new', 'New', MAX_LOCAL),
    ...(query.trim() ? [local('page', 'Go to', MAX_LOCAL)] : []),
  ].filter((section) => section.options.length > 0)
}

/**
 * Where Enter goes when no option is highlighted: the exact record; else the first group's full list; else, when there
 * are no records, the first "New" or "Go to" entry. Null when there is nothing typed or nothing to open.
 */
export function enterTarget(palette: readonly PaletteSection[], query: string): string | null {
  if (!query.trim()) return null
  const first = palette[0]?.options[0]
  if (!first) return null
  if (first.exact) return first.href
  return palette[0].options.find((o) => o.more)?.href ?? first.href
}
