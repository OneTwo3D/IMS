'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { closeWmsAsnShort, recheckWmsAsnBookedIn } from '@/app/actions/wms-asn'

/**
 * Re-check an ASN's booked-in state directly with the warehouse.
 *
 * wms-connector-boundary-ok: o3d-hl8l: this button is the operator end of the Mintsoft-only 503 fence; naming the fenced connector IS the doc.
 * The Mintsoft webhook REFUSES a callback (503) while maintenance mode is on rather than persisting
 * into a window a restore may replay over, and a sender that does not retry drops the trigger. It
 * leaves no receipt-event row, so the exception inbox — which re-drives rows that exist — cannot
 * reach it. This asks the warehouse directly. The processor applies only the delta over what was
 * already accounted, so it is safe to press when nothing is outstanding, and the label says which
 * case an ASN is in rather than making the operator infer it from a timestamp.
 *
 * o3d-hl8l r4 (Codex r3 finding 1): LIFTED OUT OF THE PURCHASE-ORDER PAGE, where it was defined
 * privately. Stock-transfer ASNs go through the same callback processor and the same 503 fence, and
 * their table had no control at all — so a transfer ASN whose callback was refused could only be
 * recovered by an operator who knew to open some other order's page. Worse, the watchdog's alert
 * named "purchase order → ASNs" for those breaches, pointing at a screen that could not act on them.
 * One component, mounted on both tables, is what keeps the two from diverging again.
 */
export function AsnBookedInRecheck({
  externalAsnId,
  lastCallbackAt,
  closed,
  connectorLabel,
  canCloseShort = false,
  isAdmin = false,
}: {
  externalAsnId: string
  lastCallbackAt: string | null
  closed: boolean
  connectorLabel: string
  /** o3d-hqvrp.117: offer "Close short" (a partially booked-in purchase-order ASN that is still open). */
  canCloseShort?: boolean
  /** Shows the administrator-only "close short anyway" after a refusal that says the warehouse ASN is gone. */
  isAdmin?: boolean
}) {
  const router = useRouter()
  const formatDateTime = useFormatDateTime()
  const [isPending, startTransition] = useTransition()
  const [message, setMessage] = useState('')
  const [failed, setFailed] = useState(false)
  // Set when the warehouse says the ASN (or an item) no longer exists: offers the administrator's "close anyway".
  const [warehouseGone, setWarehouseGone] = useState(false)

  return (
    <div className="flex flex-col items-end gap-1">
      <Button
        variant="outline"
        size="sm"
        disabled={isPending}
        onClick={() => {
          setMessage('')
          setFailed(false)
          startTransition(async () => {
            const result = await recheckWmsAsnBookedIn(externalAsnId)
            setFailed(!result.success)
            setMessage(result.success
              ? (result.message ?? 'Re-checked.')
              : (result.error ?? `Could not re-check with ${connectorLabel}.`))
            if (result.success) router.refresh()
          })
        }}
      >
        {isPending ? 'Re-checking…' : 'Re-check'}
      </Button>
      {canCloseShort && !closed && (
        <Button
          variant="outline"
          size="sm"
          disabled={isPending}
          title="The supplier will not deliver the rest on this ASN. Releases the undelivered quantity for manual receipt or a new ASN."
          onClick={() => {
            const reason = window.prompt('Close this ASN short? The undelivered quantity is released. Reason (required):')
            if (!reason?.trim()) return
            setMessage('')
            setFailed(false)
            startTransition(async () => {
              const result = await closeWmsAsnShort(externalAsnId, reason)
              setWarehouseGone(result.warehouseAsnGone === true)
              setFailed(!result.success)
              setMessage(result.success
                ? (result.message ?? 'Closed short.')
                : (result.error ?? `Could not close the ASN with ${connectorLabel}.`))
              if (result.success) router.refresh()
            })
          }}
        >
          Close short
        </Button>
      )}
      {canCloseShort && !closed && warehouseGone && isAdmin && (
        <Button
          variant="outline"
          size="sm"
          disabled={isPending}
          title="Administrators only. The warehouse no longer holds this ASN (or one of its items), so its booked quantity cannot be confirmed. The close is recorded as an override."
          onClick={() => {
            const reason = window.prompt('Administrator override: close this ASN short although the warehouse ASN no longer exists? Reason (required):')
            if (!reason?.trim()) return
            setMessage('')
            setFailed(false)
            startTransition(async () => {
              const result = await closeWmsAsnShort(externalAsnId, reason, { warehouseAsnGone: true })
              setFailed(!result.success)
              setMessage(result.success
                ? (result.message ?? 'Closed short.')
                : (result.error ?? `Could not close the ASN with ${connectorLabel}.`))
              if (result.success) {
                setWarehouseGone(false)
                router.refresh()
              }
            })
          }}
        >
          Close short anyway (admin)
        </Button>
      )}
      <span className="text-xs text-muted-foreground">
        {message
          ? <span className={failed ? 'text-destructive' : undefined}>{message}</span>
          : closed
            ? 'Closed'
            : lastCallbackAt
              ? `Last callback ${formatDateTime(lastCallbackAt, { dateStyle: 'medium' })}`
              : 'No callback received'}
      </span>
    </div>
  )
}
