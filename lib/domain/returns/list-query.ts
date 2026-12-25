/** The list's filters as the page address carries them. Import-free of the database, so the list page's client can use it. */
import type { ReturnCaseKind, ReturnCaseSource, ReturnCaseStage } from '@/app/generated/prisma/client'
import { KIND_LABELS, NEXT_STEP_WHO, OPEN_STAGES, SOURCE_LABELS, type NextStepWho } from '@/lib/domain/returns/next-step'

export type ReturnCaseListFilters = {
  tab: 'open' | 'closed' | 'all'
  /** A stage count button, or Late. They are exclusive and both mean open cases. */
  stage: ReturnCaseStage | null
  late: boolean
  kind: ReturnCaseKind | null
  source: ReturnCaseSource | null
  reasonId: string | null
  who: NextStepWho | null
  /** Days the case was received, YYYY-MM-DD, both inclusive. */
  from: string | null
  to: string | null
  q: string
  page: number
}

const DAY = /^\d{4}-\d{2}-\d{2}$/
const isDay = (value: string): boolean => DAY.test(value) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value

/** The filters as the page address carries them. Anything unreadable is left out. */
export function parseReturnCaseFilters(params: Readonly<Record<string, string | string[] | undefined>>): ReturnCaseListFilters {
  const one = (key: string) => {
    const value = params[key]
    return (Array.isArray(value) ? value[0] : value)?.trim() ?? ''
  }
  const oneOf = <T extends string>(key: string, allowed: readonly T[]): T | null => (allowed.includes(one(key) as T) ? (one(key) as T) : null)
  const day = (key: string) => {
    const value = one(key)
    return DAY.test(value) && !Number.isNaN(Date.parse(value)) && isDay(value) ? value : null
  }
  const late = one('late') === '1'
  const page = Number(one('page'))
  return {
    tab: oneOf('tab', ['open', 'closed', 'all']) ?? 'open',
    stage: late ? null : oneOf('stage', OPEN_STAGES),
    late,
    kind: oneOf('kind', Object.keys(KIND_LABELS) as ReturnCaseKind[]),
    source: oneOf('source', Object.keys(SOURCE_LABELS) as ReturnCaseSource[]),
    reasonId: one('reason') || null,
    who: oneOf('by', NEXT_STEP_WHO),
    from: day('from'),
    to: day('to'),
    q: one('q').slice(0, 100),
    page: Number.isSafeInteger(page) && page > 0 && page < 1_000_000 ? page : 1,
  }
}

export function returnCaseListQuery(filters: ReturnCaseListFilters): string {
  const query = new URLSearchParams()
  if (filters.tab !== 'open') query.set('tab', filters.tab)
  if (filters.stage) query.set('stage', filters.stage)
  if (filters.late) query.set('late', '1')
  if (filters.kind) query.set('kind', filters.kind)
  if (filters.source) query.set('source', filters.source)
  if (filters.reasonId) query.set('reason', filters.reasonId)
  if (filters.who) query.set('by', filters.who)
  if (filters.from) query.set('from', filters.from)
  if (filters.to) query.set('to', filters.to)
  if (filters.q) query.set('q', filters.q)
  if (filters.page > 1) query.set('page', String(filters.page))
  const text = query.toString()
  return text ? `?${text}` : ''
}
