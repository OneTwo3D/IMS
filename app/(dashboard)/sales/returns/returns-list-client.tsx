'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Columns3, Plus } from 'lucide-react'
import { caseDay, caseMoneyText } from '@/components/returns/format'
import { useTimeZone } from '@/components/providers/timezone-provider'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { MobileRecordCard, MobileRecordList, ResponsiveTableLayout } from '@/components/ui/mobile-records'
import { PaginationBar } from '@/components/ui/pagination-bar'
import { Select } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { ReturnCaseList, ReturnCaseListFilters, ReturnCaseListRow } from '@/lib/domain/returns/list'
import { returnCaseListQuery } from '@/lib/domain/returns/list-query'
import {
  KIND_LABELS, NEXT_STEP_WHO, OPEN_STAGES, SOURCE_LABELS, STAGE_LABELS, nextStepLine, stageLabel,
} from '@/lib/domain/returns/next-step'
import { useSavedColumns } from '@/lib/react/use-saved-columns'
import { parseColumnList, SAVED_COLUMNS_KEYS } from '@/lib/ui/saved-columns'
import { StatusBadge, ToneBadge } from '@/components/ui/status-badge'

const COLUMNS = [
  { key: 'number', label: 'RMA no.' },
  { key: 'kind', label: 'Kind' },
  { key: 'customer', label: 'Customer' },
  { key: 'order', label: 'Order' },
  { key: 'items', label: 'Items' },
  { key: 'stage', label: 'Stage' },
  { key: 'next', label: 'Next step (who)' },
  { key: 'amount', label: 'Amount' },
  { key: 'age', label: 'Age' },
  { key: 'due', label: 'Refund due' },
  { key: 'received', label: 'Received' },
] as const

type ColumnKey = (typeof COLUMNS)[number]['key']
const COLUMN_KEYS = COLUMNS.map((column) => column.key)
// Kind, age and received are one click away: with them the table does not fit a 1280 px window.
const DEFAULT_COLUMNS: ColumnKey[] = COLUMN_KEYS.filter((key) => key !== 'kind' && key !== 'age' && key !== 'received')

const amountText = (row: ReturnCaseListRow) => (row.amountKind === 'refunded' && row.amount === null ? 'Refunded, sum not recorded' : caseMoneyText(row.amount, row.currency))

type Props = {
  list: ReturnCaseList
  filters: ReturnCaseListFilters
  reasons: Array<{ id: string; name: string }>
  canOpen: boolean
  savedColumns: string | null
}

export function ReturnsListClient({ list, filters, reasons, canOpen, savedColumns }: Props) {
  const router = useRouter()
  const timeZone = useTimeZone()
  const href = (patch: Partial<ReturnCaseListFilters>) => `/sales/returns${returnCaseListQuery({ ...filters, page: 1, ...patch })}`
  const go = (patch: Partial<ReturnCaseListFilters>) => router.push(href(patch))

  const [search, setSearch] = useState(filters.q)
  const [sentSearch, setSentSearch] = useState(filters.q)
  // The address changed under us (Back, a link): show what it says. Typing is never overwritten.
  if (filters.q !== sentSearch) {
    setSentSearch(filters.q)
    setSearch(filters.q)
  }
  useEffect(() => {
    const q = search.trim()
    if (q === filters.q) return
    const timer = setTimeout(() => {
      setSentSearch(q)
      router.push(`/sales/returns${returnCaseListQuery({ ...filters, q, page: 1 })}`)
    }, 400)
    return () => clearTimeout(timer)
  }, [search, filters, router])

  const [storedColumns, saveColumns] = useSavedColumns(SAVED_COLUMNS_KEYS.returnCases, savedColumns)
  const visible = new Set(parseColumnList(storedColumns, COLUMN_KEYS, DEFAULT_COLUMNS))
  const [picker, setPicker] = useState<Set<ColumnKey> | null>(null)
  const shown = COLUMNS.filter((column) => column.key === 'number' || visible.has(column.key))

  const tabs = [
    { tab: 'open' as const, label: `Open ${list.counts.open}` },
    { tab: 'closed' as const, label: 'Closed' },
    { tab: 'all' as const, label: 'All' },
  ]
  const chip = (active: boolean) => buttonVariants({ variant: active ? 'default' : 'outline', size: 'sm' })

  const cell = (row: ReturnCaseListRow, key: ColumnKey) => {
    switch (key) {
      case 'number': return <Link href={`/sales/returns/${row.id}`} className="font-mono font-medium text-primary underline-offset-2 hover:underline">{row.number}</Link>
      case 'kind': return KIND_LABELS[row.kind]
      case 'customer': return row.customerName ?? '-'
      case 'order': return <Link href={`/sales/${row.orderId}`} className="font-mono underline-offset-2 hover:underline">{row.orderNumber}</Link>
      case 'items': return row.items || '-'
      case 'stage': return <StatusBadge domain="returnStage" status={row.stage} label={stageLabel(row.stage, row.outcome)} size="sm" />
      case 'next': return nextStepLine(row.nextStep)
      case 'amount': return amountText(row)
      case 'age': return `${row.ageDays} d`
      case 'due': return row.refundDueAt ? caseDay(row.refundDueAt, timeZone) : '-'
      case 'received': return caseDay(row.receivedAt, timeZone)
    }
  }
  const late = (row: ReturnCaseListRow) => row.lateReasons.length > 0 && (
    <ToneBadge tone="danger" size="sm" title={row.lateReasons.join('; ')}>Late</ToneBadge>
  )

  const filterSelect = (id: string, label: string, value: string, options: Array<[string, string]>, patch: (value: string) => Partial<ReturnCaseListFilters>) => (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-xs">{label}</Label>
      <Select id={id} value={value} onChange={(event) => go(patch(event.target.value))}>
        <option value="">All</option>
        {options.map(([key, text]) => <option key={key} value={key}>{text}</option>)}
      </Select>
    </div>
  )

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold">Returns (RMA)</h1>
        {canOpen && (
          <Link href="/sales/returns/new" className={buttonVariants({ size: 'sm' })}>
            <Plus aria-hidden="true" className="mr-1 h-4 w-4" />New case
          </Link>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <nav aria-label="Open or closed" className="flex gap-1">
          {tabs.map(({ tab, label }) => {
            const active = !filters.stage && !filters.late && filters.tab === tab
            return <Link key={tab} href={href({ tab, stage: null, late: false })} aria-current={active ? 'page' : undefined} className={chip(active)}>{label}</Link>
          })}
        </nav>
        <div className="w-full sm:ml-auto sm:w-72">
          <Input type="search" aria-label="Search RMA number, order, customer or SKU" placeholder="RMA no., order, customer, SKU" value={search} onChange={(event) => setSearch(event.target.value)} />
        </div>
      </div>

      <nav aria-label="Stages" className="flex flex-wrap gap-2">
        {OPEN_STAGES.map((stage) => (
          <Link key={stage} href={href({ tab: 'open', stage: filters.stage === stage ? null : stage, late: false })} aria-current={filters.stage === stage ? 'true' : undefined} className={chip(filters.stage === stage)}>
            {STAGE_LABELS[stage]} {list.counts.stages[stage]}
          </Link>
        ))}
        <Link href={href({ tab: 'open', late: !filters.late, stage: null })} aria-current={filters.late ? 'true' : undefined} className={chip(filters.late)}>
          Late {list.counts.late}
        </Link>
      </nav>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-7">
        {filterSelect('rma-stage', 'Stage', filters.stage ?? '', OPEN_STAGES.map((stage) => [stage, STAGE_LABELS[stage]]), (value) => ({ tab: 'open', stage: (value || null) as ReturnCaseListFilters['stage'], late: false }))}
        {filterSelect('rma-kind', 'Kind', filters.kind ?? '', Object.entries(KIND_LABELS), (value) => ({ kind: (value || null) as ReturnCaseListFilters['kind'] }))}
        {filterSelect('rma-source', 'Source', filters.source ?? '', Object.entries(SOURCE_LABELS), (value) => ({ source: (value || null) as ReturnCaseListFilters['source'] }))}
        {filterSelect('rma-reason', 'Reason', filters.reasonId ?? '', reasons.map((reason) => [reason.id, reason.name]), (value) => ({ reasonId: value || null }))}
        {filterSelect('rma-who', 'Next step by', filters.who ?? '', NEXT_STEP_WHO.map((who) => [who, who.charAt(0).toUpperCase() + who.slice(1)]), (value) => ({ who: (value || null) as ReturnCaseListFilters['who'] }))}
        <div className="space-y-1">
          <Label htmlFor="rma-from" className="text-xs">Received from</Label>
          <Input id="rma-from" type="date" value={filters.from ?? ''} onChange={(event) => go({ from: event.target.value || null })} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="rma-to" className="text-xs">Received to</Label>
          <Input id="rma-to" type="date" value={filters.to ?? ''} onChange={(event) => go({ to: event.target.value || null })} />
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 text-sm">
        <p className="text-muted-foreground">{list.total} {list.total === 1 ? 'case' : 'cases'}</p>
        <Button type="button" variant="outline" size="sm" className="hidden md:inline-flex" onClick={() => setPicker(new Set(visible))}>
          <Columns3 aria-hidden="true" className="mr-1 h-4 w-4" />Columns
        </Button>
      </div>

      {list.rows.length === 0 ? (
        <p className="rounded-lg border p-6 text-center text-muted-foreground">No return cases match.</p>
      ) : (
        <ResponsiveTableLayout
          mobile={(
            <MobileRecordList>
              {list.rows.map((row) => (
                <MobileRecordCard key={row.id} className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    {cell(row, 'number')}
                    <span className="flex gap-1">{late(row)}{cell(row, 'stage')}</span>
                  </div>
                  <p className="text-sm font-medium">{nextStepLine(row.nextStep)}</p>
                  <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
                    <span className="min-w-0 truncate">{row.customerName ?? '-'}</span>
                    <span>{amountText(row)}</span>
                  </div>
                </MobileRecordCard>
              ))}
            </MobileRecordList>
          )}
          desktop={(
            <div className="overflow-x-auto rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>{shown.map((column) => <TableHead key={column.key}>{column.label}</TableHead>)}</TableRow>
                </TableHeader>
                <TableBody>
                  {list.rows.map((row) => (
                    <TableRow key={row.id}>
                      {shown.map((column) => (
                        <TableCell key={column.key} className="align-top">
                          {column.key === 'number' ? <span className="flex items-center gap-2 whitespace-nowrap">{cell(row, column.key)}{late(row)}</span> : cell(row, column.key)}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        />
      )}

      <PaginationBar page={list.page} totalPages={list.totalPages} buildHref={(page) => href({ page })} />

      <Dialog open={picker !== null} onOpenChange={(open) => { if (!open) setPicker(null) }}>
        <DialogContent className="max-w-sm">
          <DialogHeader><DialogTitle>Visible Columns</DialogTitle></DialogHeader>
          <div className="grid grid-cols-2 gap-1 py-2">
            {COLUMNS.map((column) => (
              <label key={column.key} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted">
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5 accent-primary"
                  checked={column.key === 'number' || (picker?.has(column.key) ?? false)}
                  disabled={column.key === 'number'}
                  onChange={() => setPicker((previous) => {
                    const next = new Set(previous)
                    if (next.has(column.key)) next.delete(column.key); else next.add(column.key)
                    return next
                  })}
                />
                {column.label}
              </label>
            ))}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setPicker(null)}>Cancel</Button>
            <Button type="button" size="sm" onClick={() => { saveColumns(COLUMN_KEYS.filter((key) => key === 'number' || picker?.has(key))); setPicker(null) }}>Apply</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
