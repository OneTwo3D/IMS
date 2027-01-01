'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { submitSupplierQuote, type SupplierPoRow, type SupplierRfqExtras, type SupplierRfqLine } from '@/app/actions/supplier-portal'
import { supplierQuoteLinesRefusal } from '@/lib/domain/purchasing/supplier-quote-lines'
import { formatCalendarDate } from '@/lib/format-datetime'
import { formatSupplierMoney } from '../../money'

type Props = {
  po: SupplierPoRow & SupplierRfqExtras
  lines: SupplierRfqLine[]
}

type QuoteLine = { lineId: string; qty: number; unitPrice: string; freeOfCharge: boolean; note: string }

const LONG_DATE = { day: 'numeric', month: 'long', year: 'numeric' } as const

export function SupplierRfqClient({ po, lines }: Props) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState('')
  const [success, setSuccess] = useState(false)
  const [supplierRef, setSupplierRef] = useState('')
  const [expectedDelivery, setExpectedDelivery] = useState('')
  const [shippingCost, setShippingCost] = useState('')
  const [shippingMethod, setShippingMethod] = useState('')
  const [notes, setNotes] = useState('')
  const [quoteLines, setQuoteLines] = useState<QuoteLine[]>(
    // Prices start empty: a price the supplier has not typed is never sent as 0.
    lines.map((l) => ({ lineId: l.id, qty: l.qty ?? 0, unitPrice: '', freeOfCharge: false, note: '' })),
  )
  const money = (value: number) => formatSupplierMoney(value, po.currency)
  const lineTotal = (l: QuoteLine) => l.qty * (l.freeOfCharge ? 0 : Number(l.unitPrice || 0))
  const quoteTotal = quoteLines.reduce((sum, l) => sum + lineTotal(l), 0) + (Number(shippingCost) || 0)

  /** A message about what was typed is stale as soon as it is changed. */
  function edit<T>(set: (value: T) => void, value: T) {
    setError('')
    set(value)
  }

  function updateLine(lineId: string, change: Partial<QuoteLine>) {
    setError('')
    setQuoteLines((prev) => prev.map((l) => l.lineId === lineId ? { ...l, ...change } : l))
  }

  function handleSubmit() {
    setError('')
    const entered = quoteLines.map((l) => ({
      lineId: l.lineId,
      qty: l.qty,
      unitPrice: l.freeOfCharge ? 0 : l.unitPrice.trim() === '' ? null : Number(l.unitPrice),
      freeOfCharge: l.freeOfCharge,
      note: l.note.trim(),
    }))
    const refusal = supplierQuoteLinesRefusal(
      lines.map((l) => ({ id: l.id, label: `${l.productName} (${l.productSku})` })),
      entered,
    )
    if (refusal) { setError(refusal); return }
    const noQty = lines.find((_, i) => !(entered[i].qty > 0))
    if (noQty) { setError(`Enter your quantity for ${noQty.productName} (${noQty.productSku}).`); return }

    startTransition(async () => {
      const result = await submitSupplierQuote(po.id, {
        lines: entered.map((l) => ({ ...l, unitPrice: l.unitPrice ?? 0 })),
        supplierRef: supplierRef.trim(),
        expectedDelivery,
        shippingCost: parseFloat(shippingCost) || 0,
        shippingMethod: shippingMethod.trim(),
        notes: notes.trim(),
      })
      if (result.success) {
        // No router.refresh(): the action has already revalidated the route, and the RFQ is
        // now QUOTE_RECEIVED, which the detail page serves read-only. Keep the confirmation.
        setSuccess(true)
      } else {
        setError(result.error ?? 'Failed')
      }
    })
  }

  if (success) {
    return (
      <div className="rounded-md border p-8 text-center space-y-3">
        <h2 className="text-lg font-semibold text-green-700 dark:text-green-400">Quote Submitted</h2>
        <p className="text-sm text-muted-foreground">Your quote for {po.reference} has been submitted. The buyer will review it.</p>
        <Button variant="outline" onClick={() => router.push('/supplier/rfqs')}>Back to RFQs</Button>
      </div>
    )
  }

  const canQuote = po.status === 'RFQ_SENT'

  return (
    <div className="space-y-6">
      {po.status === 'QUOTE_RECEIVED' && (
        <div className="rounded-md border p-4 text-sm text-muted-foreground">
          Your quote for {po.reference} has been submitted and is awaiting review by the buyer.
        </div>
      )}

      {(po.buyerNotes || po.requestedDelivery || po.shipTo) && (
        <dl className="grid grid-cols-1 gap-4 rounded-md border p-4 text-sm sm:grid-cols-2">
          {po.requestedDelivery && (
            <div>
              <dt className="text-muted-foreground">Requested delivery</dt>
              <dd className="font-medium">{formatCalendarDate(po.requestedDelivery, LONG_DATE)}</dd>
            </div>
          )}
          {po.shipTo && (
            <div>
              <dt className="text-muted-foreground">Deliver to</dt>
              <dd className="font-medium">
                {[po.shipTo.name, ...po.shipTo.addressLines].map((line, i) => <span key={i} className="block break-words">{line}</span>)}
              </dd>
            </div>
          )}
          {po.buyerNotes && (
            <div className="sm:col-span-2">
              <dt className="text-muted-foreground">Notes from the buyer</dt>
              <dd className="whitespace-pre-wrap break-words">{po.buyerNotes}</dd>
            </div>
          )}
        </dl>
      )}

      <div className="space-y-3">
        <h2 className="text-sm font-medium">Items Requested</h2>
        {lines.map((l, i) => {
          const ql = quoteLines[i]
          const name = `${l.productName} (${l.productSku})`
          return (
            <div key={l.id} className="rounded-lg border bg-card p-3">
              <p className="font-semibold break-words">{l.productName}</p>
              <p className="font-mono text-xs text-muted-foreground break-all">
                {l.productSku}{l.supplierSku ? ` · your SKU ${l.supplierSku}` : ''}
              </p>
              <p className="mt-1 text-sm">Requested quantity: <span className="font-semibold tabular-nums">{l.qty ?? '—'}</span></p>
              {l.quotedQty != null && <p className="text-sm">Your quantity: <span className="font-semibold tabular-nums">{l.quotedQty}</span></p>}
              {l.quoteNote && <p className="mt-1 whitespace-pre-wrap break-words text-sm">Your note: {l.quoteNote}</p>}
              {canQuote && ql && (
                <>
                  <div className="mt-2 grid grid-cols-2 gap-3 md:grid-cols-3">
                    <div className="space-y-1">
                      <Label htmlFor={`qty-${l.id}`}>Your quantity</Label>
                      <Input id={`qty-${l.id}`} type="number" inputMode="decimal" min={0} value={ql.qty} onChange={(e) => updateLine(l.id, { qty: Number(e.target.value) })} className="h-10 text-right font-mono" />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`price-${l.id}`}>Unit price ({po.currency})</Label>
                      <Input id={`price-${l.id}`} type="number" inputMode="decimal" min={0} step={0.01} value={ql.freeOfCharge ? '' : ql.unitPrice} disabled={ql.freeOfCharge} onChange={(e) => updateLine(l.id, { unitPrice: e.target.value })} aria-label={`Unit price for ${name}`} className="h-10 text-right font-mono" />
                    </div>
                    <div className="col-span-2 text-right text-sm md:col-span-1 md:self-end md:pb-2">
                      Line total <span className="font-mono font-semibold tabular-nums">{ql.freeOfCharge || Number(ql.unitPrice) > 0 ? money(lineTotal(ql)) : '—'}</span>
                    </div>
                  </div>
                  <label className="mt-2 flex min-h-9 items-center gap-2 text-sm">
                    <input type="checkbox" checked={ql.freeOfCharge} onChange={(e) => updateLine(l.id, { freeOfCharge: e.target.checked, unitPrice: '' })} />
                    Free of charge
                  </label>
                  <div className="mt-1 space-y-1">
                    <Label htmlFor={`note-${l.id}`}>Note on this item (optional)</Label>
                    <Input id={`note-${l.id}`} value={ql.note} maxLength={500} onChange={(e) => updateLine(l.id, { note: e.target.value })} aria-label={`Note for ${name}`} placeholder="e.g. lead time, substitute, minimum quantity" className="h-10" />
                  </div>
                </>
              )}
            </div>
          )
        })}
      </div>

      {po.quote && (po.quote.expectedDelivery || po.quote.shippingMethod || po.quote.notes) && (
        <dl className="grid grid-cols-1 gap-4 rounded-md border p-4 text-sm sm:grid-cols-2">
          {po.quote.expectedDelivery && (
            <div>
              <dt className="text-muted-foreground">Estimated delivery date</dt>
              <dd className="font-medium">{formatCalendarDate(po.quote.expectedDelivery, LONG_DATE)}</dd>
            </div>
          )}
          {po.quote.shippingMethod && (
            <div>
              <dt className="text-muted-foreground">Your shipping method</dt>
              <dd className="font-medium break-words">{po.quote.shippingMethod}</dd>
            </div>
          )}
          {po.quote.notes && (
            <div className="sm:col-span-2">
              <dt className="text-muted-foreground">Your notes</dt>
              <dd className="whitespace-pre-wrap break-words">{po.quote.notes}</dd>
            </div>
          )}
        </dl>
      )}

      {canQuote && (
        <>
          <div className="rounded-md border p-4 space-y-4">
            <h2 className="text-sm font-medium">Your quote</h2>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="quote-ref">Your quote reference (optional)</Label>
                <Input id="quote-ref" value={supplierRef} maxLength={120} onChange={(e) => edit(setSupplierRef, e.target.value)} placeholder="e.g. Q-12345" className="h-10" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="quote-delivery">Estimated delivery date (optional)</Label>
                <Input id="quote-delivery" type="date" value={expectedDelivery} onChange={(e) => edit(setExpectedDelivery, e.target.value)} className="h-10" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="quote-shipping">Shipping cost ({po.currency})</Label>
                <Input id="quote-shipping" type="number" inputMode="decimal" min={0} step={0.01} value={shippingCost} onChange={(e) => edit(setShippingCost, e.target.value)} placeholder="0.00" className="h-10 font-mono" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="quote-method">Shipping method (optional)</Label>
                <Input id="quote-method" value={shippingMethod} maxLength={160} onChange={(e) => edit(setShippingMethod, e.target.value)} placeholder="e.g. DHL Express, Sea Freight" className="h-10" />
              </div>
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="quote-notes">Notes to the buyer (optional)</Label>
                <Textarea id="quote-notes" value={notes} maxLength={2000} rows={3} onChange={(e) => edit(setNotes, e.target.value)} placeholder="e.g. quote validity, payment or delivery conditions" />
              </div>
            </div>
          </div>

          <div className="sticky bottom-0 z-10 space-y-2 rounded-md border bg-background p-3 shadow-md">
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm">
                Quote total <span className="font-mono text-base font-semibold tabular-nums">{money(quoteTotal)}</span>
                <span className="block text-xs text-muted-foreground">Your line totals plus shipping</span>
              </p>
              <Button onClick={handleSubmit} disabled={isPending}>
                {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}Submit quote
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
