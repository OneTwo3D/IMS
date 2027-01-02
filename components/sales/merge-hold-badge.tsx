import type { MergeHoldBadgeView } from '@/app/actions/wms-merge-candidates'
import { ToneBadge } from '@/components/ui/status-badge'

/**
 * The merge hold of this order in the warehouse. HELD: waiting for a person to merge and confirm it there (IMS never releases it); red once it has stood
 * longer than the reminder age. NOT HELD: IMS tried and could not hold it, so check it in the warehouse before it is picked.
 */
export function MergeHoldBadge({ view }: { view: MergeHoldBadgeView }) {
  if (view.state === 'NOT_HELD') {
    return (
      <ToneBadge tone="warning" size="sm" title="IMS could not hold this order for merging. Check it in the warehouse system before it is picked." data-merge-hold="not-held">
        Not held
      </ToneBadge>
    )
  }
  if (view.state === 'PENDING') {
    return (
      <ToneBadge tone="warning" size="sm" title="IMS asked the warehouse to hold this order and has not confirmed the answer. It may be held: check it in the warehouse system. IMS reads its status and will say." data-merge-hold="pending">
        Merge hold unconfirmed
      </ToneBadge>
    )
  }
  return view.overdue ? (
    <ToneBadge tone="danger" size="sm" title="On merge hold for longer than the reminder age. Merge and confirm it in the warehouse system; IMS will not release it." data-merge-hold="overdue">
      Merge hold overdue
    </ToneBadge>
  ) : (
    <ToneBadge tone="warning" size="sm" title="Held in the warehouse so it can be merged. Merge and confirm it there; IMS will not release it. Changes and cancels are not sent while it is held: act in the warehouse system." data-merge-hold="held">
      On merge hold
    </ToneBadge>
  )
}
