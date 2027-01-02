/** Narrowing the sync exception inbox by section, connector and text. Pure and presentation only: it hides loaded rows and changes nothing. */
import { exceptionSection, EXCEPTION_SECTIONS, type ExceptionSectionId } from './exception-sections'

export type InboxFilters = { type: ExceptionSectionId | ''; connector: string; q: string }

export function parseInboxFilters(params: { type?: string | string[]; connector?: string | string[]; q?: string | string[] }): InboxFilters {
  const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value)?.trim() ?? ''
  const type = one(params.type)
  return {
    type: EXCEPTION_SECTIONS.some((section) => section.id === type) ? (type as ExceptionSectionId) : '',
    connector: one(params.connector),
    q: one(params.q).slice(0, 100),
  }
}

export function inboxFiltersActive(filters: InboxFilters): boolean {
  return Boolean(filters.type || filters.connector || filters.q)
}

export function sectionTypeShown(filters: InboxFilters, id: ExceptionSectionId): boolean {
  return !filters.type || filters.type === id
}

function textOf(value: unknown, out: string[]): void {
  if (typeof value === 'string' || typeof value === 'number') out.push(String(value))
  else if (Array.isArray(value)) value.forEach((item) => textOf(item, out))
  else if (value && typeof value === 'object') Object.values(value).forEach((item) => textOf(item, out))
}

/** The connectors one row belongs to: its own, else the one its section is always about. */
export function rowConnectors(section: ExceptionSectionId, row: object): string[] {
  const { connector, chartConnector, activeConnector } = row as Record<string, unknown>
  const own = [connector, chartConnector, activeConnector].filter((value): value is string => typeof value === 'string' && value !== '')
  if (own.length > 0) return own
  const fixed = exceptionSection(section).connector
  return fixed ? [fixed] : []
}

/** The rows of one section that match the filters. `extraText` adds what the screen shows but the row does not hold (a resolved order number). */
export function filterSectionRows<T extends object>(
  section: ExceptionSectionId,
  rows: T[],
  filters: InboxFilters,
  extraText?: (row: T) => string | null | undefined,
): T[] {
  if (!sectionTypeShown(filters, section)) return []
  const needle = filters.q.toLocaleLowerCase('en-GB')
  return rows.filter((row) => {
    if (filters.connector && !rowConnectors(section, row).includes(filters.connector)) return false
    if (!needle) return true
    const text: string[] = []
    textOf(row, text)
    const extra = extraText?.(row)
    if (extra) text.push(extra)
    return text.join('\n').toLocaleLowerCase('en-GB').includes(needle)
  })
}
