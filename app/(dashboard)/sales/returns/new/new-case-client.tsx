'use client'

import { useEffect, useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { openReturnCaseAction, searchOrdersForReturn } from '@/app/actions/return-cases'
import { useTimeZone } from '@/components/providers/timezone-provider'
import { AmountsEditor, amountsToSend, type AmountDraft } from '@/components/returns/amounts-editor'
import { caseDay } from '@/components/returns/format'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import type { NewCaseOrder, ReturnOrderHit } from '@/lib/domain/returns/new-case'
import { KIND_LABELS, STAGE_LABELS } from '@/lib/domain/returns/next-step'

type Kind = 'RETURN' | 'WITHDRAWAL' | 'REFUND_ONLY'

export function NewCaseClient({ order, missing }: { order: NewCaseOrder | null; missing: boolean }) {
  return (
    <div className="space-y-4">
      <p><Link href="/sales/returns" className="text-sm underline-offset-2 hover:underline">Back to Returns (RMA)</Link></p>
      <h1 className="text-2xl font-semibold">New return case</h1>
      {missing && <p role="alert" className="text-sm text-destructive">That order was not found, or it is a quote: a return needs an order.</p>}
      {order ? <CaseForm order={order} /> : <OrderSearch />}
    </div>
  )
}

function OrderSearch() {
  const timeZone = useTimeZone()
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<{ query: string; hits: ReturnOrderHit[] } | null>(null)

  useEffect(() => {
    const q = query.trim()
    if (q.length < 2) return
    let stale = false
    const timer = setTimeout(async () => {
      const hits = await searchOrdersForReturn(q)
      if (!stale) setFound({ query: q, hits })
    }, 300)
    return () => { stale = true; clearTimeout(timer) }
  }, [query])

  const hits = found && found.query === query.trim() ? found.hits : null
  return (
    <div className="max-w-xl space-y-2">
      <Label htmlFor="order-search">Choose the order</Label>
      <Input id="order-search" type="search" placeholder="Order number, customer name or e-mail" value={query} onChange={(event) => setQuery(event.target.value)} />
      {hits?.length === 0 && <p className="text-sm text-muted-foreground">No order found.</p>}
      <ul className="divide-y">
        {hits?.map((hit) => (
          <li key={hit.id}>
            <Link href={`/sales/returns/new?order=${hit.id}`} className="flex flex-wrap justify-between gap-2 px-2 py-2 text-sm hover:bg-muted">
              <span className="font-mono">{hit.number}</span>
              <span className="min-w-0 truncate">{hit.customerName ?? '-'}</span>
              <span className="text-muted-foreground">{caseDay(hit.createdAt, timeZone)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  )
}

function CaseForm({ order }: { order: NewCaseOrder }) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  // One key for this form: a repeated click or a retry opens one case.
  const [requestKey] = useState(() => crypto.randomUUID())
  const [kind, setKind] = useState<Kind>('RETURN')
  const [picked, setPicked] = useState<Record<string, { qty: string; reasonId: string }>>({})
  const [amounts, setAmounts] = useState<AmountDraft[]>([])
  const [customerNote, setCustomerNote] = useState('')
  const [staffNote, setStaffNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const set = (id: string, patch: Partial<{ qty: string; reasonId: string }>) => setPicked((previous) => ({ ...previous, [id]: { ...{ qty: '', reasonId: '' }, ...previous[id], ...patch } }))

  const save = () => {
    setError(null)
    const lines = kind === 'REFUND_ONLY' ? [] : order.lines.flatMap((line) => {
      const typed = picked[line.salesOrderLineId]
      return typed && typed.qty.trim() !== '' && typed.qty.trim() !== '0'
        ? [{ salesOrderLineId: line.salesOrderLineId, qty: typed.qty.trim(), reasonId: typed.reasonId || null }]
        : []
    })
    startTransition(async () => {
      try {
        const result = await openReturnCaseAction({ orderId: order.id, kind, requestKey, lines, amounts: amountsToSend(amounts), customerNote, staffNote })
        if (result.success) router.push(`/sales/returns/${result.caseId}`)
        else setError(result.error)
      } catch {
        setError('No answer came back, so IMS cannot tell whether the case was saved. Look for it in the list of cases before doing it again.')
      }
    })
  }

  return (
    <div className="space-y-4">
      <p className="text-sm">
        Order <Link href={`/sales/${order.id}`} className="font-mono underline underline-offset-2">{order.number}</Link>
        {order.customerName ? ` - ${order.customerName}` : ''} - <Link href="/sales/returns/new" className="underline underline-offset-2">choose another order</Link>
      </p>
      {order.existing.length > 0 && (
        <p className="rounded-lg border p-3 text-sm">
          This order already has:{' '}
          {order.existing.map((existing, index) => (
            <span key={existing.id}>{index > 0 ? ', ' : ''}<Link href={`/sales/returns/${existing.id}`} className="font-mono underline underline-offset-2">{existing.number}</Link> ({STAGE_LABELS[existing.stage]})</span>
          ))}
        </p>
      )}

      <div className="max-w-xs space-y-1">
        <Label htmlFor="case-kind">What is this</Label>
        <Select id="case-kind" value={kind} onChange={(event) => setKind(event.target.value as Kind)}>
          {(['RETURN', 'WITHDRAWAL', 'REFUND_ONLY'] as const).map((key) => <option key={key} value={key}>{KIND_LABELS[key]}</option>)}
        </Select>
      </div>

      {kind !== 'REFUND_ONLY' && (
        <Card>
          <CardHeader><CardTitle>Items</CardTitle></CardHeader>
          <CardContent>
            <ul className="divide-y">
              {order.lines.map((line) => {
                const name = line.sku ? `${line.sku} - ${line.description}` : line.description
                const typed = picked[line.salesOrderLineId]
                return (
                  <li key={line.salesOrderLineId} className="grid items-end gap-2 py-3 sm:grid-cols-[1fr_8rem_14rem]">
                    <div className="min-w-0 text-sm">
                      <p className="break-words font-medium">{name}</p>
                      {line.unreadable
                        ? <p className="text-destructive">The stock records of this line cannot be read. Nothing can be returned on it here until that is put right.</p>
                        : <p className="text-muted-foreground">{line.available} can still be taken: {Number(line.unshipped)} not sent yet, {Number(line.shipped)} sent</p>}
                    </div>
                    {!line.unreadable && (line.available > 0 || kind === 'WITHDRAWAL') && (
                      <>
                        <div>
                          <Label className="text-xs" htmlFor={`qty-${line.salesOrderLineId}`}>Quantity</Label>
                          <Input id={`qty-${line.salesOrderLineId}`} aria-label={`Quantity: ${line.description}`} type="number" min={0} max={kind === 'WITHDRAWAL' ? undefined : line.available} step={1} value={typed?.qty ?? ''} onChange={(event) => set(line.salesOrderLineId, { qty: event.target.value })} />
                        </div>
                        <div>
                          <Label className="text-xs" htmlFor={`reason-${line.salesOrderLineId}`}>Reason</Label>
                          <Select id={`reason-${line.salesOrderLineId}`} aria-label={`Reason: ${line.description}`} value={typed?.reasonId ?? ''} onChange={(event) => set(line.salesOrderLineId, { reasonId: event.target.value })}>
                            <option value="">No reason given</option>
                            {order.reasons.map((reason) => <option key={reason.id} value={reason.id}>{reason.name}</option>)}
                          </Select>
                        </div>
                      </>
                    )}
                  </li>
                )
              })}
            </ul>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader><CardTitle>Amounts without an item</CardTitle></CardHeader>
        <CardContent><AmountsEditor rows={amounts} onChange={setAmounts} feeLines={order.feeLines} currency={order.currency} /></CardContent>
      </Card>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="customer-note">What the customer said</Label>
          <Textarea id="customer-note" rows={3} value={customerNote} onChange={(event) => setCustomerNote(event.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="staff-note">Staff note (never shown to the customer)</Label>
          <Textarea id="staff-note" rows={3} value={staffNote} onChange={(event) => setStaffNote(event.target.value)} />
        </div>
      </div>

      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button type="button" disabled={pending} onClick={save}>Open case</Button>
    </div>
  )
}
