'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import {
  markWmsPurchaseOrderAsnForeign,
  markWmsTransferAsnForeign,
  unmarkWmsPurchaseOrderAsnForeign,
  unmarkWmsTransferAsnForeign,
} from '@/app/actions/wms-asn'
import type { WmsForeignAsnMarkRow } from '@/lib/connectors/wms/asn-types'

/**
 * "This ASN was made by the warehouse, not by us."
 *
 * Warehouse staff make ASNs in the warehouse's own system quoting the order's number, and ASN creation then refuses by name because that ASN cannot be
 * proven not to be the one IMS created. This is the operator's way out: pick the named ASN, say why, confirm. The ruling covers that ASN on this order
 * only, is audited, and can be undone below. IMS refuses an ASN it created or tracks itself.
 */
export function ForeignAsnMarksPanel({
  sourceType,
  sourceId,
  markableAsnIds = [],
  marks,
  canManage,
  connectorLabel,
}: {
  sourceType: 'PURCHASE_ORDER' | 'STOCK_TRANSFER'
  sourceId: string
  /** The ASN ids the last refusal named (may be empty: then only the existing marks are listed). */
  markableAsnIds?: readonly string[]
  marks: readonly WmsForeignAsnMarkRow[]
  canManage: boolean
  connectorLabel: string
}) {
  const router = useRouter()
  const formatDateTime = useFormatDateTime()
  const [isPending, startTransition] = useTransition()
  const [openId, setOpenId] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [message, setMessage] = useState('')
  const [failed, setFailed] = useState(false)

  const alreadyMarked = new Set(marks.map((mark) => mark.externalAsnId))
  const toOffer = canManage ? markableAsnIds.filter((id) => !alreadyMarked.has(id)) : []
  if (toOffer.length === 0 && marks.length === 0 && !message) return null

  const mark = sourceType === 'PURCHASE_ORDER' ? markWmsPurchaseOrderAsnForeign : markWmsTransferAsnForeign
  const unmark = sourceType === 'PURCHASE_ORDER' ? unmarkWmsPurchaseOrderAsnForeign : unmarkWmsTransferAsnForeign

  function run(action: () => Promise<{ success: boolean; error?: string; message?: string }>, fallback: string) {
    setMessage('')
    setFailed(false)
    startTransition(async () => {
      try {
        const result = await action()
        setFailed(!result.success)
        setMessage(result.success ? (result.message ?? 'Done.') : (result.error ?? fallback))
        if (result.success) {
          setOpenId(null)
          setReason('')
          router.refresh()
        }
      } catch (error) {
        setFailed(true)
        setMessage(error instanceof Error ? error.message : fallback)
      }
    })
  }

  return (
    <div className="space-y-3 rounded-md border p-3" data-testid="foreign-asn-marks">
      {toOffer.map((id) => (
        <div key={id} className="space-y-2">
          {openId === id ? (
            <div className="space-y-2">
              <p className="text-sm">
                Mark {connectorLabel} ASN {id} as made by the warehouse, not by IMS? IMS will ignore it and will not track it.
              </p>
              <p className="text-sm font-medium text-amber-700 dark:text-amber-400">
                After you confirm, IMS creates its own ASN for the same goods. Someone must get the warehouse to cancel or close ASN {id} and book
                the goods in against IMS&apos;s ASN only. Goods booked in against ASN {id} never reach IMS, and booking in against both receives the
                stock twice. Check the ASN in {connectorLabel} first: if it is really the one IMS sent, a duplicate will be created.
              </p>
              <Textarea
                aria-label={`Reason ASN ${id} is warehouse-made`}
                placeholder="Reason (required), for example: made by the warehouse by hand on arrival"
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                maxLength={500}
                rows={2}
              />
              <div className="flex gap-2">
                <Button
                  size="sm"
                  disabled={isPending || reason.trim().length < 3}
                  onClick={() => run(() => mark(sourceId, id, reason), 'Could not record the ruling.')}
                >
                  Confirm: ASN {id} is warehouse-made
                </Button>
                <Button size="sm" variant="outline" disabled={isPending} onClick={() => { setOpenId(null); setReason('') }}>Cancel</Button>
              </div>
            </div>
          ) : (
            <Button size="sm" variant="outline" disabled={isPending} onClick={() => { setOpenId(id); setReason(''); setMessage('') }}>
              Mark ASN {id} as warehouse-made (not ours)
            </Button>
          )}
        </div>
      ))}

      {marks.length > 0 && (
        <div className="space-y-1">
          <h3 className="text-sm font-medium">Marked as warehouse-made</h3>
          <ul className="space-y-1 text-sm">
            {marks.map((item) => (
              <li key={item.id} className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  ASN {item.externalAsnId} · {item.reason} · {formatDateTime(item.createdAt, { dateStyle: 'medium' })}
                </span>
                {canManage && (
                  <Button size="sm" variant="outline" disabled={isPending} onClick={() => run(() => unmark(sourceId, item.externalAsnId), 'Could not remove the mark.')}>
                    Undo
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {message && <p className={failed ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}>{message}</p>}
    </div>
  )
}
