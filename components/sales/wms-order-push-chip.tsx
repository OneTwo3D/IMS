'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { StatusBadge } from '@/components/ui/status-badge'
import { statusSpec } from '@/lib/ui/status'
import { replayWmsOrderPush, type WmsOrderPushStateView } from '@/app/actions/wms-order-push'

/**
 * Read-only chip showing the outbound WMS dispatch-push state for a sales order,
 * with a one-click re-queue for dead-lettered pushes. Connector-agnostic.
 */

export function WmsOrderPushChip({ orderId, push }: { orderId: string; push: WmsOrderPushStateView }) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState('')

  function handleRetry() {
    setError('')
    startTransition(async () => {
      const result = await replayWmsOrderPush(orderId)
      if (result.success) router.refresh()
      else setError(result.error ?? 'Retry failed')
    })
  }

  const label = statusSpec('wmsPush', push.state).label
  const title = [
    `WMS dispatch: ${label}`,
    push.externalOrderNumber ? `WMS order ${push.externalOrderNumber}` : null,
    push.attempts ? `Attempts: ${push.attempts}` : null,
    push.lastError ? `Error: ${push.lastError}` : null,
    // o3d-2k5r r5: the server's own reason for withholding Retry, so a chip with no button still
    // says what to do instead rather than looking like an oversight.
    push.retryRefusal,
  ].filter(Boolean).join(' · ')

  return (
    <span className="inline-flex items-center gap-1">
      <span className="inline-flex items-center gap-1" title={title}>
        <span className="text-xs text-muted-foreground">WMS</span>
        <StatusBadge domain="wmsPush" status={push.state} size="sm" />
      </span>
      {push.canRetry && (
        <Button size="sm" variant="outline" className="h-7 text-xs gap-1" onClick={handleRetry} disabled={pending} title="Re-queue this push for the next sweep">
          <RefreshCw className={`h-3 w-3 ${pending ? 'animate-spin' : ''}`} />
          Retry
        </Button>
      )}
      {error && <span className="text-xs text-destructive">{error}</span>}
    </span>
  )
}
