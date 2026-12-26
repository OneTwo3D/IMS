'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { convertReplacementToCredit } from '@/app/actions/purchase-orders'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'

/** "Supplier will credit instead" on one replacement return that still awaits units. */
export function ReplacementCreditButton({ poId, returnId, reference, units, onNotice }: {
  poId: string
  returnId: string
  reference: string
  units: number
  /** What the person must be told after a success. Kept by the page: this button is gone once nothing is awaited. */
  onNotice: (notice: string | null) => void
}) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  // Set while the confirmation is open: one id per opening, so a double click is one request.
  const [requestId, setRequestId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const counted = `${units} ${units === 1 ? 'unit' : 'units'}`

  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => { setError(''); setRequestId(crypto.randomUUID()) }}>
        Supplier will credit instead
      </Button>
      <ConfirmDialog
        open={requestId !== null}
        onOpenChange={(open) => {
          if (open) return
          setRequestId(null)
          // After a refusal the page is behind: show what is there now.
          if (error) router.refresh()
        }}
        title="Supplier will credit instead"
        confirmLabel="Supplier will credit instead"
        pending={isPending}
        error={error}
        description={
          <>
            <p>{counted} of return {reference} {units === 1 ? 'is' : 'are'} still awaited as a replacement. {units === 1 ? 'It' : 'They'} will no longer be expected on this order, and will be treated as returned for credit.</p>
            <p>If {units === 1 ? 'it was' : 'they were'} billed, a draft supplier credit note is created for you to check and post. This cannot be undone.</p>
          </>
        }
        onConfirm={() => startTransition(async () => {
          if (!requestId) return
          const result = await convertReplacementToCredit(poId, returnId, requestId, units)
          if (result.success) {
            setRequestId(null)
            onNotice(result.notice ?? null)
            router.refresh()
          } else {
            setError(result.error ?? 'Failed to change the replacement to a credit')
          }
        })}
      />
    </>
  )
}
