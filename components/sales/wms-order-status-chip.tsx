'use client'

import { ExternalLink, GitBranch, GitMerge, Warehouse } from 'lucide-react'
import type { WmsOrderStatusView } from '@/app/actions/wms-order-status'
import { STATUS_MAP, TONE_CLASSES, type StatusSpec } from '@/lib/ui/status'

/**
 * Read-only chip showing the live WMS order status next to a sales order, with a
 * deep link to the connector and split/merged indicators. Connector-agnostic —
 * driven entirely by the WmsOrderStatusView (connectorLabel + status).
 */

/** A code the map does not list is a normal state of an order in the warehouse: info. The words are the connector's. */
function specFor(code: string): StatusSpec {
  const known = (STATUS_MAP.wmsOrder as Record<string, StatusSpec>)[code.toUpperCase()]
  return known ?? { tone: 'info', icon: Warehouse, label: code }
}

export function WmsOrderStatusChip({ status }: { status: WmsOrderStatusView }) {
  const tracking = status.tracking.find((entry) => entry.trackingNumber || entry.carrier)
  const title = [
    `${status.connectorLabel} order ${status.externalOrderNumber}`,
    tracking?.carrier ? `Carrier: ${tracking.carrier}` : null,
    tracking?.trackingNumber ? `Tracking: ${tracking.trackingNumber}` : null,
    status.isMerged ? `Merged: ${status.mergedOrderNumbers.join(' + ')}` : null,
  ].filter(Boolean).join(' · ')

  const spec = specFor(status.status)
  const Icon = spec.icon
  const body = (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${TONE_CLASSES[spec.tone].soft}`}
      title={title}
    >
      <Icon aria-hidden="true" className="h-3 w-3" />
      <span>{status.connectorLabel}</span>
      {status.statusLabel}
      {status.isSplit && (
        <span className="inline-flex items-center gap-0.5 opacity-80" title={`Split into ${status.partCount ?? 'multiple'} parts`}>
          <GitBranch className="h-3 w-3" />{status.partCount ?? ''}
        </span>
      )}
      {status.isMerged && (
        <span className="inline-flex items-center opacity-80" title={`Merged: ${status.mergedOrderNumbers.join(' + ')}`}>
          <GitMerge className="h-3 w-3" />
        </span>
      )}
      {status.deepLinkUrl && <ExternalLink className="h-3 w-3 opacity-70" />}
    </span>
  )

  if (!status.deepLinkUrl) return body

  return (
    <a href={status.deepLinkUrl} target="_blank" rel="noopener noreferrer" className="no-underline hover:opacity-80">
      {body}
    </a>
  )
}
