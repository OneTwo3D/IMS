'use client'

import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import type { ConfirmedRelease, ReservedStockWarning } from '@/lib/domain/inventory/transfer-reserved-types'

export function confirmedReleasesOf(warning: ReservedStockWarning): ConfirmedRelease[] {
  return warning.releases.map(({ orderId, productId, qty }) => ({ orderId, productId, qty }))
}

/** The warning shown when a transfer needs units that are on hand but reserved for orders. */
export function ReservedStockDialog({ warning, confirmLabel, pending, onConfirm, onCancel }: {
  warning: ReservedStockWarning | null
  confirmLabel: string
  pending: boolean
  onConfirm: (warning: ReservedStockWarning) => void
  onCancel: () => void
}) {
  return (
    <ConfirmDialog
      open={warning !== null}
      onOpenChange={(open) => { if (!open) onCancel() }}
      title="Stock is reserved for orders"
      destructive
      confirmLabel={confirmLabel}
      pending={pending}
      description={warning && (
        <div className="space-y-2">
          <ul className="list-disc pl-4">
            {warning.shortfalls.map((s) => (
              <li key={s.productId}><span className="font-mono">{s.sku}</span>: {s.unitsShort} unit(s) short ({s.requested} requested, {s.onHand} on hand, {s.reserved} reserved)</li>
            ))}
          </ul>
          <p>These orders lose their reservation and become backorders when the transfer is dispatched:</p>
          <ul className="list-disc pl-4">
            {warning.releases.map((r) => (
              <li key={`${r.orderId}-${r.productId}`}>Order {r.orderRef}: {r.qty} x <span className="font-mono">{r.sku}</span></li>
            ))}
          </ul>
        </div>
      )}
      onConfirm={() => { if (warning) onConfirm(warning) }}
    />
  )
}
