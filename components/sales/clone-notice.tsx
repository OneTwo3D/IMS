'use client'

import { AlertTriangle, Copy } from 'lucide-react'

type Props = {
  sourceReference: string
  /** The original order's total, formatted. */
  sourceTotal: string
  /** The original order's VAT rate, when it can no longer be chosen. */
  goneRateName: string | null
  /** The customer's name, when the order is not linked to a customer the list offers. */
  unlinkedCustomerName: string | null
  unsellableSkus: string[]
}

/** The head of the new order form when it was opened with Clone. */
export function CloneNotice({ sourceReference, sourceTotal, goneRateName, unlinkedCustomerName, unsellableSkus }: Props) {
  const warnings = [
    unsellableSkus.length > 0 ? `These lines cannot be sold any more: ${unsellableSkus.join(', ')}. Remove them to save the order.` : null,
    goneRateName ? `The VAT rate "${goneRateName}" of the original order is no longer available: check the VAT Rate.` : null,
    unlinkedCustomerName ? `Customer on the original order: ${unlinkedCustomerName}. The customer list does not offer this name, so choose a customer to change it.` : null,
  ].filter((text): text is string => text !== null)
  return (
    <div className="space-y-2" data-testid="clone-notice">
      <p role="status" className="flex items-start gap-2 rounded-md bg-info-soft px-3 py-2 text-sm text-info-ink">
        <Copy className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <span>
          Copy of order {sourceReference} (total {sourceTotal}). Nothing is created or reserved until you save. Notes, delivery date, order
          numbers, payments, invoice and tracking are not copied.
        </span>
      </p>
      {warnings.map((text) => (
        <p key={text} role="alert" className="flex items-start gap-2 rounded-md bg-warning-soft px-3 py-2 text-sm text-warning-ink">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{text}</span>
        </p>
      ))}
    </div>
  )
}
