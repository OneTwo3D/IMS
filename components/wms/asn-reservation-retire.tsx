'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { retireWmsAsnReservation } from '@/app/actions/wms-asn'

/**
 * Retire an ASN reservation whose warehouse connection is gone, so the goods can be received by hand. The server checks the warehouse
 * first; only when it cannot does an administrator get the confirmation button.
 */
export function AsnReservationRetire({
  asnMapId,
  connectorLabel,
  isAdmin,
}: {
  asnMapId: string
  connectorLabel: string
  isAdmin: boolean
}) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [message, setMessage] = useState('')
  const [failed, setFailed] = useState(false)
  const [needsConfirmation, setNeedsConfirmation] = useState(false)

  function retire(confirmNotInWarehouse: boolean) {
    const reason = window.prompt(confirmNotInWarehouse
      ? `Confirm that you have checked, and ${connectorLabel} holds NO ASN for this order (and will not book these goods in). If it does hold one, receiving by hand can count the stock twice. Reason (required):`
      : `Retire this unconfirmed ${connectorLabel} ASN reservation so the goods can be received by hand? Reason (required):`)
    if (!reason?.trim()) return
    setMessage('')
    setFailed(false)
    startTransition(async () => {
      try {
        const result = await retireWmsAsnReservation(asnMapId, reason, { confirmNotInWarehouse })
        setNeedsConfirmation(result.needsConfirmation === true)
        setFailed(!result.success)
        setMessage(result.success ? (result.message ?? 'Retired.') : (result.error ?? 'Could not retire the reservation.'))
        if (result.success) router.refresh()
      } catch (error) {
        setFailed(true)
        setMessage(error instanceof Error ? error.message : 'Could not retire the reservation.')
      }
    })
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <Button variant="outline" size="sm" disabled={isPending} onClick={() => retire(false)}>
        {isPending ? 'Working…' : 'Retire reservation'}
      </Button>
      {needsConfirmation && isAdmin && (
        <Button variant="outline" size="sm" disabled={isPending} onClick={() => retire(true)}>
          No ASN in {connectorLabel}: retire (admin)
        </Button>
      )}
      {message && <p className={`max-w-xs whitespace-normal text-xs ${failed ? 'text-destructive' : 'text-muted-foreground'}`}>{message}</p>}
    </div>
  )
}
